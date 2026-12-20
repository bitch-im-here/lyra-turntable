//! EBU R128 / ITU-R BS.1770 integrated loudness, true peak and clipping.
//!
//! One streaming pass applies the two-stage K-weighting pre-filter (a high-shelf
//! and an RLB high-pass, built from BS.1770's analog parameters at the real sample
//! rate so it is correct at 44.1 … 192 kHz), accumulates 100 ms mean-square
//! sub-blocks, and at the end computes the doubly-gated integrated loudness (−70
//! LUFS absolute gate, then −10 LU relative gate). In parallel it tracks the sample
//! peak, a 4× oversampled true peak (BS.1770-4 Annex 2) and the count of samples at
//! or above digital full scale.

use std::f64::consts::PI;

use crate::sample::full_scale;

/// A transposed-Direct-Form-II biquad (coefficients normalised by `a0`).
#[derive(Clone)]
struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl Biquad {
    fn new(b0: f64, b1: f64, b2: f64, a0: f64, a1: f64, a2: f64) -> Self {
        Self {
            b0: b0 / a0,
            b1: b1 / a0,
            b2: b2 / a0,
            a1: a1 / a0,
            a2: a2 / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

/// RBJ high-shelf at `f0`, `q`, `gain_db`, discretised at `fs`.
fn high_shelf(fs: f64, f0: f64, q: f64, gain_db: f64) -> Biquad {
    let a = 10f64.powf(gain_db / 40.0);
    let w0 = 2.0 * PI * f0 / fs;
    let (sw, cw) = (w0.sin(), w0.cos());
    let alpha = sw / (2.0 * q);
    let tsa = 2.0 * a.sqrt() * alpha;
    let b0 = a * ((a + 1.0) + (a - 1.0) * cw + tsa);
    let b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cw);
    let b2 = a * ((a + 1.0) + (a - 1.0) * cw - tsa);
    let a0 = (a + 1.0) - (a - 1.0) * cw + tsa;
    let a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cw);
    let a2 = (a + 1.0) - (a - 1.0) * cw - tsa;
    Biquad::new(b0, b1, b2, a0, a1, a2)
}

/// RBJ high-pass at `f0`, `q`, discretised at `fs`.
fn high_pass(fs: f64, f0: f64, q: f64) -> Biquad {
    let w0 = 2.0 * PI * f0 / fs;
    let (sw, cw) = (w0.sin(), w0.cos());
    let alpha = sw / (2.0 * q);
    let b0 = (1.0 + cw) / 2.0;
    let b1 = -(1.0 + cw);
    let b2 = (1.0 + cw) / 2.0;
    let a0 = 1.0 + alpha;
    let a1 = -2.0 * cw;
    let a2 = 1.0 - alpha;
    Biquad::new(b0, b1, b2, a0, a1, a2)
}

/// Per-channel K-weighting (shelf then high-pass).
#[derive(Clone)]
struct KWeight {
    shelf: Biquad,
    hp: Biquad,
}

impl KWeight {
    fn new(fs: f64) -> Self {
        // BS.1770-4 analog parameters (as used by libebur128).
        Self {
            shelf: high_shelf(fs, 1681.974450955533, 0.7071752369554196, 3.999843853973347),
            hp: high_pass(fs, 38.13547087602444, 0.5003270373238773),
        }
    }
    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        self.hp.process(self.shelf.process(x))
    }
}

/// A 4× oversampling true-peak meter (per channel), windowed-sinc polyphase FIR.
struct TruePeak {
    hist: Vec<f64>,
    pos: usize,
    peak: f64,
}

impl TruePeak {
    const PHASES: usize = 4;
    const TAPS: usize = 12; // taps per phase

    fn new() -> Self {
        Self {
            hist: vec![0.0; Self::TAPS],
            pos: 0,
            peak: 0.0,
        }
    }

    /// Design the 4-phase polyphase coefficients (shared across channels).
    fn design() -> Vec<Vec<f64>> {
        let total = Self::PHASES * Self::TAPS;
        let mut phases = vec![vec![0.0f64; Self::TAPS]; Self::PHASES];
        for n in 0..total {
            // Centred windowed sinc, cutoff at the original Nyquist (1/PHASES of the
            // oversampled rate). Hann window.
            let m = n as f64 - (total as f64 - 1.0) / 2.0;
            let x = m / Self::PHASES as f64;
            let sinc = if x.abs() < 1e-9 {
                1.0
            } else {
                (PI * x).sin() / (PI * x)
            };
            let w = 0.5 - 0.5 * (2.0 * PI * n as f64 / (total as f64 - 1.0)).cos();
            let h = sinc * w;
            phases[n % Self::PHASES][n / Self::PHASES] = h;
        }
        phases
    }

    #[inline]
    fn push(&mut self, coeffs: &[Vec<f64>], x: f64) {
        self.hist[self.pos] = x;
        self.pos = (self.pos + 1) % Self::TAPS;
        // Evaluate all phases over the current history.
        for phase in coeffs {
            let mut acc = 0.0;
            for (k, &c) in phase.iter().enumerate() {
                // hist[pos-1-k] (most recent first)
                let idx = (self.pos + Self::TAPS - 1 - k) % Self::TAPS;
                acc += c * self.hist[idx];
            }
            self.peak = self.peak.max(acc.abs());
        }
    }
}

/// Streaming EBU R128 loudness, true peak and clipping accumulator.
pub struct Loudness {
    nch: usize,
    kw: Vec<KWeight>,
    subblock_len: usize,
    acc_sq: Vec<f64>,
    acc_n: usize,
    /// Per 100 ms sub-block: Σ over channels of the channel mean-square (G=1 for L/R).
    sub_power: Vec<f64>,
    tp_coeffs: Vec<Vec<f64>>,
    tp: Vec<TruePeak>,
    sample_peak: f64,
    clip_level: f64,
    clipped: u64,
    total_samples: u64,
}

/// The loudness/peak result.
#[derive(Debug, Clone)]
pub struct LoudnessResult {
    /// Integrated loudness (LUFS), or `None` if below the gate everywhere.
    pub integrated_lufs: Option<f64>,
    /// True peak in dBTP (4× oversampled).
    pub true_peak_dbtp: f64,
    /// Sample peak in dBFS.
    pub sample_peak_dbfs: f64,
    /// Sample peak, linear (1.0 = full scale) — the ReplayGain track/album peak.
    pub sample_peak_linear: f64,
    /// Samples at or above digital full scale.
    pub clipped_samples: u64,
    /// The 400 ms gating-block mean powers, for merging tracks into an **album**
    /// loudness (ReplayGain album gain). Combine with [`integrated_from_blocks`].
    pub block_powers: Vec<f64>,
}

impl Loudness {
    /// Create an accumulator for a `rate`-Hz, `channels`-channel source whose integer
    /// full scale is `bits_valid` bits (used for the clip threshold; `0` ⇒ float).
    #[must_use]
    pub fn new(rate: u32, channels: usize, bits_valid: u8) -> Self {
        let nch = channels.max(1);
        let clip_level = if bits_valid == 0 {
            0.999_985
        } else {
            let fs = full_scale(bits_valid) as f64;
            (fs - 1.0) / fs
        };
        Self {
            nch,
            kw: (0..nch).map(|_| KWeight::new(rate as f64)).collect(),
            subblock_len: (rate as usize / 10).max(1),
            acc_sq: vec![0.0; nch],
            acc_n: 0,
            sub_power: Vec::new(),
            tp_coeffs: TruePeak::design(),
            tp: (0..nch).map(|_| TruePeak::new()).collect(),
            sample_peak: 0.0,
            clip_level,
            clipped: 0,
            total_samples: 0,
        }
    }

    /// Feed one decoded block (per-channel `f64`).
    pub fn push(&mut self, chans: &[Vec<f64>]) {
        let n = chans.first().map_or(0, Vec::len);
        for i in 0..n {
            for c in 0..self.nch {
                let x = chans.get(c).map_or(0.0, |ch| ch[i]);
                let ax = x.abs();
                if ax > self.sample_peak {
                    self.sample_peak = ax;
                }
                if ax >= self.clip_level {
                    self.clipped += 1;
                }
                self.tp[c].push(&self.tp_coeffs, x);
                let k = self.kw[c].process(x);
                self.acc_sq[c] += k * k;
            }
            self.acc_n += 1;
            self.total_samples += 1;
            if self.acc_n >= self.subblock_len {
                self.flush_subblock();
            }
        }
    }

    fn flush_subblock(&mut self) {
        let n = self.acc_n.max(1) as f64;
        let mut power = 0.0;
        for c in 0..self.nch {
            power += self.acc_sq[c] / n; // channel mean-square, G=1 for L/R
            self.acc_sq[c] = 0.0;
        }
        self.sub_power.push(power);
        self.acc_n = 0;
    }

    /// The 400 ms gating-block mean powers (four consecutive 100 ms sub-blocks, 75 %
    /// overlap). Exposed so several tracks' blocks can be merged into one **album**
    /// loudness for ReplayGain album gain; feed the concatenation to
    /// [`integrated_from_blocks`].
    #[must_use]
    pub fn block_powers(&self) -> Vec<f64> {
        let subs = &self.sub_power;
        let mut block_power = Vec::new();
        if subs.len() >= 4 {
            for i in 0..=subs.len() - 4 {
                block_power.push((subs[i] + subs[i + 1] + subs[i + 2] + subs[i + 3]) / 4.0);
            }
        } else if !subs.is_empty() {
            // Short clip: one block from whatever we have.
            block_power.push(subs.iter().sum::<f64>() / subs.len() as f64);
        }
        block_power
    }

    /// Finalise. Computes the doubly-gated integrated loudness over 400 ms blocks
    /// (four overlapping 100 ms sub-blocks, 75 % overlap).
    #[must_use]
    pub fn finish(&self) -> LoudnessResult {
        let block_power = self.block_powers();
        let integrated = integrated_from_blocks(&block_power);
        let tp = self.tp.iter().map(|t| t.peak).fold(0.0f64, f64::max);
        LoudnessResult {
            integrated_lufs: integrated,
            true_peak_dbtp: lin_to_db(tp),
            sample_peak_dbfs: lin_to_db(self.sample_peak),
            sample_peak_linear: self.sample_peak,
            clipped_samples: self.clipped,
            block_powers: block_power,
        }
    }
}

/// The BS.1770 block-power → loudness map (`−0.691 + 10·log10(p)`).
fn block_loudness(p: f64) -> f64 {
    -0.691 + 10.0 * p.max(1e-12).log10()
}

/// The doubly-gated integrated loudness (LUFS) for a set of 400 ms block mean
/// powers — the absolute −70 LUFS gate, then the −10 LU relative gate. Shared by a
/// single track's [`Loudness::finish`] and by album aggregation over the merged
/// blocks of every track. Returns `None` when nothing survives the gate (silence).
#[must_use]
pub fn integrated_from_blocks(block_power: &[f64]) -> Option<f64> {
    let gated1: Vec<f64> = block_power
        .iter()
        .copied()
        .filter(|&p| block_loudness(p) >= -70.0)
        .collect();
    if gated1.is_empty() {
        return None;
    }
    let mean1 = gated1.iter().sum::<f64>() / gated1.len() as f64;
    let rel = block_loudness(mean1) - 10.0; // relative gate −10 LU
    let gated2: Vec<f64> = gated1
        .into_iter()
        .filter(|&p| block_loudness(p) >= rel)
        .collect();
    if gated2.is_empty() {
        None
    } else {
        Some(block_loudness(
            gated2.iter().sum::<f64>() / gated2.len() as f64,
        ))
    }
}

/// Linear amplitude → dB (floored at −120).
fn lin_to_db(x: f64) -> f64 {
    if x <= 1e-6 {
        -120.0
    } else {
        20.0 * x.log10()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(rate: u32, freq: f64, secs: f64, amp: f64) -> Vec<f64> {
        let n = (rate as f64 * secs) as usize;
        (0..n)
            .map(|i| amp * (2.0 * PI * freq * i as f64 / rate as f64).sin())
            .collect()
    }

    #[test]
    fn minus_20_dbfs_1khz_sine_is_about_minus_23_lufs() {
        // A 1 kHz sine at −20 dBFS reads ≈ −23.0 LUFS (K-weighting is ~0 dB at 1 kHz,
        // and a full-scale sine is −3.01 dBFS RMS, minus the −0.691 offset → ≈ −23).
        let rate = 48_000;
        let amp = 10f64.powf(-20.0 / 20.0);
        let x = sine(rate, 1_000.0, 4.0, amp);
        let mut l = Loudness::new(rate, 1, 16);
        for ch in x.chunks(4096) {
            l.push(&[ch.to_vec()]);
        }
        let r = l.finish();
        let lufs = r.integrated_lufs.expect("some loudness");
        assert!((lufs + 23.0).abs() < 1.0, "got {lufs} LUFS, want ≈ −23");
    }

    #[test]
    fn true_peak_at_least_sample_peak() {
        let rate = 44_100;
        let x = sine(rate, 997.0, 1.0, 0.9);
        let mut l = Loudness::new(rate, 1, 16);
        for ch in x.chunks(4096) {
            l.push(&[ch.to_vec()]);
        }
        let r = l.finish();
        assert!(
            r.true_peak_dbtp >= r.sample_peak_dbfs - 0.1,
            "true peak ≥ sample peak"
        );
        assert!(r.sample_peak_dbfs < 0.0 && r.sample_peak_dbfs > -2.0);
    }

    #[test]
    fn counts_full_scale_samples_as_clipped() {
        let rate = 44_100;
        // 20 full-scale samples.
        let x = vec![1.0f64; 20];
        let mut l = Loudness::new(rate, 1, 16);
        l.push(&[x]);
        let r = l.finish();
        assert_eq!(r.clipped_samples, 20);
    }
}
