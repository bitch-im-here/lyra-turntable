//! Dynamic range (TT/Pleasurize-style crest) and effective bit depth.
//!
//! * **DR** is the crest between the second-highest sample peak and the RMS of the
//!   loudest 20 % of 3-second blocks, averaged over channels — the algorithm the
//!   TT DR Meter / Pleasurize "DR" value uses, to a close approximation. Higher is
//!   more dynamic; modern "loudness-war" masters sit around DR5–7, audiophile
//!   masters DR12+.
//! * **Effective bit depth** is the declared valid bits minus the number of
//!   low-order bits that are zero in *every* integer sample (a bitwise OR over all
//!   samples). A 16-bit master padded into a 24-bit file has 8 always-zero low bits,
//!   so its effective depth reads 16. Float sources have no integer code and report
//!   `None`.

/// Streaming DR (per-channel 3 s blocks).
pub struct Dr {
    nch: usize,
    block_len: usize,
    /// Per channel: Σ x² in the current block.
    sq: Vec<f64>,
    n: usize,
    /// Per channel: RMS of each completed block.
    block_rms: Vec<Vec<f64>>,
    /// Per channel: the two highest absolute sample peaks (desc).
    peak2: Vec<[f64; 2]>,
}

impl Dr {
    /// New accumulator for `rate` Hz, `channels` channels.
    #[must_use]
    pub fn new(rate: u32, channels: usize) -> Self {
        let nch = channels.max(1);
        Self {
            nch,
            block_len: (3 * rate as usize).max(1),
            sq: vec![0.0; nch],
            n: 0,
            block_rms: vec![Vec::new(); nch],
            peak2: vec![[0.0; 2]; nch],
        }
    }

    /// Feed one decoded block (per-channel `f64`).
    pub fn push(&mut self, chans: &[Vec<f64>]) {
        let len = chans.first().map_or(0, Vec::len);
        for i in 0..len {
            for c in 0..self.nch {
                let x = chans.get(c).map_or(0.0, |ch| ch[i]);
                self.sq[c] += x * x;
                let ax = x.abs();
                let p = &mut self.peak2[c];
                if ax > p[0] {
                    p[1] = p[0];
                    p[0] = ax;
                } else if ax > p[1] {
                    p[1] = ax;
                }
            }
            self.n += 1;
            if self.n >= self.block_len {
                self.flush();
            }
        }
    }

    fn flush(&mut self) {
        let n = self.n.max(1) as f64;
        for c in 0..self.nch {
            self.block_rms[c].push((self.sq[c] / n).sqrt());
            self.sq[c] = 0.0;
        }
        self.n = 0;
    }

    /// The DR value (dB), averaged over channels, or `None` if there was no audio.
    #[must_use]
    pub fn finish(&self) -> Option<f64> {
        // Flush a trailing partial block so short clips still score.
        let mut rms_per_ch: Vec<Vec<f64>> = self.block_rms.clone();
        if self.n > 0 {
            let n = self.n as f64;
            for c in 0..self.nch {
                rms_per_ch[c].push((self.sq[c] / n).sqrt());
            }
        }
        let mut sum = 0.0;
        let mut counted = 0;
        for c in 0..self.nch {
            let mut rms = rms_per_ch[c].clone();
            if rms.is_empty() {
                continue;
            }
            rms.sort_by(|a, b| b.total_cmp(a)); // desc
                                                // Loudest 20 % of blocks (at least one).
            let take = ((rms.len() as f64 * 0.2).round() as usize)
                .max(1)
                .min(rms.len());
            let upper_ms: f64 = rms[..take].iter().map(|r| r * r).sum::<f64>() / take as f64;
            let upper_rms = upper_ms.sqrt();
            // Second-highest peak (per the TT algorithm); fall back to highest.
            let peak = if self.peak2[c][1] > 0.0 {
                self.peak2[c][1]
            } else {
                self.peak2[c][0]
            };
            if upper_rms > 1e-9 && peak > 1e-9 {
                sum += 20.0 * (peak / upper_rms).log10();
                counted += 1;
            }
        }
        if counted == 0 {
            None
        } else {
            Some((sum / counted as f64).max(0.0))
        }
    }
}

/// Streaming effective-bit-depth accumulator (bitwise OR of integer sample codes).
pub struct BitDepth {
    declared: u8,
    or_acc: u64,
    saw_int: bool,
    nonzero_samples: u64,
}

/// Effective bit-depth result.
#[derive(Debug, Clone, Copy)]
pub struct BitDepthResult {
    /// Measured effective bits (declared − common trailing zero bits), or `None`
    /// for a float source / all-silence clip.
    pub effective: Option<u8>,
}

impl BitDepth {
    /// New accumulator for a `declared`-valid-bit integer source.
    #[must_use]
    pub fn new(declared: u8) -> Self {
        Self {
            declared,
            or_acc: 0,
            saw_int: false,
            nonzero_samples: 0,
        }
    }

    /// Feed one right-justified integer sample code (call only for integer sources).
    #[inline]
    pub fn push_int(&mut self, code: i64) {
        self.saw_int = true;
        if code != 0 {
            self.or_acc |= code as u64;
            self.nonzero_samples += 1;
        }
    }

    /// Finalise the effective bit depth.
    #[must_use]
    pub fn finish(&self) -> BitDepthResult {
        let effective = if !self.saw_int || self.or_acc == 0 || self.nonzero_samples < 64 {
            None
        } else {
            let tz = self.or_acc.trailing_zeros().min(u32::from(self.declared));
            Some((u32::from(self.declared) - tz).clamp(1, u32::from(self.declared)) as u8)
        };
        BitDepthResult { effective }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::PI;

    #[test]
    fn loud_square_has_low_dr() {
        // A near-full-scale square-ish wave: peak ≈ rms ⇒ DR small.
        let rate = 44_100;
        let x: Vec<f64> = (0..rate * 4)
            .map(|i| if (i / 50) % 2 == 0 { 0.9 } else { -0.9 })
            .collect();
        let mut dr = Dr::new(rate, 1);
        dr.push(&[x]);
        let v = dr.finish().unwrap();
        assert!(v < 3.0, "square wave DR should be small, got {v}");
    }

    #[test]
    fn dynamic_signal_has_higher_dr() {
        // Quiet passages + occasional peaks ⇒ larger crest.
        let rate = 44_100;
        let mut x = vec![0.0; rate as usize * 9];
        for (i, xi) in x.iter_mut().enumerate() {
            let env = if (i / (rate as usize)).is_multiple_of(3) {
                0.9
            } else {
                0.02
            };
            *xi = env * (2.0 * PI * 200.0 * i as f64 / rate as f64).sin();
        }
        let mut dr = Dr::new(rate, 1);
        dr.push(&[x]);
        let v = dr.finish().unwrap();
        assert!(v > 6.0, "dynamic signal DR should be larger, got {v}");
    }

    #[test]
    fn effective_bits_detects_16_in_24() {
        // All codes are multiples of 256 (low 8 bits zero) ⇒ effective 16 of 24.
        let mut bd = BitDepth::new(24);
        for i in 1..1000i64 {
            bd.push_int((i % 97) * 256);
        }
        let r = bd.finish();
        assert_eq!(r.effective, Some(16));
    }

    #[test]
    fn effective_bits_full_24() {
        let mut bd = BitDepth::new(24);
        for i in 1..1000i64 {
            bd.push_int(i * 7 + 1); // hits odd values ⇒ no common trailing zeros
        }
        assert_eq!(bd.finish().effective, Some(24));
    }

    #[test]
    fn float_has_no_effective_bits() {
        let bd = BitDepth::new(24);
        assert_eq!(bd.finish().effective, None);
    }
}
