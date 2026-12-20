//! S09 — Lyra audio-quality analyzer (ADR-019).
//!
//! Decodes a file off the audio thread and measures, in one streaming pass:
//! a downsampled **spectrogram** matrix and **average spectrum** (for the charts),
//! the content **cutoff** vs the source Nyquist (upsampling), **effective bit
//! depth** (bit-padding), a **lossy brick-wall fingerprint** (transcodes), the
//! **DR** crest, **EBU R128** integrated loudness, the 4× **true peak**, the
//! **sample peak** and **clipped sample** count — then a [`Verdict`] with a
//! human-readable reason.
//!
//! The analyzer is **read-only** with respect to the audio file: it only opens the
//! file for reading through `lyra-decode` and never writes, retags or renames it
//! (CLAUDE.md "the user's audio files are never changed by default"). The optional
//! [`AnalysisCache`] writes only its own SQLite database.
//!
//! # Scope
//! PCM containers (FLAC, WAV, AIFF, ALAC, MP3, AAC, Vorbis). DSD (1-bit) is not
//! decoded here and yields an [`Verdict::Unknown`] result rather than a guess.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Instant, UNIX_EPOCH};

use lyra_core::{LyraError, Result, SampleFormat};
use serde::{Deserialize, Serialize};

mod cache;
mod decode;
mod dynamics;
mod fft;
mod loudness;
mod replaygain;
mod sample;
mod spectral;
mod verdict;

pub use cache::AnalysisCache;
pub use loudness::integrated_from_blocks;
pub use replaygain::{album_values, measure_loudness, TrackLoudness};
pub use spectral::{AvgSpectrum, LossyFingerprint, Spectrogram};
pub use verdict::Verdict;

/// Options controlling how much of a file is analyzed.
#[derive(Debug, Clone, Copy)]
pub struct AnalyzeOptions {
    /// Seconds to analyze from the start; `None` analyzes the whole track.
    pub max_seconds: Option<f64>,
}

impl Default for AnalyzeOptions {
    fn default() -> Self {
        Self {
            max_seconds: Some(30.0),
        }
    }
}

impl AnalyzeOptions {
    /// The fast first-30-seconds pass (the default).
    #[must_use]
    pub fn fast() -> Self {
        Self {
            max_seconds: Some(30.0),
        }
    }
    /// The full-track pass.
    #[must_use]
    pub fn full() -> Self {
        Self { max_seconds: None }
    }
}

/// The complete analysis of one track. Serializes to camelCase for the webview and
/// the cache. All chart matrices and scalar measures a quality UI needs are here.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    /// Absolute source path.
    pub path: String,
    /// File size in bytes at analysis time (cache key component).
    pub file_size: u64,
    /// File modification time, whole Unix seconds (cache key component).
    pub mtime: i64,
    /// Decoder codec name (`"flac"`, `"mp3"`, …).
    pub codec: String,
    /// Lower-case container extension (`"flac"`).
    pub container_ext: String,
    /// Source sample rate (Hz).
    pub sample_rate: u32,
    /// Channel count.
    pub channels: u16,
    /// Declared valid bits per sample (0 for float).
    pub declared_bits: u8,
    /// Measured effective bits, or `None` for float/too-quiet.
    pub effective_bits: Option<u8>,
    /// Track duration (seconds); exact when the container states its length.
    pub duration_seconds: f64,
    /// Seconds actually analyzed in this pass.
    pub analyzed_seconds: f64,
    /// `true` when the whole track was analyzed (not just the fast pass).
    pub full_track: bool,
    /// Downsampled spectrogram matrix (time × log-freq, dB).
    pub spectrogram: Spectrogram,
    /// Average magnitude spectrum (log-freq, dB).
    pub avg_spectrum: AvgSpectrum,
    /// Detected content cutoff (Hz).
    pub cutoff_hz: f64,
    /// 0..1 confidence in the cutoff being a real band limit.
    pub cutoff_confidence: f64,
    /// Source Nyquist (Hz).
    pub nyquist_hz: f64,
    /// Roll-off steepness just above the cutoff (dB/kHz).
    pub rolloff_db_per_khz: f64,
    /// The lossy brick-wall fingerprint.
    pub lossy: LossyFingerprint,
    /// DR crest value (dB), or `None` for silence.
    pub dr: Option<f64>,
    /// EBU R128 integrated loudness (LUFS), or `None` if below the gate.
    pub integrated_lufs: Option<f64>,
    /// 4× oversampled true peak (dBTP).
    pub true_peak_dbtp: f64,
    /// Sample peak (dBFS).
    pub sample_peak_dbfs: f64,
    /// Samples at or above digital full scale.
    pub clipped_samples: u64,
    /// The verdict label (`"genuine"`, `"upsampled"`, `"bitPadded"`,
    /// `"lossyTranscode"`, `"unknown"`).
    pub verdict: String,
    /// 0..1 confidence in the verdict.
    pub verdict_confidence: f64,
    /// Human-readable reason, with numbers.
    pub reason: String,
    /// Wall-clock analysis time (milliseconds).
    pub analysis_ms: u64,
}

/// Error returned when analysis was cancelled via the token.
pub const CANCELLED_MSG: &str = "analysis cancelled";

/// Analyze `path`. Pass an optional `cancel` token (checked per decoded block) to
/// abort early; a cancelled run returns [`LyraError::InvalidState`] with
/// [`CANCELLED_MSG`].
///
/// # Errors
/// Returns [`LyraError`] if the file cannot be read or measured. A DSD or otherwise
/// unsupported container is not an error — it returns an [`Verdict::Unknown`]
/// [`Analysis`].
pub fn analyze(path: &Path, opts: AnalyzeOptions, cancel: Option<&AtomicBool>) -> Result<Analysis> {
    // Keep all decoder and measurement state local to one track. Callers can
    // continue the scan or reuse their locked cache after a decoder failure.
    std::panic::catch_unwind(|| analyze_track(path, opts, cancel))
        .map_err(|_| LyraError::Decode("could not analyze track".into()))?
}

fn analyze_track(
    path: &Path,
    opts: AnalyzeOptions,
    cancel: Option<&AtomicBool>,
) -> Result<Analysis> {
    let start = Instant::now();
    let (file_size, mtime) = stat(path);
    let container_ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();

    let mut src = match decode::Source::open(path) {
        Ok(s) => s,
        Err(LyraError::UnsupportedFormat(_)) => {
            // DSD / unsupported: honest Unknown, no crash.
            return Ok(unknown_analysis(
                path,
                file_size,
                mtime,
                &container_ext,
                start,
            ));
        }
        Err(e) => return Err(e),
    };

    let rate = src.rate();
    if !(8_000..=768_000).contains(&rate) {
        return Err(LyraError::Decode(format!(
            "unsupported analysis rate: {rate} Hz"
        )));
    }
    let nch = src.channels();
    let fmt = src.format();
    let bits = src.bits_valid();
    let bytes_per_sample = fmt.bytes_per_sample();
    let is_float = fmt == SampleFormat::F32;

    let max_frames = opts
        .max_seconds
        .map(|s| (s * f64::from(rate)).ceil() as u64);

    let mut spectral = spectral::Spectral::new(rate);
    let mut loud = loudness::Loudness::new(rate, nch, if is_float { 0 } else { bits });
    let mut dr = dynamics::Dr::new(rate, nch);
    let mut bd = dynamics::BitDepth::new(bits);

    let mut raw: Vec<u8> = Vec::new();
    let mut chans: Vec<Vec<f64>> = (0..nch).map(|_| Vec::new()).collect();
    let mut frames_done: u64 = 0;

    loop {
        if let Some(c) = cancel {
            if c.load(Ordering::Relaxed) {
                return Err(LyraError::InvalidState(CANCELLED_MSG.into()));
            }
        }
        let got = src.read_raw(&mut raw)?;
        if got == 0 {
            break;
        }
        let use_frames = match max_frames {
            Some(mx) if frames_done >= mx => break,
            Some(mx) => (got as u64).min(mx - frames_done) as usize,
            None => got,
        };

        decode::deinterleave(src.spec(), &raw, use_frames, &mut chans);
        spectral.push(&chans);
        loud.push(&chans);
        dr.push(&chans);

        if !is_float {
            for f in 0..use_frames {
                let base = f * nch * bytes_per_sample;
                for c in 0..nch {
                    let off = base + c * bytes_per_sample;
                    if let Some(code) =
                        sample::read_int_rj(fmt, bits, &raw[off..off + bytes_per_sample])
                    {
                        bd.push_int(code);
                    }
                }
            }
        }

        frames_done += use_frames as u64;
        if matches!(max_frames, Some(mx) if frames_done >= mx) {
            break;
        }
    }

    if frames_done == 0 {
        return Err(LyraError::Decode("no audio frames to analyze".into()));
    }
    // Playback treats EOF as a normal stop. For measurements, distinguish an
    // intentional fast pass from a short read in a stream with an exact length.
    // Lossy streams may report estimates or include encoder padding.
    let total_frames = src.total_frames();
    if matches!(src.codec(), "wav" | "flac" | "alac")
        && total_frames.is_some_and(|total| frames_done < total)
        && max_frames.is_none_or(|limit| frames_done < limit)
    {
        return Err(LyraError::Decode(
            "audio ended before the requested measurement".into(),
        ));
    }
    spectral.finish_tail();
    let spec = spectral.finish();
    let loud_r = loud.finish();
    let dr_v = dr.finish();
    let bd_r = bd.finish();

    let classification = verdict::classify(&verdict::Features {
        codec: src.codec(),
        cutoff_hz: spec.cutoff_hz,
        nyquist_hz: spec.nyquist_hz,
        rolloff_db_per_khz: spec.rolloff_db_per_khz,
        cutoff_confidence: spec.cutoff_confidence,
        lossy_detected: spec.lossy.detected,
        lossy_kind: spec.lossy.kind.as_deref(),
        declared_bits: bits,
        effective_bits: bd_r.effective,
    });

    let duration_seconds = total_frames.map_or(frames_done as f64 / f64::from(rate), |t| {
        t as f64 / f64::from(rate)
    });
    let analyzed_seconds = frames_done as f64 / f64::from(rate);
    let full_track = max_frames.is_none() || total_frames.is_some_and(|t| frames_done >= t);

    Ok(Analysis {
        path: abs_string(path),
        file_size,
        mtime,
        codec: src.codec().to_string(),
        container_ext,
        sample_rate: rate,
        channels: nch as u16,
        declared_bits: if is_float { 0 } else { bits },
        effective_bits: bd_r.effective,
        duration_seconds,
        analyzed_seconds,
        full_track,
        spectrogram: spec.spectrogram,
        avg_spectrum: spec.avg_spectrum,
        cutoff_hz: spec.cutoff_hz,
        cutoff_confidence: spec.cutoff_confidence,
        nyquist_hz: spec.nyquist_hz,
        rolloff_db_per_khz: spec.rolloff_db_per_khz,
        lossy: spec.lossy,
        dr: dr_v,
        integrated_lufs: loud_r.integrated_lufs,
        true_peak_dbtp: loud_r.true_peak_dbtp,
        sample_peak_dbfs: loud_r.sample_peak_dbfs,
        clipped_samples: loud_r.clipped_samples,
        verdict: classification.verdict.label().to_string(),
        verdict_confidence: classification.confidence,
        reason: classification.reason,
        analysis_ms: start.elapsed().as_millis() as u64,
    })
}

/// Build the `Unknown` result for a DSD/unsupported container (no crash, no guess).
fn unknown_analysis(
    path: &Path,
    file_size: u64,
    mtime: i64,
    ext: &str,
    start: Instant,
) -> Analysis {
    let reason = if matches!(ext, "dsf" | "dff") {
        "DSD (1-bit) source — natively high-resolution; PCM-domain quality analysis is not applied."
    } else {
        "Unsupported or undecodable container — no quality analysis available."
    };
    Analysis {
        path: abs_string(path),
        file_size,
        mtime,
        codec: ext.to_string(),
        container_ext: ext.to_string(),
        sample_rate: 0,
        channels: 0,
        declared_bits: 0,
        effective_bits: None,
        duration_seconds: 0.0,
        analyzed_seconds: 0.0,
        full_track: false,
        spectrogram: Spectrogram {
            times_sec: vec![],
            freqs_hz: vec![],
            db: vec![],
            db_min: -120.0,
            db_max: 0.0,
        },
        avg_spectrum: AvgSpectrum {
            freqs_hz: vec![],
            db: vec![],
        },
        cutoff_hz: 0.0,
        cutoff_confidence: 0.0,
        nyquist_hz: 0.0,
        rolloff_db_per_khz: 0.0,
        lossy: LossyFingerprint {
            detected: false,
            shelf_hz: None,
            kind: None,
            score: 0.0,
        },
        dr: None,
        integrated_lufs: None,
        true_peak_dbtp: -120.0,
        sample_peak_dbfs: -120.0,
        clipped_samples: 0,
        verdict: Verdict::Unknown.label().to_string(),
        verdict_confidence: 0.0,
        reason: reason.to_string(),
        analysis_ms: start.elapsed().as_millis() as u64,
    }
}

/// Stat `path` for `(size, mtime_secs)`, defaulting to zeros if unreadable.
fn stat(path: &Path) -> (u64, i64) {
    match std::fs::metadata(path) {
        Ok(md) => {
            let mtime = md
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_secs() as i64);
            (md.len(), mtime)
        }
        Err(_) => (0, 0),
    }
}

/// Absolute path as a string (falls back to the input on error).
fn abs_string(path: &Path) -> String {
    std::path::absolute(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn options_defaults_to_fast() {
        assert_eq!(AnalyzeOptions::default().max_seconds, Some(30.0));
        assert_eq!(AnalyzeOptions::full().max_seconds, None);
    }

    #[test]
    fn unknown_for_missing_file() {
        // A nonexistent .flac: decode fails with an I/O error (not Unsupported).
        let err = analyze(
            Path::new("C:/no/such/file.flac"),
            AnalyzeOptions::fast(),
            None,
        );
        assert!(err.is_err());
    }
}
