//! [`OutputHandle`]: the owner-side handle to a running WASAPI stream.
//!
//! The render (feeder) thread owns the device and the ring consumer; this handle
//! owns the ring **producer** the caller pushes device-format bytes into, a
//! snapshot of the negotiated format, the shared atomic counters, and the join
//! handles for the feeder and the optional tap-drain thread. Dropping or
//! [`OutputHandle::stop`]-ping it tears the stream down in the right order.

use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use lyra_core::StreamSpec;

use crate::stats::{OutputStats, SharedStats};

/// A live output stream. Push device-format bytes into [`OutputHandle::producer`];
/// the feeder thread drains them to the device.
pub struct OutputHandle {
    pub(crate) producer: rtrb::Producer<u8>,
    pub(crate) negotiated: StreamSpec,
    pub(crate) bit_perfect: bool,
    /// WASAPI id + friendly name of the endpoint actually opened (ux-004 A1).
    pub(crate) open_device_id: String,
    pub(crate) open_device_name: String,
    pub(crate) stats: Arc<SharedStats>,
    pub(crate) stop: Arc<AtomicBool>,
    pub(crate) feeder: Option<JoinHandle<()>>,
    pub(crate) tap_drain: Option<JoinHandle<io::Result<()>>>,
    pub(crate) tap_dropped: Option<Arc<AtomicU64>>,
}

impl OutputHandle {
    /// A handle with **no device and no render thread**: bytes pushed into
    /// [`OutputHandle::producer`] land in the returned ring consumer, and the counters
    /// are the returned [`SharedStats`]. Lets code that wraps an `OutputHandle` (the
    /// engine's WASAPI sink) be tested without audio hardware. Nothing acknowledges a
    /// flush, so [`OutputHandle::flush`] waits for its timeout unless the caller sets
    /// `flush_ack` or `device_lost`. Test-only: built with the `test-support` feature,
    /// which only dev-dependencies enable.
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    #[must_use]
    pub fn detached(
        negotiated: StreamSpec,
        bit_perfect: bool,
        device_id: &str,
        device_name: &str,
        ring_bytes: usize,
    ) -> (Self, rtrb::Consumer<u8>, Arc<SharedStats>) {
        let (producer, consumer) = rtrb::RingBuffer::<u8>::new(ring_bytes);
        let stats = Arc::new(SharedStats::default());
        let handle = Self {
            producer,
            negotiated,
            bit_perfect,
            open_device_id: device_id.to_string(),
            open_device_name: device_name.to_string(),
            stats: Arc::clone(&stats),
            stop: Arc::new(AtomicBool::new(false)),
            feeder: None,
            tap_drain: None,
            tap_dropped: None,
        };
        (handle, consumer, stats)
    }

    /// The ring producer. Push bytes **in the negotiated device format** here
    /// (pad the source with [`crate::pad_frames`] first, off the render thread).
    pub fn producer(&mut self) -> &mut rtrb::Producer<u8> {
        &mut self.producer
    }

    /// The format the device was actually opened with (may be a wider container
    /// than the source; see [`crate::Negotiated`]).
    #[must_use]
    pub fn negotiated(&self) -> StreamSpec {
        self.negotiated
    }

    /// `true` when the path does not alter samples (exclusive mode, or shared mode
    /// whose mix format already matches the source).
    #[must_use]
    pub fn is_bit_perfect(&self) -> bool {
        self.bit_perfect
    }

    /// The WASAPI id of the endpoint actually opened. For `DeviceId::Default` this is
    /// the resolved default endpoint, so it is the truth about where audio plays (A1).
    #[must_use]
    pub fn open_device_id(&self) -> &str {
        &self.open_device_id
    }

    /// The friendly name of the endpoint actually opened (A1).
    #[must_use]
    pub fn open_device_name(&self) -> &str {
        &self.open_device_name
    }

    /// A snapshot of the playback counters.
    #[must_use]
    pub fn stats(&self) -> OutputStats {
        self.stats.snapshot(self.bit_perfect)
    }

    /// Set the "engine is actively feeding" flag the feeder reads before counting an
    /// underrun (ADR-017 Part 1). The worker sets `true` while playing with a decoder
    /// loaded, and `false` on pause / stop / end-of-queue / no decoder. While `false`
    /// the feeder still renders silence but does not count the ring-empty, so an idle
    /// exclusive stream stops inflating the underrun count. Cheap relaxed store; call
    /// from the worker thread, never the render thread.
    pub fn set_active(&self, active: bool) {
        self.stats.active.store(active, Ordering::Release);
    }

    /// Pause or resume the device within a few ms (ux-006 #1c). On pause the render
    /// thread fades the last ~12 ms to zero and calls `IAudioClient::Stop`, which
    /// freezes the stream (its clock and buffers stay intact), so the device falls
    /// silent almost immediately instead of draining the ~2 s decode ring — and
    /// [`OutputStats::frames_played`](crate::OutputStats::frames_played), hence the
    /// shown position, is preserved exactly. On resume it calls `Start` and fades back
    /// in from where the listener heard the pause. The decode ring is **not** flushed,
    /// so resume is seamless. Call from the worker thread, never the render thread;
    /// cheap release store.
    pub fn set_paused(&self, paused: bool) {
        self.stats.paused.store(paused, Ordering::Release);
    }

    /// Signal that the producer has finished the synchronous ring prime for this
    /// device open (ADR-017 Part 2). The feeder's pre-`Start` wait releases on this
    /// (or on the ring reaching the prime cushion, or a timeout), so a track shorter
    /// than the cushion does not stall start-up. Idempotent; set once per open.
    pub fn mark_primed(&self) {
        self.stats.prime_done.store(true, Ordering::Release);
    }

    /// Bytes the tap had to drop (ring overflow). `None` if no tap was attached;
    /// `Some(0)` proves the tap captured the whole stream.
    #[must_use]
    pub fn tap_dropped(&self) -> Option<u64> {
        self.tap_dropped.as_ref().map(|d| d.load(Ordering::Relaxed))
    }

    /// Discard every **unplayed** byte currently buffered in the ring, keeping the
    /// device open, so that bytes pushed into [`OutputHandle::producer`] *after*
    /// this call returns are the next thing the device plays — modulo the few ms
    /// already committed to the device's own hardware buffer, which is unavoidable
    /// and acceptable. The engine calls this on `Seek`/`Stop`/`SetQueue` so stale
    /// pre-seek audio (up to ~2 s of ring) does not play before the landed
    /// position (reviewer finding B1).
    ///
    /// # Mechanism
    /// The producer cannot move the consumer's read pointer, so this requests a
    /// flush generation and blocks until the feeder (render) thread drains the ring
    /// and acknowledges it — a lock-free, allocation-free discard on that thread.
    /// After this returns the caller should rebase its clock and push post-seek
    /// data; [`OutputStats::frames_played`](crate::OutputStats::frames_played) is
    /// **not** rewound (discarded bytes were never written to the device), and the
    /// intentional post-flush silence is not counted as an underrun.
    ///
    /// # Threading
    /// Call this from the engine's decode/worker thread — **not** the render
    /// thread. It may sleep. It is best-effort: it returns promptly (without an
    /// error) if the device is lost or if the feeder does not acknowledge within a
    /// short timeout, so a dying device can never hang the caller.
    pub fn flush(&self) {
        // Request a new flush generation; the feeder services >= this value.
        let target = self.stats.flush_req.fetch_add(1, Ordering::AcqRel) + 1;
        crate::diag::mark(crate::diag::FLUSH_REQ, target, 0);
        let deadline = Instant::now() + Duration::from_millis(500);
        loop {
            if self.stats.flush_ack.load(Ordering::Acquire) >= target {
                return; // feeder drained the ring
            }
            if self.stats.device_lost.load(Ordering::Relaxed) {
                return; // best-effort: a dead device never acks
            }
            if Instant::now() >= deadline {
                return; // best-effort timeout; never hang the caller
            }
            thread::sleep(Duration::from_millis(1));
        }
    }

    /// Alias for [`OutputHandle::flush`]: discard buffered audio without tearing the
    /// device down (used by the engine on `Stop`/`SetQueue`, which keep the device
    /// open before new data arrives).
    pub fn reset(&self) {
        self.flush();
    }

    /// Stop the stream and wait for the feeder and tap-drain threads to finish.
    pub fn stop(mut self) {
        self.shutdown();
    }

    /// Signal the feeder to stop, drop the producer so the ring is abandoned, and
    /// join both threads. Idempotent.
    fn shutdown(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(feeder) = self.feeder.take() {
            let _ = feeder.join();
        }
        // The feeder drops its TapWriter on exit, abandoning the tap ring, so the
        // drain thread finishes on its own.
        if let Some(drain) = self.tap_drain.take() {
            let _ = drain.join();
        }
    }
}

impl Drop for OutputHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lyra_core::{PcmSpec, SampleFormat};

    /// Build a handle with no feeder/tap (feeder: None) around a shared `stats`,
    /// so the flush handshake can be driven by hand. Drop is a no-op join.
    fn handle_with(stats: Arc<SharedStats>) -> OutputHandle {
        let (producer, _consumer) = rtrb::RingBuffer::<u8>::new(16);
        OutputHandle {
            producer,
            negotiated: StreamSpec::Pcm(PcmSpec {
                rate: 48_000,
                channels: 2,
                bits_valid: 24,
                format: SampleFormat::S32,
            }),
            bit_perfect: true,
            open_device_id: String::new(),
            open_device_name: String::new(),
            stats,
            stop: Arc::new(AtomicBool::new(false)),
            feeder: None,
            tap_drain: None,
            tap_dropped: None,
        }
    }

    #[test]
    fn flush_returns_promptly_when_device_lost() {
        let stats = Arc::new(SharedStats::default());
        stats.device_lost.store(true, Ordering::Relaxed);
        let handle = handle_with(Arc::clone(&stats));
        let start = Instant::now();
        handle.flush(); // no feeder will ever ack; must not hang
        assert!(
            start.elapsed() < Duration::from_millis(200),
            "flush must not block on a lost device"
        );
        // A request was still recorded (the engine's seek still proceeds).
        assert_eq!(stats.flush_req.load(Ordering::Acquire), 1);
    }

    #[test]
    fn flush_unblocks_when_feeder_acks() {
        let stats = Arc::new(SharedStats::default());
        let handle = handle_with(Arc::clone(&stats));
        // Stand-in feeder: wait for a request, then ack it.
        let feeder_stats = Arc::clone(&stats);
        let feeder = thread::spawn(move || loop {
            let req = feeder_stats.flush_req.load(Ordering::Acquire);
            if req > feeder_stats.flush_ack.load(Ordering::Acquire) {
                feeder_stats.flush_ack.store(req, Ordering::Release);
                return;
            }
            thread::sleep(Duration::from_millis(1));
        });
        handle.flush();
        feeder.join().unwrap();
        assert_eq!(stats.flush_ack.load(Ordering::Acquire), 1);
        // No device loss recorded on this path.
        assert!(!stats.device_lost.load(Ordering::Relaxed));
    }

    #[test]
    fn accessors_and_control_flags_reflect_handle_state() {
        let stats = Arc::new(SharedStats::default());
        let (producer, consumer) = rtrb::RingBuffer::<u8>::new(16);
        let dropped = Arc::new(AtomicU64::new(3));
        let stop = Arc::new(AtomicBool::new(false));
        let spec = StreamSpec::Pcm(PcmSpec {
            rate: 48_000,
            channels: 2,
            bits_valid: 24,
            format: SampleFormat::S32,
        });
        let mut handle = OutputHandle {
            producer,
            negotiated: spec,
            bit_perfect: true,
            open_device_id: "dev-1".into(),
            open_device_name: "Test DAC".into(),
            stats: Arc::clone(&stats),
            stop: Arc::clone(&stop),
            feeder: None,
            tap_drain: None,
            tap_dropped: Some(Arc::clone(&dropped)),
        };

        assert_eq!(handle.negotiated(), spec);
        assert!(handle.is_bit_perfect());
        assert_eq!(handle.open_device_id(), "dev-1");
        assert_eq!(handle.open_device_name(), "Test DAC");
        assert_eq!(handle.tap_dropped(), Some(3));

        handle.producer().push_entire_slice(&[1, 2, 3, 4]).unwrap();
        assert_eq!(consumer.slots(), 4);

        handle.set_active(true);
        assert!(stats.active.load(Ordering::Acquire));
        handle.set_paused(true);
        assert!(stats.paused.load(Ordering::Acquire));
        handle.mark_primed();
        assert!(stats.prime_done.load(Ordering::Acquire));

        stats.frames_played.store(99, Ordering::Relaxed);
        let snap = handle.stats();
        assert_eq!(snap.frames_played, 99);
        assert!(snap.bit_perfect);

        handle.reset();
        assert_eq!(stats.flush_req.load(Ordering::Acquire), 1);
    }

    #[test]
    fn stop_signals_and_joins_feeder_and_tap_threads() {
        let stats = Arc::new(SharedStats::default());
        let stop = Arc::new(AtomicBool::new(false));
        let stop_f = Arc::clone(&stop);
        let feeder_done = Arc::new(AtomicBool::new(false));
        let feeder_done_t = Arc::clone(&feeder_done);
        let tap_done = Arc::new(AtomicBool::new(false));
        let tap_done_t = Arc::clone(&tap_done);

        let feeder = thread::spawn(move || {
            while !stop_f.load(Ordering::Acquire) {
                thread::sleep(Duration::from_millis(1));
            }
            feeder_done_t.store(true, Ordering::Release);
        });
        let tap_drain = thread::spawn(move || {
            tap_done_t.store(true, Ordering::Release);
            Ok(())
        });

        let (producer, _consumer) = rtrb::RingBuffer::<u8>::new(8);
        let handle = OutputHandle {
            producer,
            negotiated: StreamSpec::Pcm(PcmSpec {
                rate: 44_100,
                channels: 2,
                bits_valid: 16,
                format: SampleFormat::S16,
            }),
            bit_perfect: false,
            open_device_id: String::new(),
            open_device_name: String::new(),
            stats,
            stop,
            feeder: Some(feeder),
            tap_drain: Some(tap_drain),
            tap_dropped: None,
        };
        assert_eq!(handle.tap_dropped(), None);
        handle.stop();
        assert!(feeder_done.load(Ordering::Acquire));
        assert!(tap_done.load(Ordering::Acquire));
    }
}
