//! PCM ⇄ `f64` sample conversion and the TPDF quantiser.
//!
//! Samples are little-endian and MSB-aligned in their container (ADR-004): the
//! value occupies the whole container word, so reading the full container integer
//! and normalising by its full scale is correct whatever `bits_valid` is (unused
//! low bits are simply zero). The quantiser mirrors the TPDF dither in
//! `lyra-dsd/src/topcm.rs`: a deterministic SplitMix64 PRNG, triangular ±1 LSB,
//! quantising to the device's **valid** bit depth and then left-justifying into the
//! container so the device word matches what `pad_frames` would have produced for
//! an equivalent bit-perfect sample.

use lyra_core::SampleFormat;

/// Read one little-endian sample of `format` from `b` (length ≥ bytes), returning
/// a value normalised to roughly `[-1.0, 1.0)`.
#[inline]
#[must_use]
pub fn read_sample(format: SampleFormat, b: &[u8]) -> f64 {
    match format {
        SampleFormat::S16 => {
            let v = i16::from_le_bytes([b[0], b[1]]);
            f64::from(v) / 32_768.0
        }
        SampleFormat::S24 => {
            // 3-byte packed LE, sign-extend the 24th bit.
            let raw = (i32::from(b[0])) | (i32::from(b[1]) << 8) | (i32::from(b[2]) << 16);
            let v = (raw << 8) >> 8; // sign-extend from bit 23
            f64::from(v) / 8_388_608.0
        }
        SampleFormat::S32 => {
            let v = i32::from_le_bytes([b[0], b[1], b[2], b[3]]);
            f64::from(v) / 2_147_483_648.0
        }
        SampleFormat::F32 => {
            let v = f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
            f64::from(v)
        }
    }
}

/// A deterministic TPDF dither + quantiser to a device container format.
///
/// One instance per stream (its PRNG state carries across buffers). The dither is
/// triangular with a ±1-LSB peak at the device's `bits_valid` resolution — the
/// standard, correct dither for word-length reduction.
pub struct Quantizer {
    rng: u64,
}

impl Default for Quantizer {
    fn default() -> Self {
        Self {
            rng: 0x9E37_79B9_7F4A_7C15,
        }
    }
}

impl Quantizer {
    /// Reset the PRNG to its seed (use at a seek / non-contiguous join so the output
    /// is reproducible).
    pub fn reset(&mut self) {
        self.rng = 0x9E37_79B9_7F4A_7C15;
    }

    /// Quantise `x` (≈ `[-1, 1]`) to `format` at `bits_valid` and append the
    /// little-endian container bytes to `out`.
    ///
    /// Integer targets get TPDF dither; `F32` is written directly (float carries far
    /// more than audio resolution, so no dither is applied or needed).
    pub fn write_sample(
        &mut self,
        x: f64,
        format: SampleFormat,
        bits_valid: u8,
        out: &mut Vec<u8>,
    ) {
        match format {
            SampleFormat::F32 => {
                let v = x.clamp(-1.0, 1.0) as f32;
                out.extend_from_slice(&v.to_le_bytes());
            }
            SampleFormat::S16 => {
                let q = self.quantize_int(x, bits_valid.min(16), 16);
                out.extend_from_slice(&(q as i16).to_le_bytes());
            }
            SampleFormat::S24 => {
                let q = self.quantize_int(x, bits_valid.min(24), 24);
                let b = q.to_le_bytes();
                out.extend_from_slice(&b[0..3]); // low 3 bytes of the i32 = packed 24-bit LE
            }
            SampleFormat::S32 => {
                let q = self.quantize_int(x, bits_valid.min(32), 32);
                out.extend_from_slice(&q.to_le_bytes());
            }
        }
    }

    /// Quantise `x` to `valid_bits` resolution with TPDF dither, then left-justify
    /// into a `container_bits`-wide signed integer (MSB-aligned, zero low bits).
    fn quantize_int(&mut self, x: f64, valid_bits: u8, container_bits: u8) -> i32 {
        let valid_bits = valid_bits.clamp(1, 32);
        let full = (1i64 << (valid_bits - 1)) as f64; // 2^(valid-1)
        let dither = self.tpdf(); // ±1 LSB triangular
        let q = (x * full + dither).round();
        let max = (1i64 << (valid_bits - 1)) - 1;
        let min = -(1i64 << (valid_bits - 1));
        let qi = (q as i64).clamp(min, max);
        // Left-justify into the container: low (container-valid) bits stay zero so
        // the word equals the MSB-aligned bit-perfect form.
        let shift = container_bits.saturating_sub(valid_bits);
        (qi << shift) as i32
    }

    /// One TPDF (triangular) dither sample, peak ±1 LSB.
    fn tpdf(&mut self) -> f64 {
        self.next_uniform() - self.next_uniform()
    }

    /// Next uniform in `[0, 1)` from a SplitMix64 step (deterministic).
    fn next_uniform(&mut self) -> f64 {
        self.rng = self.rng.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.rng;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        (z >> 11) as f64 / (1u64 << 53) as f64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn s32_reads_use_the_full_32_bit_scale() {
        assert_eq!(
            read_sample(SampleFormat::S32, &i32::MIN.to_le_bytes()),
            -1.0
        );
        assert_eq!(
            read_sample(SampleFormat::S32, &(1i32 << 30).to_le_bytes()),
            0.5
        );
        // A 24-bit value left-justified in 32 bits reads like the S24 sample.
        let s24 = read_sample(SampleFormat::S24, &[0x00, 0x00, 0xC0]);
        let s32 = read_sample(SampleFormat::S32, &[0x00, 0x00, 0x00, 0xC0]);
        assert_eq!(s24, s32);
        assert_eq!(s32, -0.5);
    }

    #[test]
    fn roundtrip_s16_within_one_lsb() {
        let mut q = Quantizer::default();
        for raw in [-32_768i16, -1000, 0, 1, 12_345, 32_767] {
            let x = f64::from(raw) / 32_768.0;
            let mut out = Vec::new();
            q.write_sample(x, SampleFormat::S16, 16, &mut out);
            let back = i16::from_le_bytes([out[0], out[1]]);
            assert!(
                (i32::from(back) - i32::from(raw)).abs() <= 1,
                "{raw} -> {back}"
            );
        }
    }

    #[test]
    fn read_s24_sign_extends() {
        // 0xFFFFFF packed = -1 in 24-bit.
        assert!(
            (read_sample(SampleFormat::S24, &[0xFF, 0xFF, 0xFF]) + 1.0 / 8_388_608.0).abs() < 1e-12
        );
        // 0x7FFFFF = +full scale.
        assert!(read_sample(SampleFormat::S24, &[0xFF, 0xFF, 0x7F]) > 0.999);
    }

    #[test]
    fn s24_write_is_msb_aligned_packed() {
        let mut q = Quantizer::default();
        let mut out = Vec::new();
        // +full scale maps to ~0x7FFFFF packed.
        q.write_sample(0.9999, SampleFormat::S24, 24, &mut out);
        assert_eq!(out.len(), 3);
        let raw = i32::from(out[0]) | (i32::from(out[1]) << 8) | (i32::from(out[2]) << 16);
        assert!(raw > 8_300_000, "near full scale, got {raw}");
    }

    #[test]
    fn s16_into_s32_container_is_left_justified() {
        let mut q = Quantizer::default();
        let mut out = Vec::new();
        // A 16-bit-valid value in a 32-bit container: low 16 bits must be zero.
        q.write_sample(0.5, SampleFormat::S32, 16, &mut out);
        let v = i32::from_le_bytes([out[0], out[1], out[2], out[3]]);
        assert_eq!(v & 0xFFFF, 0, "low 16 bits should be zero (MSB-aligned)");
        assert!(v > 0);
    }

    #[test]
    fn f32_roundtrips_exactly_without_dither() {
        let mut q = Quantizer::default();
        for x in [-1.0, -0.25, 0.0, 0.123_456, 0.999] {
            let mut out = Vec::new();
            q.write_sample(x, SampleFormat::F32, 32, &mut out);
            let back = f32::from_le_bytes([out[0], out[1], out[2], out[3]]);
            assert!((f64::from(back) - x).abs() < 1e-6);
        }
    }
}
