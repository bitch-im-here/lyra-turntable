//! Combine the measured features into a verdict and a human-readable reason.
//!
//! The decision tree is deliberately explicit and ordered so it is auditable and
//! easy for Hoai to tune. Order matters: a clean upsample and a lossy brick-wall
//! both look like a steep cliff, so "upsampled" (cliff at a standard lower Nyquist
//! inside a high-rate file) is tested before "lossy transcode" (cliff at a
//! codec-typical 14–20.7 kHz).

use serde::{Deserialize, Serialize};

/// The overall authenticity verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Verdict {
    /// Full, honest resolution for the declared format.
    Genuine,
    /// Declared at a higher sample rate than the real bandwidth supports.
    Upsampled,
    /// Declared at a higher bit depth than the real resolution (low bits zero).
    BitPadded,
    /// A lossless container re-wrapped from a lossy source.
    LossyTranscode,
    /// Not enough information (DSD, float, or a too-short/too-quiet clip).
    Unknown,
}

impl Verdict {
    /// Stable lowercase label.
    #[must_use]
    pub fn label(self) -> &'static str {
        match self {
            Verdict::Genuine => "genuine",
            Verdict::Upsampled => "upsampled",
            Verdict::BitPadded => "bitPadded",
            Verdict::LossyTranscode => "lossyTranscode",
            Verdict::Unknown => "unknown",
        }
    }
}

/// Everything the verdict stage needs.
pub struct Features<'a> {
    /// Decoder codec name (`"flac"`, `"mp3"`, …).
    pub codec: &'a str,
    /// Detected content cutoff (Hz).
    pub cutoff_hz: f64,
    /// Source Nyquist (Hz).
    pub nyquist_hz: f64,
    /// Roll-off steepness just above the cutoff (dB/kHz).
    pub rolloff_db_per_khz: f64,
    /// Cutoff confidence (0..1).
    pub cutoff_confidence: f64,
    /// Lossy brick-wall detected.
    pub lossy_detected: bool,
    /// Lossy origin guess.
    pub lossy_kind: Option<&'a str>,
    /// Declared valid bits.
    pub declared_bits: u8,
    /// Measured effective bits (`None` for float/silence).
    pub effective_bits: Option<u8>,
}

/// A classified result.
pub struct Classification {
    /// The verdict.
    pub verdict: Verdict,
    /// Human-readable reason, with numbers.
    pub reason: String,
    /// 0..1 confidence in the verdict.
    pub confidence: f64,
}

// Thresholds (named for tuning).
const UPSAMPLE_MIN_NYQ: f64 = 30_000.0; // only high-rate files can be "upsampled"
const STD_LOWER_NYQ: [f64; 2] = [22_050.0, 24_000.0];
const NEAR_FRAC: f64 = 0.045; // within 4.5 % of a standard lower Nyquist
const BITPAD_MAX_EFFECTIVE: u8 = 17;
const BITPAD_MIN_GAP: u8 = 6;
// Below this absolute cutoff, the content stops lower than any full-range music (even
// high-rate masters keep content to ~18–22 kHz, and lossy codecs cut at 12–21 kHz).
// A cutoff this low that is NOT a recognised upsample or lossy brick-wall is genuinely
// band-limited — report it as inconclusive, not "full-bandwidth / verified lossless".
const BAND_LIMITED_MAX_HZ: f64 = 12_000.0;

fn khz(hz: f64) -> f64 {
    (hz / 1000.0 * 10.0).round() / 10.0
}

fn is_lossless_container(codec: &str) -> bool {
    matches!(
        codec,
        "flac" | "wav" | "alac" | "aiff" | "pcm" | "ape" | "wavpack"
    )
}

/// Classify from the measured features.
#[must_use]
pub fn classify(f: &Features) -> Classification {
    // Native lossy container: it never promised lossless, so it is a genuine (lossy)
    // file — not a "transcode". Say so honestly.
    if !is_lossless_container(f.codec) {
        return Classification {
            verdict: Verdict::Genuine,
            reason: format!(
                "Native {} (lossy codec); content to ~{} kHz. A lossy container makes no lossless claim.",
                f.codec.to_uppercase(),
                khz(f.cutoff_hz)
            ),
            confidence: 0.9,
        };
    }

    // Lossless container that decoded as float (e.g. 32-bit float WAV): can't inspect
    // integer bit depth, but bandwidth checks still apply.
    let near_lower = STD_LOWER_NYQ
        .iter()
        .any(|n| (f.cutoff_hz - n).abs() <= n * NEAR_FRAC);
    let up_headroom = f.nyquist_hz > UPSAMPLE_MIN_NYQ;
    let upsampled = up_headroom && f.cutoff_hz < f.nyquist_hz * 0.75 && near_lower;

    let bit_padded = match f.effective_bits {
        Some(eff) => {
            eff <= BITPAD_MAX_EFFECTIVE && f.declared_bits.saturating_sub(eff) >= BITPAD_MIN_GAP
        }
        None => false,
    };

    if upsampled {
        let mut reason = format!(
            "Declared {} kHz (Nyquist {} kHz) but no real content above ~{} kHz — upsampled from a lower rate (~{} kHz).",
            khz(f.nyquist_hz * 2.0),
            khz(f.nyquist_hz),
            khz(f.cutoff_hz),
            khz(f.cutoff_hz * 2.0)
        );
        if bit_padded {
            if let Some(eff) = f.effective_bits {
                reason.push_str(&format!(
                    " Also bit-padded: ~{eff} effective bits of {} declared.",
                    f.declared_bits
                ));
            }
        }
        return Classification {
            verdict: Verdict::Upsampled,
            reason,
            confidence: 0.6 + 0.35 * f.cutoff_confidence,
        };
    }

    if f.lossy_detected {
        let kind = f.lossy_kind.unwrap_or("lossy");
        return Classification {
            verdict: Verdict::LossyTranscode,
            reason: format!(
                "Lossless container but a steep brick-wall at ~{} kHz ({:.0} dB/kHz) typical of {} — likely transcoded from a lossy source.",
                khz(f.cutoff_hz),
                f.rolloff_db_per_khz,
                kind
            ),
            confidence: (0.6 + 0.35 * f.cutoff_confidence).min(0.97),
        };
    }

    if bit_padded {
        let eff = f.effective_bits.unwrap_or(f.declared_bits);
        return Classification {
            verdict: Verdict::BitPadded,
            reason: format!(
                "Declared {}-bit but only ~{} effective bits (low {} bits are always zero) — padded from a lower depth.",
                f.declared_bits,
                eff,
                f.declared_bits.saturating_sub(eff)
            ),
            confidence: 0.85,
        };
    }

    // Band-limited but not a clean upsample or a lossy codec brick-wall: content stops
    // abnormally low. Could be a genuinely band-limited/quiet source, a lossy source the
    // fingerprint didn't match, or just an HF-light passage in the analysed window. Do
    // NOT claim "full-bandwidth / verified" — report it honestly as inconclusive with low
    // confidence (review-2 #2: the verdict, pill, detected card and reason must agree).
    if f.cutoff_hz < BAND_LIMITED_MAX_HZ {
        return Classification {
            verdict: Verdict::Unknown,
            reason: format!(
                "Content only to ~{} kHz of {} kHz — well below full bandwidth, but not the clean \
                 cliff of an upsample or a lossy codec. Possibly a band-limited or lossy source, or \
                 just a quiet/HF-light passage; the analysed clip may not be representative. \
                 Analyse the full track to confirm.",
                khz(f.cutoff_hz),
                khz(f.nyquist_hz),
            ),
            confidence: (0.25 + 0.25 * f.cutoff_confidence).min(0.5),
        };
    }

    // Genuine.
    let bits_note = match f.effective_bits {
        Some(eff) => format!("~{eff} effective bits"),
        None => "float samples".to_string(),
    };
    Classification {
        verdict: Verdict::Genuine,
        reason: format!(
            "Full-range content to ~{} kHz (Nyquist {} kHz), {} — consistent with a genuine {} file.",
            khz(f.cutoff_hz),
            khz(f.nyquist_hz),
            bits_note,
            f.codec.to_uppercase()
        ),
        confidence: 0.55 + 0.4 * f.cutoff_confidence,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Features<'static> {
        Features {
            codec: "flac",
            cutoff_hz: 21_000.0,
            nyquist_hz: 22_050.0,
            rolloff_db_per_khz: 3.0,
            cutoff_confidence: 0.9,
            lossy_detected: false,
            lossy_kind: None,
            declared_bits: 16,
            effective_bits: Some(16),
        }
    }

    #[test]
    fn genuine_cd() {
        assert_eq!(classify(&base()).verdict, Verdict::Genuine);
    }

    #[test]
    fn upsampled_96k() {
        let f = Features {
            cutoff_hz: 22_000.0,
            nyquist_hz: 48_000.0,
            declared_bits: 24,
            effective_bits: Some(24),
            ..base()
        };
        assert_eq!(classify(&f).verdict, Verdict::Upsampled);
    }

    #[test]
    fn lossy_transcode_flac() {
        let f = Features {
            cutoff_hz: 16_000.0,
            nyquist_hz: 22_050.0,
            rolloff_db_per_khz: 30.0,
            lossy_detected: true,
            lossy_kind: Some("mp3"),
            ..base()
        };
        assert_eq!(classify(&f).verdict, Verdict::LossyTranscode);
    }

    #[test]
    fn bit_padded_24() {
        let f = Features {
            declared_bits: 24,
            effective_bits: Some(16),
            ..base()
        };
        assert_eq!(classify(&f).verdict, Verdict::BitPadded);
    }

    #[test]
    fn native_mp3_is_genuine_lossy() {
        let f = Features {
            codec: "mp3",
            cutoff_hz: 20_000.0,
            ..base()
        };
        assert_eq!(classify(&f).verdict, Verdict::Genuine);
    }

    #[test]
    fn band_limited_lossless_is_inconclusive_not_genuine() {
        // A 44.1 kHz FLAC whose content stops at ~6.2 kHz (far below Nyquist) and is
        // neither a clean upsample nor a detected lossy brick-wall must NOT read as a
        // confident "genuine / full-bandwidth" (review-2 #2) — it is inconclusive.
        let f = Features {
            cutoff_hz: 6_200.0,
            nyquist_hz: 22_050.0,
            rolloff_db_per_khz: 6.0,
            lossy_detected: false,
            declared_bits: 16,
            effective_bits: Some(16),
            ..base()
        };
        let c = classify(&f);
        assert_eq!(c.verdict, Verdict::Unknown);
        assert!(
            c.confidence <= 0.5,
            "band-limited verdict must be low-confidence, got {}",
            c.confidence
        );
        assert!(
            !c.reason.to_lowercase().contains("full-bandwidth"),
            "reason must not claim full bandwidth: {}",
            c.reason
        );
    }

    #[test]
    fn genuine_cd_with_normal_rolloff_stays_genuine() {
        // A real CD rolling off at ~18 kHz (above the band-limited floor) is still genuine.
        let f = Features {
            cutoff_hz: 18_000.0,
            ..base()
        };
        assert_eq!(classify(&f).verdict, Verdict::Genuine);
    }

    #[test]
    fn upsample_beats_lossy_when_at_standard_nyquist() {
        // Clean upsample is steep but sits at 22.05 kHz inside a 96 kHz file.
        let f = Features {
            cutoff_hz: 22_050.0,
            nyquist_hz: 48_000.0,
            rolloff_db_per_khz: 40.0,
            lossy_detected: false,
            declared_bits: 24,
            effective_bits: Some(24),
            ..base()
        };
        assert_eq!(classify(&f).verdict, Verdict::Upsampled);
    }

    #[test]
    fn upsampled_and_bit_padded_names_both() {
        // A 24/96 file that is really 16/44.1: upsampled wins, and the reason also says
        // how many bits are real.
        let f = Features {
            cutoff_hz: 22_050.0,
            nyquist_hz: 48_000.0,
            rolloff_db_per_khz: 40.0,
            lossy_detected: false,
            declared_bits: 24,
            effective_bits: Some(16),
            ..base()
        };
        let c = classify(&f);
        assert_eq!(c.verdict, Verdict::Upsampled);
        assert!(
            c.reason
                .contains("Also bit-padded: ~16 effective bits of 24 declared."),
            "{}",
            c.reason
        );
    }
}

#[cfg(test)]
mod label_tests {
    use super::Verdict;

    #[test]
    fn labels_are_the_stable_ui_keys() {
        let all = [
            Verdict::Genuine,
            Verdict::Upsampled,
            Verdict::BitPadded,
            Verdict::LossyTranscode,
            Verdict::Unknown,
        ];
        let labels: Vec<&str> = all.iter().map(|v| v.label()).collect();
        assert_eq!(
            labels,
            [
                "genuine",
                "upsampled",
                "bitPadded",
                "lossyTranscode",
                "unknown"
            ]
        );
    }
}
