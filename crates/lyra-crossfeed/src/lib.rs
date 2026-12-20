//! `lyra-crossfeed` — the Lyra Engine crossfeed DSP stage (ADR-020).
//!
//! A Bauer-style headphone crossfeed: each ear hears the near (direct) channel plus
//! a **low-passed, level-reduced** copy of the far (opposite) channel, which
//! loosens the hard left/right separation headphones exaggerate and relaxes the
//! "in-head" image toward a speakers-in-a-room one. It runs in the engine's 64-bit
//! float DSP stage, after the EQ and before the output quantiser, so a path that
//! runs it is **not** bit-perfect (ADR-004) — the engine reports that honestly.
//!
//! # The filter (and how it relates to bs2b)
//! The reference implementation is Boris Mikhaylov's public-domain **bs2b**
//! (<https://bs2b.sourceforge.net/>), which mixes a one-pole-low-passed, attenuated
//! copy of the opposite channel into each ear and complementarily shelves the direct
//! channel so a centred (mono) signal stays level. Lyra uses the same structure but
//! derives the direct-channel shelf as the **exact** algebraic complement of the
//! cross-feed, which makes centre (mono) content pass through **perfectly flat** —
//! a small, documented improvement over bs2b's separately-tuned shelf. Concretely,
//! with a one-pole low-pass `L(z)` at the cut frequency and a feed gain `g`:
//!
//! ```text
//! out_L = x_L + g · (L(x_R) − L(x_L))
//! out_R = x_R + g · (L(x_L) − L(x_R))
//! ```
//!
//! * A **mono** signal (`x_L = x_R`) gives `out = x` at every frequency — centre
//!   image and timbre untouched.
//! * A **hard-panned** signal leaks a low-passed, `g`-scaled copy into the far ear
//!   (the crossfeed) and loses a little of its own lows to the near ear (the shelf).
//! * The far-ear copy is delayed by the low-pass's own group delay — the natural
//!   frequency-dependent ITD bs2b relies on — so no explicit delay line is needed.
//!
//! The cut frequency sets where the crossfeed rolls off; the feed level sets how
//! loud the far-ear copy is at low frequencies. Design-004 presets: Natural
//! (700 Hz / −4 dB), Classic (650 Hz / −3 dB), Strong (500 Hz / −2 dB).
//!
//! # Honesty
//! When crossfeed is **off** the engine does not call this crate at all, so the
//! output is byte-identical to the bit-perfect path. When it is **on** the samples
//! are processed (even a mono signal makes the f64 round-trip), which is why
//! "enabled" always means "processed".

#![forbid(unsafe_code)]
#![warn(missing_docs)]

use std::f64::consts::PI;

use lyra_core::CrossfeedConfig;

/// A stereo Bauer-style crossfeed with per-channel one-pole low-pass state.
///
/// Built for a fixed `(cut_freq_hz, feed_db, sample_rate)`; the engine rebuilds it
/// when the config or the sample rate changes, and [`Crossfeed::reset`]s it at a
/// seek / non-contiguous join so the filter does not carry stale history.
#[derive(Debug, Clone)]
pub struct Crossfeed {
    /// One-pole low-pass pole `p = exp(-2π fc / fs)`.
    pole: f64,
    /// Low-pass DC-normalising numerator `1 - p`.
    a0: f64,
    /// Feed gain (linear), `10^(feed_db/20)`.
    g: f64,
    /// Low-pass state, left and right channels.
    lp_l: f64,
    lp_r: f64,
}

impl Crossfeed {
    /// Build a crossfeed stage for an explicit cut frequency, feed level and rate.
    #[must_use]
    pub fn new(cut_freq_hz: f64, feed_db: f64, sample_rate: f64) -> Self {
        let fs = sample_rate.max(1.0);
        let fc = cut_freq_hz.clamp(1.0, fs * 0.49);
        let pole = (-2.0 * PI * fc / fs).exp();
        Self {
            pole,
            a0: 1.0 - pole,
            g: 10f64.powf(feed_db / 20.0),
            lp_l: 0.0,
            lp_r: 0.0,
        }
    }

    /// Build a crossfeed stage from a [`CrossfeedConfig`] at `sample_rate` (Hz),
    /// using its effective (preset-resolved, clamped) parameters.
    #[must_use]
    pub fn from_config(config: &CrossfeedConfig, sample_rate: f64) -> Self {
        let (cut, feed) = config.effective_params();
        Self::new(cut, feed, sample_rate)
    }

    /// Clear the filter state (at a seek or non-contiguous join).
    pub fn reset(&mut self) {
        self.lp_l = 0.0;
        self.lp_r = 0.0;
    }

    /// Process one stereo frame, returning the crossfed `(left, right)`.
    #[inline]
    #[must_use]
    pub fn process(&mut self, l: f64, r: f64) -> (f64, f64) {
        // One-pole low-pass of each channel.
        self.lp_l = self.a0 * l + self.pole * self.lp_l;
        self.lp_r = self.a0 * r + self.pole * self.lp_r;
        // Direct + g·(far − near): centre-preserving crossfeed.
        let out_l = l + self.g * (self.lp_r - self.lp_l);
        let out_r = r + self.g * (self.lp_l - self.lp_r);
        (out_l, out_r)
    }

    /// The **cross-channel** magnitude response at `freq` Hz for `sample_rate`: how
    /// much of one channel leaks into the opposite ear. This is `g · |L(f)|` — a
    /// low-pass with DC gain `g` (the feed level) rolling off above the cut
    /// frequency. Used by the UI curve and the numeric tests.
    #[must_use]
    pub fn cross_magnitude(&self, freq: f64, sample_rate: f64) -> f64 {
        self.g * self.lowpass_magnitude(freq, sample_rate)
    }

    /// The **direct (self) channel** magnitude response at `freq` Hz: `|1 − g·L(f)|`,
    /// the complementary high-shelf applied to a channel's own signal.
    #[must_use]
    pub fn direct_magnitude(&self, freq: f64, sample_rate: f64) -> f64 {
        // 1 - g·L(z) at z = e^{jw}. L is real-pole one-pole, so evaluate the complex
        // transfer and take |·|.
        let w = 2.0 * PI * freq / sample_rate;
        let (lr, li) = self.lowpass_complex(w);
        let re = 1.0 - self.g * lr;
        let im = -self.g * li;
        (re * re + im * im).sqrt()
    }

    /// The feed gain (linear) this stage was built with.
    #[must_use]
    pub fn feed_gain(&self) -> f64 {
        self.g
    }

    /// `|L(f)|` of the one-pole low-pass.
    fn lowpass_magnitude(&self, freq: f64, sample_rate: f64) -> f64 {
        let w = 2.0 * PI * freq / sample_rate;
        let (re, im) = self.lowpass_complex(w);
        (re * re + im * im).sqrt()
    }

    /// The one-pole low-pass complex response `L(e^{jw}) = a0 / (1 − p·e^{-jw})`.
    fn lowpass_complex(&self, w: f64) -> (f64, f64) {
        // Denominator 1 - p·e^{-jw} = (1 - p·cos w) + j·(p·sin w).
        let dr = 1.0 - self.pole * w.cos();
        let di = self.pole * w.sin();
        let denom = dr * dr + di * di;
        // a0 / denom-complex = a0·conj(denom) / |denom|^2.
        (self.a0 * dr / denom, -self.a0 * di / denom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lyra_core::CrossfeedPreset;

    const FS: f64 = 48_000.0;

    /// Mono (centred) content must pass through perfectly flat: `out_L == out_R == x`
    /// at every sample, so the centre image and timbre are untouched.
    #[test]
    fn mono_signal_is_preserved_exactly() {
        let mut cf = Crossfeed::new(700.0, -4.0, FS);
        let mut max_err = 0.0f64;
        for i in 0..4096 {
            let x = (2.0 * PI * 1000.0 * i as f64 / FS).sin();
            let (l, r) = cf.process(x, x);
            max_err = max_err.max((l - x).abs()).max((r - x).abs());
        }
        assert!(max_err < 1e-12, "mono not preserved, max error {max_err}");
    }

    /// The cross-channel response is a low-pass whose DC gain equals the feed level
    /// and which rolls off above the cut frequency (the bs2b-style curve).
    #[test]
    fn cross_channel_is_a_lowpass_at_feed_level() {
        let cf = Crossfeed::new(700.0, -4.0, FS);
        let g = 10f64.powf(-4.0 / 20.0); // ≈ 0.631
                                         // At DC the crossfeed equals the feed gain.
        let dc = cf.cross_magnitude(1.0, FS);
        assert!(
            (dc - g).abs() < 0.01,
            "DC cross gain ≈ feed level {g}, got {dc}"
        );
        // At the cut frequency a one-pole low-pass is about −3 dB (×0.707) of DC.
        let at_fc = cf.cross_magnitude(700.0, FS);
        assert!(
            (at_fc / dc - 0.707).abs() < 0.08,
            "≈ −3 dB at fc, ratio {}",
            at_fc / dc
        );
        // Well above the cut it is strongly attenuated.
        let hi = cf.cross_magnitude(10_000.0, FS);
        assert!(hi < dc * 0.2, "crossfeed rolls off the highs: {hi} vs {dc}");
    }

    /// A stronger preset (lower cut, closer to 0 dB feed) must leak more low-end into
    /// the far ear than a gentler one.
    #[test]
    fn strong_preset_feeds_more_than_natural() {
        let natural = Crossfeed::from_config(
            &CrossfeedConfig {
                enabled: true,
                preset: CrossfeedPreset::Natural,
                ..Default::default()
            },
            FS,
        );
        let strong = Crossfeed::from_config(
            &CrossfeedConfig {
                enabled: true,
                preset: CrossfeedPreset::Strong,
                ..Default::default()
            },
            FS,
        );
        assert!(strong.cross_magnitude(100.0, FS) > natural.cross_magnitude(100.0, FS));
    }

    /// A hard-panned (left-only) signal must appear, low-passed and attenuated, in
    /// the right ear, and the left ear must lose a little of its own low end.
    #[test]
    fn hard_panned_leaks_into_the_far_ear() {
        let mut cf = Crossfeed::new(700.0, -4.0, FS);
        // Feed a low-frequency left-only tone; measure steady-state peaks.
        let mut peak_r = 0.0f64;
        let mut peak_l = 0.0f64;
        for i in 0..FS as usize {
            let x = (2.0 * PI * 120.0 * i as f64 / FS).sin();
            let (l, r) = cf.process(x, 0.0);
            if i > FS as usize / 2 {
                peak_l = peak_l.max(l.abs());
                peak_r = peak_r.max(r.abs());
            }
        }
        assert!(
            peak_r > 0.4,
            "low-freq left tone must reach the right ear, got {peak_r}"
        );
        assert!(
            peak_l < 1.0,
            "left ear sheds a little of its own lows, got {peak_l}"
        );
    }

    /// Centre preservation holds for a full-scale mono square-ish burst too (no
    /// level change, no clipping of centred content).
    #[test]
    fn reset_clears_state() {
        let mut cf = Crossfeed::new(500.0, -2.0, FS);
        for _ in 0..100 {
            let _ = cf.process(0.9, -0.9);
        }
        cf.reset();
        // After reset, the first mono sample is passed through exactly.
        let (l, r) = cf.process(0.5, 0.5);
        assert!((l - 0.5).abs() < 1e-12 && (r - 0.5).abs() < 1e-12);
    }

    #[test]
    fn frequency_response_helpers_match_lowpass_and_feed_gain() {
        let cf = Crossfeed::new(700.0, -4.0, FS);
        assert!((cf.feed_gain() - 10.0f64.powf(-4.0 / 20.0)).abs() < 1e-12);
        // Low-frequency crossfeed approaches feed_gain; high-frequency rolls off.
        let cross_low = cf.cross_magnitude(20.0, FS);
        let cross_high = cf.cross_magnitude(15_000.0, FS);
        assert!(cross_low > cross_high);
        assert!((cross_low - cf.feed_gain()).abs() < 0.05);
        // Direct channel is attenuated slightly at low frequency vs high frequency.
        assert!(cf.direct_magnitude(20.0, FS) < cf.direct_magnitude(15_000.0, FS));
    }
}
