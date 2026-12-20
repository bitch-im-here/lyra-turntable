//! A small, dependency-free, allocation-reusing radix-2 FFT and the Hann window.
//!
//! The analyzer only needs power-of-two forward transforms of real windows, so a
//! compact iterative Cooley–Tukey FFT (precomputed bit-reversal + twiddles) is
//! enough and keeps the crate free of an external FFT dependency (ADR-019). It is
//! pure safe Rust; the hot loop reuses the caller's scratch buffers so a streaming
//! STFT never allocates per frame.

use std::f64::consts::PI;

/// A reusable radix-2 FFT plan of a fixed power-of-two `size`.
pub struct Fft {
    size: usize,
    /// Bit-reversal permutation indices.
    rev: Vec<usize>,
    /// Twiddle factors `e^{-i·2π·k/size}` as `(cos, sin)` for `k in 0..size/2`.
    tw: Vec<(f64, f64)>,
    /// Hann window of length `size`, normalised so the window's RMS is 1 (so the
    /// measured power spectrum is independent of the window's shape gain).
    window: Vec<f64>,
}

impl Fft {
    /// Build a plan for a power-of-two `size` (panics in debug if not a power of two).
    #[must_use]
    pub fn new(size: usize) -> Self {
        debug_assert!(
            size.is_power_of_two() && size >= 2,
            "FFT size must be a power of two ≥ 2"
        );
        let bits = size.trailing_zeros();
        let rev = (0..size).map(|i| reverse_bits(i, bits)).collect();
        let tw = (0..size / 2)
            .map(|k| {
                let a = -2.0 * PI * (k as f64) / (size as f64);
                (a.cos(), a.sin())
            })
            .collect();
        // Hann window, then scale to unit RMS: sum(w^2)/N == 1.
        let mut window: Vec<f64> = (0..size)
            .map(|n| 0.5 - 0.5 * (2.0 * PI * (n as f64) / (size as f64 - 1.0)).cos())
            .collect();
        let ms: f64 = window.iter().map(|w| w * w).sum::<f64>() / size as f64;
        let norm = if ms > 0.0 { 1.0 / ms.sqrt() } else { 1.0 };
        for w in &mut window {
            *w *= norm;
        }
        Self {
            size,
            rev,
            tw,
            window,
        }
    }

    /// The unit-RMS Hann window (used by the test cross-checks).
    #[cfg(test)]
    #[must_use]
    pub fn window(&self) -> &[f64] {
        &self.window
    }

    /// Apply the Hann window to `input` (length == size) into `re`, zero `im`, then
    /// transform in place. `re`/`im` are reused scratch of length `size`.
    pub fn forward_windowed(&self, input: &[f64], re: &mut [f64], im: &mut [f64]) {
        debug_assert_eq!(input.len(), self.size);
        debug_assert_eq!(re.len(), self.size);
        debug_assert_eq!(im.len(), self.size);
        for i in 0..self.size {
            let j = self.rev[i];
            re[i] = input[j] * self.window[j];
            im[i] = 0.0;
        }
        self.transform(re, im);
    }

    /// In-place Danielson–Lanczos butterflies on bit-reversed data.
    fn transform(&self, re: &mut [f64], im: &mut [f64]) {
        let n = self.size;
        let mut len = 2;
        while len <= n {
            let half = len / 2;
            let step = n / len; // twiddle stride
            let mut i = 0;
            while i < n {
                let mut k = 0;
                for j in i..i + half {
                    let (wr, wi) = self.tw[k];
                    let ur = re[j];
                    let ui = im[j];
                    let vr = re[j + half] * wr - im[j + half] * wi;
                    let vi = re[j + half] * wi + im[j + half] * wr;
                    re[j] = ur + vr;
                    im[j] = ui + vi;
                    re[j + half] = ur - vr;
                    im[j + half] = ui - vi;
                    k += step;
                }
                i += len;
            }
            len <<= 1;
        }
    }
}

/// Reverse the low `bits` bits of `i`.
fn reverse_bits(mut i: usize, bits: u32) -> usize {
    let mut r = 0usize;
    for _ in 0..bits {
        r = (r << 1) | (i & 1);
        i >>= 1;
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Naive DFT magnitude for cross-checking (no window).
    fn dft_mag(x: &[f64], k: usize) -> f64 {
        let n = x.len();
        let (mut re, mut im) = (0.0, 0.0);
        for (t, &xt) in x.iter().enumerate() {
            let a = -2.0 * PI * (k as f64) * (t as f64) / n as f64;
            re += xt * a.cos();
            im += xt * a.sin();
        }
        (re * re + im * im).sqrt()
    }

    #[test]
    fn matches_naive_dft_without_window() {
        // Use a rectangular "window" by transforming directly.
        let n = 64;
        let x: Vec<f64> = (0..n)
            .map(|i| (i as f64 * 0.37).sin() + 0.2 * (i as f64 * 1.1).cos())
            .collect();
        let fft = Fft::new(n);
        let (mut re, mut im) = (vec![0.0; n], vec![0.0; n]);
        // Bit-reverse load without window.
        for i in 0..n {
            re[i] = x[fft.rev[i]];
            im[i] = 0.0;
        }
        fft.transform(&mut re, &mut im);
        for k in [0usize, 1, 3, 7, 31] {
            let got = (re[k] * re[k] + im[k] * im[k]).sqrt();
            let want = dft_mag(&x, k);
            assert!((got - want).abs() < 1e-9, "k={k}: {got} vs {want}");
        }
    }

    #[test]
    fn hann_window_is_unit_rms() {
        let fft = Fft::new(1024);
        let ms: f64 = fft.window().iter().map(|w| w * w).sum::<f64>() / 1024.0;
        assert!((ms - 1.0).abs() < 1e-9, "unit RMS window, got ms={ms}");
    }

    #[test]
    fn sine_lands_in_one_bin() {
        // A sine exactly on bin 8 should put nearly all energy in bin 8.
        let n = 1024;
        let fft = Fft::new(n);
        let bin = 8.0;
        let x: Vec<f64> = (0..n)
            .map(|i| (2.0 * PI * bin * i as f64 / n as f64).sin())
            .collect();
        let (mut re, mut im) = (vec![0.0; n], vec![0.0; n]);
        fft.forward_windowed(&x, &mut re, &mut im);
        let power = |k: usize| re[k] * re[k] + im[k] * im[k];
        let peak = power(8);
        // Neighbouring bins carry Hann leakage but the centre must dominate.
        assert!(
            peak > power(6) * 4.0 && peak > power(10) * 4.0,
            "bin 8 should dominate"
        );
    }
}
