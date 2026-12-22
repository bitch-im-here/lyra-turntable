//! The unified DSP stage: ReplayGain digital gain → EQ → crossfeed → dither.
//!
//! The decode worker runs a single [`DspChain`] in place of `lyra_output::pad_frames`
//! whenever any processing is active (EQ, crossfeed, or a digital ReplayGain gain).
//! Composing the three stages into one pass matters for honesty: the samples make
//! **one** 64-bit-float round-trip and pick up the TPDF dither **once**, on the way
//! into the device container — never a dither-per-stage stack (ADR-020/021).
//!
//! Order (matches foobar2000's "ReplayGain before DSP" and design-004's "crossfeed
//! after EQ"):
//!
//! 1. **ReplayGain digital gain** — a scalar level change (the device-volume path
//!    applies nothing here, so those samples stay bit-perfect; see ADR-021).
//! 2. **EQ** — the `lyra-eq` biquad bank with its own preamp / auto-headroom.
//! 3. **Crossfeed** — the `lyra-crossfeed` Bauer stage (stereo only).
//! 4. **Dither + quantise** — `lyra-eq`'s TPDF [`Quantizer`] to the device format.
//!
//! When nothing is active the worker does not build a [`DspChain`] at all and uses
//! `pad_frames` instead, so the bit-perfect path is byte-for-byte unchanged.

use lyra_core::{CrossfeedConfig, EqConfig, PcmSpec, SampleFormat};
use lyra_crossfeed::Crossfeed;
use lyra_eq::{read_sample, EqBank, Quantizer};

/// The processing requested for the current segment.
#[derive(Debug, Clone, Default)]
pub(crate) struct DspConfig {
    /// EQ configuration (its own `enabled` gates the bank).
    pub eq: EqConfig,
    /// Crossfeed configuration (its own `enabled` gates the stage).
    pub crossfeed: CrossfeedConfig,
    /// Digital ReplayGain gain in dB (0.0 = none / device-volume / off).
    pub gain_db: f64,
}

impl DspConfig {
    /// `true` when at least one stage will process samples (so the worker builds a
    /// [`DspChain`] instead of the bit-perfect `pad_frames`).
    pub(crate) fn is_active(&self) -> bool {
        self.eq.enabled || self.crossfeed.enabled || self.gain_db.abs() > 1e-9
    }
}

/// The engine-facing DSP stage: interleaved source PCM bytes → device container
/// bytes, applying gain, the EQ bank, crossfeed and TPDF dither in one pass.
pub(crate) struct DspChain {
    gain_linear: f64,
    eq: Option<EqBank>,
    crossfeed: Option<Crossfeed>,
    quant: Quantizer,
    src_format: SampleFormat,
    src_bytes: usize,
    channels: usize,
    dev_format: SampleFormat,
    dev_valid_bits: u8,
    /// Reused per-frame sample scratch (sized to `channels`), so `process` never
    /// allocates on the worker thread.
    scratch: Vec<f64>,
}

impl DspChain {
    /// Build the DSP chain for a source PCM spec and a device container.
    ///
    /// The EQ bank and crossfeed are designed at the **source** sample rate (the
    /// device rate equals it on the exclusive path — Lyra never resamples).
    pub(crate) fn new(
        config: &DspConfig,
        src: PcmSpec,
        dev_format: SampleFormat,
        dev_valid_bits: u8,
    ) -> Self {
        let channels = src.channels.max(1) as usize;
        let rate = f64::from(src.rate);
        let eq = config
            .eq
            .enabled
            .then(|| EqBank::new(&config.eq, rate, channels));
        // Crossfeed needs a stereo pair; for mono/>2ch it is a no-op (built only for
        // exactly 2 channels so the engine never mis-mixes a surround stream).
        let crossfeed = (config.crossfeed.enabled && channels == 2)
            .then(|| Crossfeed::from_config(&config.crossfeed, rate));
        Self {
            gain_linear: 10f64.powf(config.gain_db / 20.0),
            eq,
            crossfeed,
            quant: Quantizer::default(),
            src_format: src.format,
            src_bytes: src.format.bytes_per_sample(),
            channels,
            dev_format,
            dev_valid_bits,
            scratch: vec![0.0; channels],
        }
    }

    /// Clear filter state and reseed the dither (at a seek / non-contiguous join).
    pub(crate) fn reset(&mut self) {
        if let Some(eq) = self.eq.as_mut() {
            eq.reset();
        }
        if let Some(cf) = self.crossfeed.as_mut() {
            cf.reset();
        }
        self.quant.reset();
    }

    /// Process `input` (interleaved source PCM bytes) into `out` (cleared first),
    /// writing device container bytes. A partial trailing frame is ignored (the
    /// worker always feeds whole frames).
    pub(crate) fn process(&mut self, input: &[u8], out: &mut Vec<u8>) {
        out.clear();
        let frame_bytes = self.src_bytes * self.channels;
        if frame_bytes == 0 {
            return;
        }
        let frames = input.len() / frame_bytes;
        out.reserve(frames * self.channels * self.dev_format.bytes_per_sample());

        // Pull fields into locals so the per-channel method calls (which borrow the
        // sub-objects mutably) don't conflict with the scratch borrow.
        let (src_format, src_bytes, channels) = (self.src_format, self.src_bytes, self.channels);
        let (dev_format, dev_valid_bits) = (self.dev_format, self.dev_valid_bits);

        for f in 0..frames {
            let base = f * frame_bytes;
            // 1) read + gain + EQ, per channel.
            for ch in 0..channels {
                let off = base + ch * src_bytes;
                let x = read_sample(src_format, &input[off..off + src_bytes]) * self.gain_linear;
                let y = match self.eq.as_mut() {
                    Some(eq) => eq.process_sample(ch, x),
                    None => x,
                };
                self.scratch[ch] = y;
            }
            // 2) crossfeed (stereo only).
            if let Some(cf) = self.crossfeed.as_mut() {
                let (l, r) = cf.process(self.scratch[0], self.scratch[1]);
                self.scratch[0] = l;
                self.scratch[1] = r;
            }
            // 3) dither + quantise to the device container.
            for ch in 0..channels {
                self.quant
                    .write_sample(self.scratch[ch], dev_format, dev_valid_bits, out);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lyra_core::{CrossfeedPreset, EqMode, GRAPHIC_BANDS};

    fn spec(format: SampleFormat, bits: u8, rate: u32) -> PcmSpec {
        PcmSpec {
            rate,
            channels: 2,
            bits_valid: bits,
            format,
        }
    }

    fn cfg(eq: EqConfig, crossfeed: CrossfeedConfig, gain_db: f64) -> DspConfig {
        DspConfig {
            eq,
            crossfeed,
            gain_db,
        }
    }

    #[test]
    fn inactive_when_everything_off() {
        let c = cfg(EqConfig::default(), CrossfeedConfig::default(), 0.0);
        assert!(!c.is_active());
    }

    #[test]
    fn active_when_any_stage_on() {
        assert!(cfg(
            EqConfig {
                enabled: true,
                ..Default::default()
            },
            CrossfeedConfig::default(),
            0.0
        )
        .is_active());
        assert!(cfg(
            EqConfig::default(),
            CrossfeedConfig {
                enabled: true,
                ..Default::default()
            },
            0.0
        )
        .is_active());
        assert!(cfg(EqConfig::default(), CrossfeedConfig::default(), -6.0).is_active());
    }

    #[test]
    fn output_frame_count_matches_input() {
        let src = spec(SampleFormat::S24, 24, 96_000);
        let c = cfg(
            EqConfig::default(),
            CrossfeedConfig {
                enabled: true,
                preset: CrossfeedPreset::Natural,
                ..Default::default()
            },
            0.0,
        );
        let mut dsp = DspChain::new(&c, src, SampleFormat::S32, 24);
        let frames = 1000;
        let input = vec![0u8; frames * src.bytes_per_frame()];
        let mut out = Vec::new();
        dsp.process(&input, &mut out);
        assert_eq!(out.len(), frames * 2 * 4); // S32 stereo
    }

    #[test]
    fn digital_gain_attenuates_f32_losslessly() {
        // −6 dB gain on F32 output (no dither on float): peak drops ~half.
        let src = spec(SampleFormat::F32, 32, 48_000);
        let c = cfg(EqConfig::default(), CrossfeedConfig::default(), -6.0206); // ×0.5
        let mut dsp = DspChain::new(&c, src, SampleFormat::F32, 32);
        let mut input = Vec::new();
        for _ in 0..100 {
            let b = 0.8f32.to_le_bytes();
            input.extend_from_slice(&b);
            input.extend_from_slice(&b);
        }
        let mut out = Vec::new();
        dsp.process(&input, &mut out);
        let v = f32::from_le_bytes([out[0], out[1], out[2], out[3]]);
        assert!((v - 0.4).abs() < 1e-3, "−6 dB of 0.8 ≈ 0.4, got {v}");
    }

    #[test]
    fn mono_crossfeed_preserves_center_through_the_chain() {
        // Crossfeed on, EQ off, no gain: a centred (L==R) F32 signal passes through
        // unchanged (centre-preserving crossfeed).
        let src = spec(SampleFormat::F32, 32, 48_000);
        let c = cfg(
            EqConfig::default(),
            CrossfeedConfig {
                enabled: true,
                preset: CrossfeedPreset::Strong,
                ..Default::default()
            },
            0.0,
        );
        let mut dsp = DspChain::new(&c, src, SampleFormat::F32, 32);
        let mut input = Vec::new();
        let mut want = Vec::new();
        for i in 0..2048 {
            let s = (0.5 * (2.0 * std::f64::consts::PI * 440.0 * i as f64 / 48_000.0).sin()) as f32;
            input.extend_from_slice(&s.to_le_bytes());
            input.extend_from_slice(&s.to_le_bytes());
            want.push(s);
        }
        let mut out = Vec::new();
        dsp.process(&input, &mut out);
        for (i, w) in want.iter().enumerate() {
            let l =
                f32::from_le_bytes([out[i * 8], out[i * 8 + 1], out[i * 8 + 2], out[i * 8 + 3]]);
            assert!(
                (l - w).abs() < 1e-6,
                "centre not preserved at {i}: {l} vs {w}"
            );
        }
    }

    #[test]
    fn eq_and_gain_compose() {
        // Build a chain with a boosted band + attenuating gain; just assert it runs
        // and produces the right byte count (numerical correctness of EQ/gain is
        // covered by their own crates).
        let src = spec(SampleFormat::S16, 16, 44_100);
        let mut g = [0.0; GRAPHIC_BANDS];
        g[5] = 6.0;
        let eq = EqConfig {
            enabled: true,
            mode: EqMode::Graphic,
            graphic_gains_db: g,
            ..Default::default()
        };
        let c = cfg(eq, CrossfeedConfig::default(), -3.0);
        let mut dsp = DspChain::new(&c, src, SampleFormat::S16, 16);
        let input = vec![0u8; 500 * src.bytes_per_frame()];
        let mut out = Vec::new();
        dsp.process(&input, &mut out);
        assert_eq!(out.len(), 500 * 2 * 2);
    }

    #[test]
    fn reset_clears_filter_state_and_reseeds_dither() {
        let src = spec(SampleFormat::S16, 16, 44_100);
        let mut g = [0.0; GRAPHIC_BANDS];
        g[2] = 9.0;
        let eq = EqConfig {
            enabled: true,
            mode: EqMode::Graphic,
            graphic_gains_db: g,
            ..Default::default()
        };
        let cf = CrossfeedConfig {
            enabled: true,
            preset: CrossfeedPreset::Strong,
            ..Default::default()
        };
        let c = cfg(eq, cf, -2.0);
        // A loud, unequal stereo burst so the EQ and crossfeed carry state across calls.
        let mut input = Vec::new();
        for i in 0..400 {
            let l = ((i as f64 * 0.07).sin() * 12_000.0) as i16;
            let r = ((i as f64 * 0.19).cos() * 6_000.0) as i16;
            input.extend_from_slice(&l.to_le_bytes());
            input.extend_from_slice(&r.to_le_bytes());
        }
        let mut dsp = DspChain::new(&c, src, SampleFormat::S16, 16);
        let (mut first, mut carried, mut after_reset) = (Vec::new(), Vec::new(), Vec::new());
        dsp.process(&input, &mut first);
        dsp.process(&input, &mut carried);
        assert_ne!(
            first, carried,
            "without a reset the second pass continues the old state"
        );
        dsp.reset();
        dsp.process(&input, &mut after_reset);
        assert_eq!(
            first, after_reset,
            "after reset the chain behaves like a fresh one"
        );
    }
}
