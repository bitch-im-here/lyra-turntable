//! The filter bank built from an [`EqConfig`]: the cascade of biquads, the preamp
//! and the auto-headroom calculation.
//!
//! Coefficients are computed here (off the real-time feeder thread) from the config;
//! per-channel biquad state is held so there is no discontinuity across buffers.
//! The bank also reports the cascade's peak magnitude gain so the UI can show the
//! headroom meter, and (when `auto_headroom` is on) folds a compensating attenuation
//! into the preamp so a boosted curve cannot clip the output.

use lyra_core::{EqConfig, EqMode, FilterType, GRAPHIC_FREQS};

use crate::biquad::{Biquad, BiquadCoeffs};

/// A cascade of biquads with a preamp, one independent state set per channel.
pub struct EqBank {
    channels: usize,
    /// One coefficient set per active stage (shared across channels).
    stages: Vec<BiquadCoeffs>,
    /// Per-channel filter state, laid out `[ch * nstages + stage]`.
    state: Vec<Biquad>,
    /// Effective linear preamp actually applied (manual preamp + auto-headroom).
    preamp_linear: f64,
    /// Manual preamp in dB (from the config), for reporting.
    manual_preamp_db: f64,
    /// Cascade peak magnitude gain in dB over the audio band (for the headroom meter).
    peak_gain_db: f64,
    /// Attenuation in dB the auto-headroom folded into the preamp (0 if none).
    applied_headroom_db: f64,
    sample_rate: f64,
}

impl EqBank {
    /// Build a bank for `config` at `sample_rate` (Hz) and `channels`.
    #[must_use]
    pub fn new(config: &EqConfig, sample_rate: f64, channels: usize) -> Self {
        let stages = build_stages(config, sample_rate);
        let peak_gain_db = cascade_peak_gain_db(&stages, sample_rate);

        // Auto-headroom: if the cascade boosts anywhere, pull the preamp down by the
        // peak so the loudest post-EQ sample cannot exceed the input's full scale.
        let applied_headroom_db = if config.auto_headroom && peak_gain_db > 0.0 {
            -peak_gain_db
        } else {
            0.0
        };
        let total_preamp_db = config.preamp_db + applied_headroom_db;
        let preamp_linear = 10f64.powf(total_preamp_db / 20.0);

        // One independent biquad per (channel, stage), laid out channel-major.
        let mut state = Vec::with_capacity(channels * stages.len());
        for _ in 0..channels {
            for s in &stages {
                state.push(Biquad::new(*s));
            }
        }

        Self {
            channels,
            stages,
            state,
            preamp_linear,
            manual_preamp_db: config.preamp_db,
            peak_gain_db,
            applied_headroom_db,
            sample_rate,
        }
    }

    /// Number of active filter stages in the cascade.
    #[must_use]
    pub fn stage_count(&self) -> usize {
        self.stages.len()
    }

    /// The cascade's peak magnitude gain in dB over the audio band.
    #[must_use]
    pub fn peak_gain_db(&self) -> f64 {
        self.peak_gain_db
    }

    /// The attenuation (dB, ≤ 0) auto-headroom folded into the preamp.
    #[must_use]
    pub fn applied_headroom_db(&self) -> f64 {
        self.applied_headroom_db
    }

    /// The manual preamp in dB (from the config).
    #[must_use]
    pub fn manual_preamp_db(&self) -> f64 {
        self.manual_preamp_db
    }

    /// The sample rate this bank was designed for (Hz).
    #[must_use]
    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }

    /// Process one sample of channel `ch`: preamp, then the biquad cascade.
    #[inline]
    #[must_use]
    pub fn process_sample(&mut self, ch: usize, x: f64) -> f64 {
        let mut y = x * self.preamp_linear;
        if self.stages.is_empty() {
            return y;
        }
        let base = ch * self.stages.len();
        for stage in &mut self.state[base..base + self.stages.len()] {
            y = stage.process(y);
        }
        y
    }

    /// Clear all filter state (at a seek or non-contiguous join).
    pub fn reset(&mut self) {
        for s in &mut self.state {
            s.reset();
        }
    }

    /// Channel count the bank was built for.
    #[must_use]
    pub fn channels(&self) -> usize {
        self.channels
    }
}

/// Build the active biquad stages for a config at `sample_rate`.
fn build_stages(config: &EqConfig, sample_rate: f64) -> Vec<BiquadCoeffs> {
    match config.mode {
        EqMode::Graphic => GRAPHIC_FREQS
            .iter()
            .zip(config.graphic_gains_db.iter())
            .filter(|(_, &g)| g.abs() > f64::EPSILON)
            .map(|(&f, &g)| {
                BiquadCoeffs::design(FilterType::Peak, f, g, config.graphic_q, sample_rate)
            })
            .collect(),
        EqMode::Parametric => config
            .filters
            .iter()
            .filter(|f| {
                f.enabled
                    && (matches!(f.kind, FilterType::LowPass | FilterType::HighPass)
                        || f.gain_db.abs() > f64::EPSILON)
            })
            .map(|f| BiquadCoeffs::design(f.kind, f.freq, f.gain_db, f.q, sample_rate))
            .collect(),
    }
}

/// The cascade's peak magnitude gain in dB over a log-spaced audio-band grid.
///
/// The summed response of the stages is sampled from 20 Hz to just below Nyquist;
/// the maximum is the worst-case boost the preamp/headroom must leave room for.
fn cascade_peak_gain_db(stages: &[BiquadCoeffs], sample_rate: f64) -> f64 {
    if stages.is_empty() {
        return 0.0;
    }
    let nyq = sample_rate * 0.5;
    let f_lo = 20.0_f64.min(nyq * 0.1);
    let f_hi = (nyq * 0.99).max(f_lo * 1.001);
    const POINTS: usize = 400;
    let mut peak = f64::NEG_INFINITY;
    for i in 0..POINTS {
        let t = i as f64 / (POINTS - 1) as f64;
        let f = f_lo * (f_hi / f_lo).powf(t); // log-spaced
        let sum: f64 = stages.iter().map(|s| s.magnitude_db(f, sample_rate)).sum();
        if sum > peak {
            peak = sum;
        }
    }
    peak.max(0.0_f64.min(peak)) // finite; may be negative (all-cut) which is fine
}

/// The total EQ magnitude response in dB at `freq` (Hz) for a config at
/// `sample_rate` — the sum of every active stage. Mirrors the TypeScript the UI
/// uses to draw the curve, so the drawn curve equals what the engine applies.
///
/// This does **not** include the preamp (the curve shows shape, not level).
#[must_use]
pub fn config_magnitude_db(config: &EqConfig, freq: f64, sample_rate: f64) -> f64 {
    build_stages(config, sample_rate)
        .iter()
        .map(|s| s.magnitude_db(freq, sample_rate))
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use lyra_core::{EqFilter, GRAPHIC_BANDS};

    const FS: f64 = 48_000.0;

    fn graphic(gains: [f64; GRAPHIC_BANDS]) -> EqConfig {
        EqConfig {
            enabled: true,
            mode: EqMode::Graphic,
            graphic_gains_db: gains,
            ..Default::default()
        }
    }

    #[test]
    fn flat_graphic_has_no_stages_and_unity_preamp() {
        let bank = EqBank::new(&graphic([0.0; GRAPHIC_BANDS]), FS, 2);
        assert_eq!(bank.stage_count(), 0);
        // process is pure preamp = 1.0.
        let mut b = EqBank::new(&graphic([0.0; GRAPHIC_BANDS]), FS, 2);
        assert!((b.process_sample(0, 0.5) - 0.5).abs() < 1e-12);
    }

    #[test]
    fn one_band_makes_one_stage() {
        let mut g = [0.0; GRAPHIC_BANDS];
        g[5] = 4.0; // 1 kHz
        let bank = EqBank::new(&graphic(g), FS, 2);
        assert_eq!(bank.stage_count(), 1);
        assert!(bank.peak_gain_db() > 3.0 && bank.peak_gain_db() < 5.0);
    }

    #[test]
    fn auto_headroom_cancels_boost_peak() {
        let mut g = [0.0; GRAPHIC_BANDS];
        g[0] = 8.0;
        g[9] = 6.0;
        let cfg = EqConfig {
            auto_headroom: true,
            ..graphic(g)
        };
        let bank = EqBank::new(&cfg, FS, 2);
        // Applied headroom should be about -peak so the net worst case is ~0 dB.
        assert!((bank.applied_headroom_db() + bank.peak_gain_db()).abs() < 1e-9);
        assert!(bank.applied_headroom_db() < 0.0);
    }

    #[test]
    fn auto_headroom_prevents_clipping_on_full_scale_tone() {
        // Boost a band, feed a full-scale sine at that band; with auto-headroom the
        // peak output must stay within [-1, 1].
        let mut g = [0.0; GRAPHIC_BANDS];
        g[5] = 10.0; // 1 kHz
        let cfg = EqConfig {
            auto_headroom: true,
            ..graphic(g)
        };
        let mut bank = EqBank::new(&cfg, FS, 1);
        let mut peak = 0.0f64;
        for i in 0..FS as usize {
            let x = (2.0 * std::f64::consts::PI * 1000.0 * i as f64 / FS).sin();
            let y = bank.process_sample(0, x);
            if i > 5000 {
                peak = peak.max(y.abs());
            }
        }
        assert!(peak <= 1.0 + 1e-3, "auto-headroom failed, peak {peak}");
    }

    #[test]
    fn parametric_skips_disabled_and_zero_gain_peaks() {
        let cfg = EqConfig {
            enabled: true,
            mode: EqMode::Parametric,
            filters: vec![
                EqFilter {
                    kind: FilterType::Peak,
                    freq: 1000.0,
                    gain_db: 0.0,
                    q: 1.0,
                    enabled: true,
                },
                EqFilter {
                    kind: FilterType::Peak,
                    freq: 2000.0,
                    gain_db: 3.0,
                    q: 1.0,
                    enabled: false,
                },
                EqFilter {
                    kind: FilterType::LowPass,
                    freq: 8000.0,
                    gain_db: 0.0,
                    q: 0.7,
                    enabled: true,
                },
            ],
            ..Default::default()
        };
        let bank = EqBank::new(&cfg, FS, 2);
        // Only the low-pass survives (zero-gain peak and disabled peak are dropped).
        assert_eq!(bank.stage_count(), 1);
    }

    #[test]
    fn config_magnitude_matches_single_peak() {
        let mut g = [0.0; GRAPHIC_BANDS];
        g[5] = 6.0;
        let cfg = graphic(g);
        assert!((config_magnitude_db(&cfg, 1000.0, FS) - 6.0).abs() < 0.1);
    }

    #[test]
    fn bank_accessors_and_reset() {
        let cfg = EqConfig {
            enabled: true,
            preamp_db: -1.5,
            ..EqConfig::default()
        };
        let mut bank = EqBank::new(&cfg, 96_000.0, 2);
        assert_eq!(bank.manual_preamp_db(), -1.5);
        assert_eq!(bank.sample_rate(), 96_000.0);
        assert_eq!(bank.channels(), 2);
        bank.reset();
        assert!(bank.process_sample(0, 0.5).abs() < 0.5);
    }
}
