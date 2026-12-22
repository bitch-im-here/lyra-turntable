//! Playback counters.
//!
//! [`SharedStats`] is the only state the real-time render thread writes, and it
//! writes it with plain atomics — no locks, no allocation (S04 real-time rules).
//! [`OutputStats`] is the snapshot the rest of the app reads.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// Atomic counters shared between the render thread (writer) and the owning
/// [`crate::WasapiDevice`] (reader). Only atomic stores happen on the render
/// thread.
#[derive(Debug, Default)]
pub struct SharedStats {
    /// Frames handed to the device since the stream started.
    pub frames_played: AtomicU64,
    /// Number of **counted** underrun events: a buffer filled partly or wholly with
    /// silence while the engine *intended to play* (see [`SharedStats::active`]) and
    /// outside a deliberate post-flush gap. This is the honest, audible-glitch count.
    pub underruns: AtomicU64,
    /// Every ring-empty event, regardless of intent or grace — the raw count. Always
    /// `underruns_raw == underruns + underruns_suppressed`.
    pub underruns_raw: AtomicU64,
    /// Raw underruns that were **not** counted: silence clocked while paused/stopped
    /// (not `active`), or the deliberate gap right after a flush/at device open.
    pub underruns_suppressed: AtomicU64,
    /// `true` while the engine is actively feeding the device and expects data
    /// (playing with a decoder loaded). The feeder still renders silence when this is
    /// `false`, but does **not** count the resulting ring-empty as an underrun, so an
    /// idle exclusive stream (paused / stopped / end-of-queue) stops inflating the
    /// count (ADR-017 Part 1). The worker owns this flag.
    pub active: AtomicBool,
    /// Set by the producer (worker) once it has synchronously primed the ring for a
    /// fresh device open (filled the cushion, or reached end of data). The feeder's
    /// pre-`Start` wait releases on this, so a track shorter than the prime cushion
    /// does not stall start-up for the whole timeout (ADR-017 Part 2).
    pub prime_done: AtomicBool,
    /// Set once if the device was invalidated / removed mid-stream.
    pub device_lost: AtomicBool,
    /// `true` while playback is **paused**. The owner (worker) sets it on Pause/Resume;
    /// the render thread reads it and, on the transition to paused, fades the last
    /// ~12 ms to zero and calls `IAudioClient::Stop` so the device goes silent within a
    /// few ms instead of draining the ~2 s decode ring (ux-006 #1c). On resume it calls
    /// `Start` and fades back in. `Stop` freezes the stream clock + buffers, so
    /// `frames_played` (hence the shown position) is preserved exactly and resume is
    /// seamless. Only the owner writes it.
    pub paused: AtomicBool,
    /// Flush generation **requested** by the owner side ([`crate::OutputHandle::flush`]).
    /// The producer bumps this to ask the feeder to discard all unplayed bytes in
    /// the ring. Monotonically increasing; starts at 0.
    pub flush_req: AtomicU64,
    /// Flush generation **acknowledged** by the feeder thread once it has drained
    /// the ring. The owner side waits for `flush_ack >= flush_req` to know the
    /// discard is complete. Only the feeder thread writes this; starts at 0.
    pub flush_ack: AtomicU64,
}

impl SharedStats {
    /// Read a consistent-enough snapshot for reporting.
    #[must_use]
    pub fn snapshot(&self, bit_perfect: bool) -> OutputStats {
        OutputStats {
            frames_played: self.frames_played.load(Ordering::Relaxed),
            underruns: self.underruns.load(Ordering::Relaxed),
            underruns_raw: self.underruns_raw.load(Ordering::Relaxed),
            underruns_suppressed: self.underruns_suppressed.load(Ordering::Relaxed),
            device_lost: self.device_lost.load(Ordering::Relaxed),
            bit_perfect,
        }
    }
}

/// A point-in-time view of playback health.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutputStats {
    /// Frames handed to the device since the stream started.
    pub frames_played: u64,
    /// Counted underrun events so far (while actively playing, outside flush grace).
    pub underruns: u64,
    /// Raw ring-empty events so far (including suppressed idle/flush silence).
    pub underruns_raw: u64,
    /// Raw underruns that were suppressed (idle silence or a deliberate flush gap).
    pub underruns_suppressed: u64,
    /// `true` if the device was invalidated / unplugged mid-stream.
    pub device_lost: bool,
    /// `true` when the negotiated path does not modify samples (exclusive mode);
    /// `false` in shared mode when the mix format differs from the source.
    pub bit_perfect: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_copies_every_counter_and_bit_perfect_flag() {
        let s = SharedStats::default();
        s.frames_played.store(12_345, Ordering::Relaxed);
        s.underruns.store(2, Ordering::Relaxed);
        s.underruns_raw.store(7, Ordering::Relaxed);
        s.underruns_suppressed.store(5, Ordering::Relaxed);
        s.device_lost.store(true, Ordering::Relaxed);

        let snap = s.snapshot(true);
        assert_eq!(
            snap,
            OutputStats {
                frames_played: 12_345,
                underruns: 2,
                underruns_raw: 7,
                underruns_suppressed: 5,
                device_lost: true,
                bit_perfect: true,
            }
        );
        assert!(!s.snapshot(false).bit_perfect);
    }
}
