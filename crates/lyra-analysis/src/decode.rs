//! Streaming PCM source for analysis: wraps `lyra-decode` and deinterleaves each
//! decoded block into per-channel `f64` without resampling or dither.
//!
//! The analyzer runs off the audio thread, so this reads blocks from the
//! `lyra-decode` native-PCM decoder (FLAC/WAV/AIFF/ALAC/MP3/AAC/Vorbis) and hands
//! the orchestrator both the raw container bytes (for integer-code analyses) and a
//! deinterleaved `f64` view (for the spectral/loudness/dynamics analyses). DSD
//! containers are not decoded here (they are 1-bit); the orchestrator reports them
//! as `Unknown` rather than guessing.

use std::path::Path;

use lyra_core::{Decoder, LyraError, PcmSpec, Result, SampleFormat, StreamSpec};

use crate::sample::read_f64;

/// A streaming PCM source over one file.
pub struct Source {
    dec: Box<dyn Decoder>,
    spec: PcmSpec,
    total_frames: Option<u64>,
    codec: &'static str,
}

impl Source {
    /// Open `path` for analysis. Returns [`LyraError::UnsupportedFormat`] for a DSD
    /// container (handled as `Unknown` upstream) or any non-PCM source.
    pub fn open(path: &Path) -> Result<Self> {
        let (dec, info) = lyra_decode::open_for_analysis(path)?;
        let spec = match info.spec {
            StreamSpec::Pcm(p) => p,
            StreamSpec::Dsd(_) => {
                return Err(LyraError::UnsupportedFormat(
                    "DSD (1-bit) analysis not supported".into(),
                ))
            }
        };
        Ok(Self {
            dec,
            spec,
            total_frames: info.total_frames,
            codec: info.codec,
        })
    }

    /// The source PCM spec (rate, channels, valid bits, container).
    #[must_use]
    pub fn spec(&self) -> PcmSpec {
        self.spec
    }

    /// Source sample rate in Hz.
    #[must_use]
    pub fn rate(&self) -> u32 {
        self.spec.rate
    }

    /// Channel count.
    #[must_use]
    pub fn channels(&self) -> usize {
        self.spec.channels as usize
    }

    /// Container sample format.
    #[must_use]
    pub fn format(&self) -> SampleFormat {
        self.spec.format
    }

    /// Declared valid bits per sample.
    #[must_use]
    pub fn bits_valid(&self) -> u8 {
        self.spec.bits_valid
    }

    /// Exact source length in frames, if the container states it.
    #[must_use]
    pub fn total_frames(&self) -> Option<u64> {
        self.total_frames
    }

    /// Codec name from the decoder (`"flac"`, `"wav"`, `"mp3"`, …).
    #[must_use]
    pub fn codec(&self) -> &'static str {
        self.codec
    }

    /// Read the next decoded block into `raw` (cleared first). Returns the number of
    /// frames; `0` means end of stream.
    pub fn read_raw(&mut self, raw: &mut Vec<u8>) -> Result<usize> {
        raw.clear();
        self.dec.read(raw)
    }
}

/// Deinterleave `raw` (one block of `frames` interleaved frames in `spec`) into the
/// per-channel buffers `chans` (each cleared and refilled). `chans.len()` must equal
/// the channel count.
pub fn deinterleave(spec: PcmSpec, raw: &[u8], frames: usize, chans: &mut [Vec<f64>]) {
    let ch = spec.channels as usize;
    let bps = spec.format.bytes_per_sample();
    for c in chans.iter_mut() {
        c.clear();
    }
    for f in 0..frames {
        let base = f * ch * bps;
        for (c, buf) in chans.iter_mut().enumerate().take(ch) {
            let off = base + c * bps;
            buf.push(read_f64(spec.format, &raw[off..off + bps]));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deinterleave_splits_stereo() {
        let spec = PcmSpec {
            rate: 44_100,
            channels: 2,
            bits_valid: 16,
            format: SampleFormat::S16,
        };
        // frames: (L=16384, R=-16384), (L=0, R=32767)
        let mut raw = Vec::new();
        raw.extend_from_slice(&16_384i16.to_le_bytes());
        raw.extend_from_slice(&(-16_384i16).to_le_bytes());
        raw.extend_from_slice(&0i16.to_le_bytes());
        raw.extend_from_slice(&32_767i16.to_le_bytes());
        let mut chans = vec![Vec::new(), Vec::new()];
        deinterleave(spec, &raw, 2, &mut chans);
        assert!((chans[0][0] - 0.5).abs() < 1e-6);
        assert!((chans[1][0] + 0.5).abs() < 1e-6);
        assert!((chans[0][1]).abs() < 1e-6);
        assert!(chans[1][1] > 0.999);
    }
}
