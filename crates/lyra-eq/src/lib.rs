//! `lyra-eq` — the Lyra Engine equalizer DSP stage (ADR-018).
//!
//! A 64-bit-float EQ inserted between decode and the output feeder: a cascade of
//! RBJ-cookbook biquads (10-band graphic, or free parametric with per-filter `Q`),
//! a preamp with auto-headroom, and a TPDF dither back to the device container
//! format. It is the one place in the engine that deliberately alters sample
//! values, so a path that runs it is **not** bit-perfect (ADR-004) — the engine
//! reports that honestly and the badge turns amber.
//!
//! # Where it runs
//! The [`EqProcessor`] replaces `lyra_output::pad_frames` on the engine's producer
//! (decode-worker) thread when EQ is enabled. That is off the real-time feeder
//! thread, so coefficient design happens off the RT path and the feeder only ever
//! copies already-processed bytes from the lock-free ring. [`EqProcessor::process`]
//! itself does no allocation beyond growing the caller's reused output buffer, and
//! takes no locks.
//!
//! # Honesty
//! When EQ is **off** the engine does not call this crate at all, so the output is
//! byte-identical to the bit-perfect path. When EQ is **on** but flat, the samples
//! still make the f64 round-trip and pick up TPDF dither, so they differ from the
//! input only at dither level — which is why "enabled" always means "processed".

#![forbid(unsafe_code)]

mod bank;
mod biquad;
mod sample;

pub use bank::{config_magnitude_db, EqBank};
pub use biquad::{Biquad, BiquadCoeffs};
pub use sample::{read_sample, Quantizer};

use lyra_core::{EqConfig, PcmSpec, SampleFormat};

/// The engine-facing EQ stage: converts interleaved source PCM bytes into device
/// container bytes, applying the filter bank, preamp and TPDF dither.
///
/// Built for a fixed `(source spec, device format, device valid bits)`; rebuilt
/// when the EQ config or either spec changes (the worker owns it and rebuilds on a
/// `SetEq` command or a format change).
pub struct EqProcessor {
    bank: EqBank,
    quant: Quantizer,
    src_format: SampleFormat,
    src_bytes: usize,
    channels: usize,
    dev_format: SampleFormat,
    dev_valid_bits: u8,
}

impl EqProcessor {
    /// Build an EQ stage for a source PCM spec and a device container.
    ///
    /// `src` describes the decoded PCM entering the stage; `dev_format` /
    /// `dev_valid_bits` describe the device container the output is dithered to.
    /// The filter bank is designed at the **source** sample rate (the device rate
    /// equals it on the exclusive path, since Lyra never resamples).
    #[must_use]
    pub fn new(
        config: &EqConfig,
        src: PcmSpec,
        dev_format: SampleFormat,
        dev_valid_bits: u8,
    ) -> Self {
        let channels = src.channels.max(1) as usize;
        let bank = EqBank::new(config, f64::from(src.rate), channels);
        Self {
            bank,
            quant: Quantizer::default(),
            src_format: src.format,
            src_bytes: src.format.bytes_per_sample(),
            channels,
            dev_format,
            dev_valid_bits,
        }
    }

    /// The cascade's peak magnitude gain in dB (for the UI headroom meter).
    #[must_use]
    pub fn peak_gain_db(&self) -> f64 {
        self.bank.peak_gain_db()
    }

    /// The attenuation (dB, ≤ 0) auto-headroom folded into the preamp.
    #[must_use]
    pub fn applied_headroom_db(&self) -> f64 {
        self.bank.applied_headroom_db()
    }

    /// Clear filter state and reseed the dither (at a seek / non-contiguous join).
    pub fn reset(&mut self) {
        self.bank.reset();
        self.quant.reset();
    }

    /// Process `input` (interleaved source PCM bytes) into `out` (cleared first),
    /// writing device container bytes. Returns the peak absolute output sample
    /// (post-EQ, pre-quantise) seen in this call, for live overflow telemetry.
    ///
    /// Any partial trailing frame in `input` is ignored (the worker always feeds
    /// whole frames).
    pub fn process(&mut self, input: &[u8], out: &mut Vec<u8>) -> f64 {
        out.clear();
        let frame_bytes = self.src_bytes * self.channels;
        if frame_bytes == 0 {
            return 0.0;
        }
        let frames = input.len() / frame_bytes;
        out.reserve(frames * self.channels * self.dev_format.bytes_per_sample());
        let mut peak = 0.0f64;
        for f in 0..frames {
            let base = f * frame_bytes;
            for ch in 0..self.channels {
                let off = base + ch * self.src_bytes;
                let x = read_sample(self.src_format, &input[off..off + self.src_bytes]);
                let y = self.bank.process_sample(ch, x);
                let a = y.abs();
                if a > peak {
                    peak = a;
                }
                self.quant
                    .write_sample(y, self.dev_format, self.dev_valid_bits, out);
            }
        }
        peak
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lyra_core::{EqMode, GRAPHIC_BANDS};

    fn spec(format: SampleFormat, bits: u8, rate: u32) -> PcmSpec {
        PcmSpec {
            rate,
            channels: 2,
            bits_valid: bits,
            format,
        }
    }

    fn flat_on() -> EqConfig {
        EqConfig {
            enabled: true,
            mode: EqMode::Graphic,
            graphic_gains_db: [0.0; GRAPHIC_BANDS],
            ..Default::default()
        }
    }

    /// Null test: EQ enabled but flat must differ from the input by at most a couple
    /// of LSB (the TPDF dither), never more.
    #[test]
    fn flat_eq_differs_only_at_dither_level() {
        let src = spec(SampleFormat::S16, 16, 44_100);
        let mut eq = EqProcessor::new(&flat_on(), src, SampleFormat::S16, 16);
        // Build a stereo 16-bit input: a slow ramp so values span the range.
        let mut input = Vec::new();
        for i in 0..4096i32 {
            let v = ((i * 13 - 20_000) as i16).to_le_bytes();
            input.extend_from_slice(&v); // L
            input.extend_from_slice(&v); // R
        }
        let mut out = Vec::new();
        eq.process(&input, &mut out);
        assert_eq!(out.len(), input.len());
        let mut max_diff = 0i32;
        for i in (0..input.len()).step_by(2) {
            let x = i16::from_le_bytes([input[i], input[i + 1]]);
            let y = i16::from_le_bytes([out[i], out[i + 1]]);
            max_diff = max_diff.max((i32::from(x) - i32::from(y)).abs());
        }
        assert!(
            max_diff <= 2,
            "flat EQ changed samples by {max_diff} LSB (> dither)"
        );
    }

    #[test]
    fn output_frame_count_matches_input() {
        let src = spec(SampleFormat::S24, 24, 96_000);
        let mut g = [0.0; GRAPHIC_BANDS];
        g[3] = 5.0;
        let cfg = EqConfig {
            enabled: true,
            graphic_gains_db: g,
            ..flat_on()
        };
        let mut eq = EqProcessor::new(&cfg, src, SampleFormat::S32, 24);
        let frames = 1000;
        let input = vec![0u8; frames * src.bytes_per_frame()];
        let mut out = Vec::new();
        eq.process(&input, &mut out);
        assert_eq!(out.len(), frames * 2 * 4); // S32 stereo
    }

    #[test]
    fn boost_raises_level_vs_flat() {
        // A boosted band produces a larger output than flat for a tone in that band.
        let src = spec(SampleFormat::F32, 32, 48_000);
        let mut g = [0.0; GRAPHIC_BANDS];
        g[5] = 10.0; // 1 kHz, auto-headroom off to see the raw boost
        let cfg = EqConfig {
            enabled: true,
            auto_headroom: false,
            graphic_gains_db: g,
            ..flat_on()
        };
        let mut eq = EqProcessor::new(&cfg, src, SampleFormat::F32, 32);
        let mut input = Vec::new();
        for i in 0..48_000 {
            let s = 0.1 * (2.0 * std::f64::consts::PI * 1000.0 * i as f64 / 48_000.0).sin();
            let b = (s as f32).to_le_bytes();
            input.extend_from_slice(&b);
            input.extend_from_slice(&b);
        }
        let mut out = Vec::new();
        let peak = eq.process(&input, &mut out);
        assert!(
            peak > 0.2,
            "10 dB boost of a 0.1 tone should exceed ~0.3, got {peak}"
        );
    }

    #[test]
    fn accessors_and_reset_reflect_bank_state() {
        let src = PcmSpec {
            rate: 48_000,
            channels: 2,
            bits_valid: 24,
            format: SampleFormat::S24,
        };
        let mut g = [0.0; GRAPHIC_BANDS];
        g[5] = 6.0;
        let cfg = EqConfig {
            enabled: true,
            preamp_db: -2.0,
            auto_headroom: true,
            graphic_gains_db: g,
            ..flat_on()
        };
        let mut eq = EqProcessor::new(&cfg, src, SampleFormat::S32, 24);
        assert!(eq.peak_gain_db() > 5.0);
        assert!(eq.applied_headroom_db() < 0.0);
        eq.reset();
        let mut out = Vec::new();
        assert_eq!(eq.process(&[], &mut out), 0.0);
        assert!(out.is_empty());
    }
}
