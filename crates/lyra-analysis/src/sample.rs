//! Little-endian PCM sample reading for analysis.
//!
//! Mirrors `lyra-eq`'s reader (ADR-004: samples are MSB-aligned in their
//! container) but adds a *right-justified integer* reader used by the effective
//! bit-depth and clipping analyses, which need the raw integer code, not a
//! normalised float.

use lyra_core::SampleFormat;

/// Read one little-endian sample of `format` from `b`, normalised to ≈`[-1, 1)`.
#[inline]
#[must_use]
pub fn read_f64(format: SampleFormat, b: &[u8]) -> f64 {
    match format {
        SampleFormat::S16 => f64::from(i16::from_le_bytes([b[0], b[1]])) / 32_768.0,
        SampleFormat::S24 => {
            let raw = i32::from(b[0]) | (i32::from(b[1]) << 8) | (i32::from(b[2]) << 16);
            let v = (raw << 8) >> 8; // sign-extend bit 23
            f64::from(v) / 8_388_608.0
        }
        SampleFormat::S32 => {
            f64::from(i32::from_le_bytes([b[0], b[1], b[2], b[3]])) / 2_147_483_648.0
        }
        SampleFormat::F32 => f64::from(f32::from_le_bytes([b[0], b[1], b[2], b[3]])),
    }
}

/// Read one sample as a **right-justified** signed integer at `bits_valid`
/// resolution, or `None` for a float source (where integer-code analysis such as
/// effective bit depth is meaningless).
///
/// Container words are MSB-aligned (ADR-004), so a 24-in-32 word is shifted right
/// by `32 - bits_valid` to recover the true code. The returned integer occupies
/// the low `bits_valid` bits (sign-extended), so its trailing zeros equal the
/// sample's genuine trailing zeros.
#[inline]
#[must_use]
pub fn read_int_rj(format: SampleFormat, bits_valid: u8, b: &[u8]) -> Option<i64> {
    match format {
        SampleFormat::F32 => None,
        SampleFormat::S16 => Some(i64::from(i16::from_le_bytes([b[0], b[1]]))),
        SampleFormat::S24 => {
            let raw = i32::from(b[0]) | (i32::from(b[1]) << 8) | (i32::from(b[2]) << 16);
            Some(i64::from((raw << 8) >> 8)) // sign-extend from bit 23
        }
        SampleFormat::S32 => {
            let v = i32::from_le_bytes([b[0], b[1], b[2], b[3]]);
            let shift = 32u8.saturating_sub(bits_valid.clamp(1, 32));
            Some(i64::from(v >> shift))
        }
    }
}

/// Full-scale magnitude of a right-justified `bits` integer (e.g. 16 → 32768).
#[inline]
#[must_use]
pub fn full_scale(bits: u8) -> i64 {
    1i64 << (bits.clamp(1, 32) - 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn s16_roundtrip() {
        assert_eq!(
            read_int_rj(SampleFormat::S16, 16, &(-1234i16).to_le_bytes()),
            Some(-1234)
        );
        assert!((read_f64(SampleFormat::S16, &16_384i16.to_le_bytes()) - 0.5).abs() < 1e-9);
    }

    #[test]
    fn s24_packed_rj() {
        // 0x000100 packed = 256.
        assert_eq!(
            read_int_rj(SampleFormat::S24, 24, &[0x00, 0x01, 0x00]),
            Some(256)
        );
        // -1 packed.
        assert_eq!(
            read_int_rj(SampleFormat::S24, 24, &[0xFF, 0xFF, 0xFF]),
            Some(-1)
        );
    }

    #[test]
    fn s32_left_justified_16bit_recovers_code() {
        // A 16-bit code of 100 carried MSB-aligned in a 32-bit word: 100 << 16.
        let w = (100i32 << 16).to_le_bytes();
        assert_eq!(read_int_rj(SampleFormat::S32, 16, &w), Some(100));
    }

    #[test]
    fn read_f64_normalises_s24_s32_and_passes_f32_through() {
        assert_eq!(read_f64(SampleFormat::S24, &[0x00, 0x00, 0x80]), -1.0);
        assert_eq!(read_f64(SampleFormat::S24, &[0x00, 0x00, 0x40]), 0.5);
        assert_eq!(
            read_f64(SampleFormat::S24, &[0xFF, 0xFF, 0xFF]),
            -1.0 / 8_388_608.0
        );
        assert_eq!(read_f64(SampleFormat::S32, &i32::MIN.to_le_bytes()), -1.0);
        assert_eq!(
            read_f64(SampleFormat::S32, &(1i32 << 29).to_le_bytes()),
            0.25
        );
        assert_eq!(
            read_f64(SampleFormat::F32, &(-0.375f32).to_le_bytes()),
            -0.375
        );
    }

    #[test]
    fn float_has_no_integer_code() {
        assert_eq!(
            read_int_rj(SampleFormat::F32, 32, &0.5f32.to_le_bytes()),
            None
        );
    }
}
