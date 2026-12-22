//! ReplayGain loudness measurement, built on the shared EBU R128 loudness pass
//! (ADR-021).
//!
//! This is the measurement half of ReplayGain: it decodes a file off the audio
//! thread and returns its integrated loudness and sample peak, plus the 400 ms
//! gating blocks needed to merge several tracks into one **album** loudness. It
//! deliberately reuses the exact [`crate::loudness`] accumulator the quality
//! analyzer uses, so a track's ReplayGain measurement and its quality report agree
//! to the bit.
//!
//! It is **read-only** with respect to the audio file (decode only, no tag writes);
//! turning a measurement into stored gain values and tags lives in `lyra-library`.
//! The gain *math* (−18 LUFS reference, clipping cap) lives in `lyra-core`.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use lyra_core::{LyraError, Result, SampleFormat};
use serde::{Deserialize, Serialize};

use crate::loudness::{self, Loudness};
use crate::{decode, AnalyzeOptions, CANCELLED_MSG};

/// The loudness measurement of one track, for ReplayGain.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackLoudness {
    /// Integrated loudness (LUFS), or `None` for silence / an unmeasurable (DSD)
    /// source. ReplayGain track gain = `−18 − integrated` (see
    /// [`lyra_core::gain_from_loudness`]).
    pub integrated_lufs: Option<f64>,
    /// Sample peak, linear (1.0 = full scale) — the ReplayGain track peak.
    pub sample_peak: f64,
    /// 4× oversampled true peak (dBTP), informational.
    pub true_peak_dbtp: f64,
    /// Samples at or above digital full scale.
    pub clipped_samples: u64,
    /// Seconds actually analyzed.
    pub analyzed_seconds: f64,
    /// `true` when the source could not be measured in the PCM domain (DSD /
    /// unsupported); then [`Self::integrated_lufs`] is `None`.
    pub unmeasurable: bool,
    /// The 400 ms gating-block mean powers, for album aggregation. Not serialized to
    /// the webview (internal to the scan).
    #[serde(skip)]
    pub block_powers: Vec<f64>,
}

impl TrackLoudness {
    /// An unmeasurable (DSD / unsupported) result.
    fn unmeasurable() -> Self {
        Self {
            integrated_lufs: None,
            sample_peak: 0.0,
            true_peak_dbtp: -120.0,
            clipped_samples: 0,
            analyzed_seconds: 0.0,
            unmeasurable: true,
            block_powers: Vec::new(),
        }
    }
}

/// Measure the loudness and peak of the track at `path`.
///
/// Pass [`AnalyzeOptions::full`] for an accurate ReplayGain value (the whole track);
/// the fast 30 s option is only for a quick preview. An optional `cancel` token is
/// checked per decoded block.
///
/// A DSD or otherwise undecodable container is **not** an error: it returns a
/// [`TrackLoudness::unmeasurable`] result (ReplayGain is not applied to DSD).
///
/// # Errors
/// Returns [`LyraError`] only if a readable PCM file fails mid-decode, or
/// [`LyraError::InvalidState`] with [`CANCELLED_MSG`] if cancelled.
pub fn measure_loudness(
    path: &Path,
    opts: AnalyzeOptions,
    cancel: Option<&AtomicBool>,
) -> Result<TrackLoudness> {
    let mut src = match decode::Source::open(path) {
        Ok(s) => s,
        Err(LyraError::UnsupportedFormat(_)) => return Ok(TrackLoudness::unmeasurable()),
        Err(e) => return Err(e),
    };

    let rate = src.rate();
    let nch = src.channels();
    let fmt = src.format();
    let bits = src.bits_valid();
    let is_float = fmt == SampleFormat::F32;
    let max_frames = opts
        .max_seconds
        .map(|s| (s * f64::from(rate)).ceil() as u64);

    let mut loud = Loudness::new(rate, nch, if is_float { 0 } else { bits });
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
        loud.push(&chans);
        frames_done += use_frames as u64;
        if matches!(max_frames, Some(mx) if frames_done >= mx) {
            break;
        }
    }

    let r = loud.finish();
    Ok(TrackLoudness {
        integrated_lufs: r.integrated_lufs,
        sample_peak: r.sample_peak_linear,
        true_peak_dbtp: r.true_peak_dbtp,
        clipped_samples: r.clipped_samples,
        analyzed_seconds: frames_done as f64 / f64::from(rate.max(1)),
        unmeasurable: false,
        block_powers: r.block_powers,
    })
}

/// Aggregate several tracks' measurements into an **album** `(integrated_lufs,
/// sample_peak)`: the integrated loudness of all their 400 ms blocks as if the album
/// were one continuous stream (the ReplayGain album standard), and the loudest
/// sample peak across the album. Unmeasurable tracks contribute nothing.
#[must_use]
pub fn album_values(tracks: &[TrackLoudness]) -> (Option<f64>, f64) {
    let mut blocks: Vec<f64> = Vec::new();
    let mut peak = 0.0f64;
    for t in tracks {
        blocks.extend_from_slice(&t.block_powers);
        peak = peak.max(t.sample_peak);
    }
    (loudness::integrated_from_blocks(&blocks), peak)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_errors() {
        let err = measure_loudness(
            Path::new("C:/no/such/file.flac"),
            AnalyzeOptions::full(),
            None,
        );
        assert!(err.is_err());
    }

    #[test]
    fn album_of_nothing_is_none() {
        let (lufs, peak) = album_values(&[]);
        assert!(lufs.is_none());
        assert_eq!(peak, 0.0);
    }

    /// A mono 16-bit 8 kHz sine WAV of `frames` frames.
    fn write_wav(path: &Path, frames: u32) {
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + frames * 2).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        for v in [1u16, 1] {
            b.extend_from_slice(&v.to_le_bytes());
        }
        for v in [8_000u32, 16_000] {
            b.extend_from_slice(&v.to_le_bytes());
        }
        for v in [2u16, 16] {
            b.extend_from_slice(&v.to_le_bytes());
        }
        b.extend_from_slice(b"data");
        b.extend_from_slice(&(frames * 2).to_le_bytes());
        for i in 0..frames {
            let s = ((f64::from(i) * 0.3).sin() * 8_000.0) as i16;
            b.extend_from_slice(&s.to_le_bytes());
        }
        std::fs::write(path, b).unwrap();
    }

    #[test]
    fn preview_limit_cancellation_and_unsupported_containers() {
        let dir = std::env::temp_dir().join(format!("lyra-an-rg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("tone.wav");
        write_wav(&wav, 8_000); // 1 s

        let preview = measure_loudness(
            &wav,
            AnalyzeOptions {
                max_seconds: Some(0.25),
            },
            None,
        )
        .unwrap();
        assert!(
            (preview.analyzed_seconds - 0.25).abs() < 0.01,
            "{}",
            preview.analyzed_seconds
        );
        let full = measure_loudness(&wav, AnalyzeOptions::full(), None).unwrap();
        assert!(
            (full.analyzed_seconds - 1.0).abs() < 0.01,
            "{}",
            full.analyzed_seconds
        );
        assert!(!full.unmeasurable && full.sample_peak > 0.2);

        let cancel = AtomicBool::new(true);
        match measure_loudness(&wav, AnalyzeOptions::full(), Some(&cancel)) {
            Err(LyraError::InvalidState(m)) => assert_eq!(m, CANCELLED_MSG),
            other => panic!("expected the cancelled error, got {other:?}"),
        }

        let txt = dir.join("notes.txt");
        std::fs::write(&txt, b"not audio").unwrap();
        let u = measure_loudness(&txt, AnalyzeOptions::full(), None).unwrap();
        assert!(u.unmeasurable && u.integrated_lufs.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn album_peak_is_the_loudest_track() {
        let t = |peak: f64| TrackLoudness {
            sample_peak: peak,
            ..TrackLoudness::unmeasurable()
        };
        let (_lufs, peak) = album_values(&[t(0.5), t(0.9), t(0.3)]);
        assert_eq!(peak, 0.9);
    }
}
