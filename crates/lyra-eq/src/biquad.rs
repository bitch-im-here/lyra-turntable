//! A single RBJ-cookbook biquad: coefficient design, 64-bit processing and the
//! analytic magnitude response.
//!
//! Coefficients follow Robert Bristow-Johnson's *Audio EQ Cookbook* (the de-facto
//! reference used by foobar2000's and AutoEQ's parametric EQs). All stages take a
//! `Q` parameter (shelves too), so a shelf uses `alpha = sin(w0) / (2·Q)`, matching
//! the AutoEQ `ParametricEq` convention — this is what lets a bundled or imported
//! AutoEQ profile reproduce its intended curve exactly.
//!
//! Processing uses the **transposed Direct-Form II** structure in `f64`: it needs
//! only two state words per stage and is the numerically well-behaved choice for
//! cascaded audio biquads.

use lyra_core::FilterType;
use std::f64::consts::PI;

/// Normalised biquad coefficients (`a0` divided out, so `a0 == 1`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BiquadCoeffs {
    /// Feed-forward (numerator) coefficients.
    pub b0: f64,
    /// Feed-forward coefficient for `z^-1`.
    pub b1: f64,
    /// Feed-forward coefficient for `z^-2`.
    pub b2: f64,
    /// Feedback (denominator) coefficient for `z^-1`.
    pub a1: f64,
    /// Feedback coefficient for `z^-2`.
    pub a2: f64,
}

impl BiquadCoeffs {
    /// The identity (pass-through) biquad: `y = x`.
    pub const IDENTITY: BiquadCoeffs = BiquadCoeffs {
        b0: 1.0,
        b1: 0.0,
        b2: 0.0,
        a1: 0.0,
        a2: 0.0,
    };

    /// Design a biquad for one filter stage at `sample_rate` (Hz).
    ///
    /// `freq` is clamped to `(0, Nyquist)`, and `q` to a small positive minimum, so
    /// a degenerate UI value can never produce NaN/inf coefficients. Pass filters
    /// ignore `gain_db`.
    #[must_use]
    pub fn design(kind: FilterType, freq: f64, gain_db: f64, q: f64, sample_rate: f64) -> Self {
        if !sample_rate.is_finite() || sample_rate <= 0.0 {
            return Self::IDENTITY;
        }
        let nyquist = sample_rate * 0.5;
        // Keep strictly inside the open band; a corner at exactly Nyquist/0 is
        // undefined for the cookbook formulas.
        let f0 = freq.clamp(1.0, nyquist * 0.999);
        let q = q.max(1e-4);

        let a = 10f64.powf(gain_db / 40.0); // amplitude for peak/shelf (sqrt of power gain)
        let w0 = 2.0 * PI * f0 / sample_rate;
        let cos_w0 = w0.cos();
        let sin_w0 = w0.sin();
        let alpha = sin_w0 / (2.0 * q);

        let (b0, b1, b2, a0, a1, a2) = match kind {
            FilterType::Peak => (
                1.0 + alpha * a,
                -2.0 * cos_w0,
                1.0 - alpha * a,
                1.0 + alpha / a,
                -2.0 * cos_w0,
                1.0 - alpha / a,
            ),
            FilterType::LowShelf => {
                let s = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) - (a - 1.0) * cos_w0 + s),
                    2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w0),
                    a * ((a + 1.0) - (a - 1.0) * cos_w0 - s),
                    (a + 1.0) + (a - 1.0) * cos_w0 + s,
                    -2.0 * ((a - 1.0) + (a + 1.0) * cos_w0),
                    (a + 1.0) + (a - 1.0) * cos_w0 - s,
                )
            }
            FilterType::HighShelf => {
                let s = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) + (a - 1.0) * cos_w0 + s),
                    -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w0),
                    a * ((a + 1.0) + (a - 1.0) * cos_w0 - s),
                    (a + 1.0) - (a - 1.0) * cos_w0 + s,
                    2.0 * ((a - 1.0) - (a + 1.0) * cos_w0),
                    (a + 1.0) - (a - 1.0) * cos_w0 - s,
                )
            }
            FilterType::LowPass => {
                let b1 = 1.0 - cos_w0;
                (
                    b1 / 2.0,
                    b1,
                    b1 / 2.0,
                    1.0 + alpha,
                    -2.0 * cos_w0,
                    1.0 - alpha,
                )
            }
            FilterType::HighPass => {
                let b1 = -(1.0 + cos_w0);
                (
                    (1.0 + cos_w0) / 2.0,
                    b1,
                    (1.0 + cos_w0) / 2.0,
                    1.0 + alpha,
                    -2.0 * cos_w0,
                    1.0 - alpha,
                )
            }
        };

        if a0.abs() < f64::EPSILON {
            return Self::IDENTITY;
        }
        BiquadCoeffs {
            b0: b0 / a0,
            b1: b1 / a0,
            b2: b2 / a0,
            a1: a1 / a0,
            a2: a2 / a0,
        }
    }

    /// The analytic magnitude response in dB at `freq` (Hz), for `sample_rate`.
    ///
    /// This is the exact transfer-function magnitude the processing applies, so the
    /// UI's drawn curve (which mirrors this formula in TypeScript) equals what is
    /// heard. Returns a very negative number instead of `-inf` at a true null.
    #[must_use]
    pub fn magnitude_db(&self, freq: f64, sample_rate: f64) -> f64 {
        let w = 2.0 * PI * freq / sample_rate;
        let (cw, sw) = (w.cos(), w.sin());
        let (c2w, s2w) = ((2.0 * w).cos(), (2.0 * w).sin());
        // Numerator b0 + b1 z^-1 + b2 z^-2, z = e^{jw}; Denominator 1 + a1 z^-1 + a2 z^-2.
        let num_re = self.b0 + self.b1 * cw + self.b2 * c2w;
        let num_im = -(self.b1 * sw + self.b2 * s2w);
        let den_re = 1.0 + self.a1 * cw + self.a2 * c2w;
        let den_im = -(self.a1 * sw + self.a2 * s2w);
        let num = (num_re * num_re + num_im * num_im).sqrt();
        let den = (den_re * den_re + den_im * den_im).sqrt();
        if den < 1e-30 {
            return 200.0;
        }
        let mag = num / den;
        if mag < 1e-10 {
            -200.0
        } else {
            20.0 * mag.log10()
        }
    }
}

/// A stateful transposed-Direct-Form-II biquad for one channel.
#[derive(Debug, Clone)]
pub struct Biquad {
    coeffs: BiquadCoeffs,
    s1: f64,
    s2: f64,
}

impl Biquad {
    /// A biquad with the given coefficients and zeroed state.
    #[must_use]
    pub fn new(coeffs: BiquadCoeffs) -> Self {
        Self {
            coeffs,
            s1: 0.0,
            s2: 0.0,
        }
    }

    /// Replace the coefficients, keeping the state (for a live coefficient swap —
    /// the small transient at a filter change is inaudible and bounded).
    pub fn set_coeffs(&mut self, coeffs: BiquadCoeffs) {
        self.coeffs = coeffs;
    }

    /// Clear the filter history (use at a seek or non-contiguous join).
    pub fn reset(&mut self) {
        self.s1 = 0.0;
        self.s2 = 0.0;
    }

    /// Process one sample (transposed Direct-Form II).
    #[inline]
    #[must_use]
    pub fn process(&mut self, x: f64) -> f64 {
        let c = &self.coeffs;
        let y = c.b0 * x + self.s1;
        self.s1 = c.b1 * x - c.a1 * y + self.s2;
        self.s2 = c.b2 * x - c.a2 * y;
        y
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FS: f64 = 48_000.0;

    #[test]
    fn magnitude_reports_finite_extremes_at_a_pole_or_a_null() {
        // A pole on the unit circle at DC (den = 1 - 2 + 1 = 0).
        let pole = BiquadCoeffs {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: -2.0,
            a2: 1.0,
        };
        assert_eq!(pole.magnitude_db(0.0, FS), 200.0);
        // A high-pass has a true null at DC.
        let hp = BiquadCoeffs::design(FilterType::HighPass, 1_000.0, 0.0, 0.707, FS);
        assert_eq!(hp.magnitude_db(0.0, FS), -200.0);
    }

    #[test]
    fn set_coeffs_swaps_the_filter_and_keeps_its_state() {
        let one_tap_delay = BiquadCoeffs {
            b0: 0.0,
            b1: 1.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
        };
        let mut b = Biquad::new(one_tap_delay);
        // The delay outputs 0 now and holds 0.5 in its state for the next sample.
        assert!(b.process(0.5).abs() < 1e-12);
        b.set_coeffs(BiquadCoeffs::IDENTITY);
        // State kept: the held 0.5 comes out (a reset would give 0.0).
        assert!((b.process(0.0) - 0.5).abs() < 1e-12);
        // Coefficients swapped: the identity now passes the input straight through
        // (the old delay would give 0.0).
        assert!((b.process(0.25) - 0.25).abs() < 1e-12);
    }

    #[test]
    fn identity_passes_through() {
        let mut b = Biquad::new(BiquadCoeffs::IDENTITY);
        for &x in &[0.0, 0.5, -0.3, 1.0, -1.0, 0.123] {
            assert!((b.process(x) - x).abs() < 1e-12);
        }
    }

    #[test]
    fn peak_gain_at_center_matches_db_within_tolerance() {
        // A peaking filter's magnitude at its centre frequency equals its gain.
        for &(f, g, q) in &[(1000.0, 6.0, 1.0), (100.0, -4.0, 2.0), (8000.0, 10.0, 0.7)] {
            let c = BiquadCoeffs::design(FilterType::Peak, f, g, q, FS);
            let m = c.magnitude_db(f, FS);
            assert!((m - g).abs() < 0.1, "peak {f}Hz {g}dB: got {m}dB");
        }
    }

    #[test]
    fn peak_is_flat_far_from_center() {
        let c = BiquadCoeffs::design(FilterType::Peak, 1000.0, 9.0, 2.0, FS);
        // Two decades away the bell has returned to ~0 dB.
        assert!(c.magnitude_db(20.0, FS).abs() < 0.3);
        assert!(c.magnitude_db(20_000.0, FS).abs() < 0.3);
    }

    #[test]
    fn shelves_reach_their_gain_in_the_band() {
        // Low shelf: full gain well below the corner; flat well above.
        let ls = BiquadCoeffs::design(FilterType::LowShelf, 200.0, 6.0, 0.7, FS);
        assert!((ls.magnitude_db(20.0, FS) - 6.0).abs() < 0.5);
        assert!(ls.magnitude_db(20_000.0, FS).abs() < 0.5);
        // High shelf: full gain well above the corner; flat well below.
        let hs = BiquadCoeffs::design(FilterType::HighShelf, 5000.0, -5.0, 0.7, FS);
        assert!((hs.magnitude_db(20_000.0, FS) + 5.0).abs() < 0.5);
        assert!(hs.magnitude_db(50.0, FS).abs() < 0.5);
    }

    #[test]
    fn lowpass_attenuates_above_corner() {
        let c = BiquadCoeffs::design(FilterType::LowPass, 1000.0, 0.0, 0.707, FS);
        assert!(c.magnitude_db(100.0, FS).abs() < 0.5); // passband ~0 dB
        assert!((c.magnitude_db(1000.0, FS) + 3.0).abs() < 0.6); // ~-3 dB at corner
        assert!(c.magnitude_db(8000.0, FS) < -20.0); // stopband
    }

    #[test]
    fn highpass_attenuates_below_corner() {
        let c = BiquadCoeffs::design(FilterType::HighPass, 1000.0, 0.0, 0.707, FS);
        assert!(c.magnitude_db(8000.0, FS).abs() < 0.5);
        assert!((c.magnitude_db(1000.0, FS) + 3.0).abs() < 0.6);
        assert!(c.magnitude_db(100.0, FS) < -20.0);
    }

    #[test]
    fn degenerate_inputs_do_not_blow_up() {
        for c in [
            BiquadCoeffs::design(FilterType::Peak, 0.0, 6.0, 0.0, FS),
            BiquadCoeffs::design(FilterType::Peak, 1e9, 6.0, 1.0, FS),
            BiquadCoeffs::design(FilterType::Peak, 1000.0, 6.0, 1.0, 0.0),
        ] {
            assert!(c.b0.is_finite() && c.a1.is_finite() && c.a2.is_finite());
        }
    }

    #[test]
    fn processing_a_boost_raises_rms() {
        // A sine at the boosted band comes out louder than it went in.
        let c = BiquadCoeffs::design(FilterType::Peak, 1000.0, 6.0, 1.0, FS);
        let mut b = Biquad::new(c);
        let n = 48_000;
        let (mut in_sq, mut out_sq) = (0.0f64, 0.0f64);
        for i in 0..n {
            let x = (2.0 * PI * 1000.0 * i as f64 / FS).sin();
            let y = b.process(x);
            if i > 4_000 {
                // skip the settling transient
                in_sq += x * x;
                out_sq += y * y;
            }
        }
        let ratio_db = 10.0 * (out_sq / in_sq).log10();
        assert!((ratio_db - 6.0).abs() < 0.3, "measured boost {ratio_db} dB");
    }
}
