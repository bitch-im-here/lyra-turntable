//! The output-sink abstraction.
//!
//! The decode worker feeds the device through this trait rather than through a
//! concrete [`lyra_output::OutputHandle`]. That keeps the worker's transport logic
//! testable against an in-memory fake (no audio, no hardware) and keeps the engine
//! compiling off-Windows, where the real WASAPI path is only a stub.
//!
//! The engine only *moves bytes* through a sink — it never reads or alters sample
//! values. Padding into the device container happens before `push` (off the
//! real-time render thread), exactly as `lyra-play` does it.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use lyra_core::{LyraError, OutputMode, PcmSpec, Result, SampleFormat, StreamSpec};
use lyra_output::{DeviceId, OutputOptions};

/// A live output stream the worker pushes device-format bytes into.
///
/// Implementations are `Send` so the worker thread can own one. `push` is
/// non-blocking: it returns how many of the given bytes the ring accepted, and the
/// caller carries the remainder to the next tick (back-pressure without blocking
/// commands). The counters come straight from [`lyra_output::OutputStats`].
pub(crate) trait AudioSink: Send {
    /// The format the device was opened with (its container may be wider than the
    /// source; padding bridges the gap).
    fn negotiated(&self) -> StreamSpec;

    /// `true` when this path does not alter samples (exclusive mode, or shared mode
    /// whose mix already matches the source).
    fn is_bit_perfect(&self) -> bool;

    /// WASAPI id of the endpoint actually opened (resolved default for `Default`), so the
    /// engine can report where audio truly plays (ux-004 A1). Empty when unknown.
    fn open_device_id(&self) -> &str {
        ""
    }

    /// Friendly name of the endpoint actually opened (A1). Empty when unknown.
    fn open_device_name(&self) -> &str {
        ""
    }

    /// Push device-format bytes into the ring, returning how many were accepted.
    fn push(&mut self, bytes: &[u8]) -> usize;

    /// Discard every unplayed byte still buffered toward the device so the next
    /// bytes pushed are the next thing it plays. The worker calls this on
    /// seek/stop/set-queue (never on pause) to drop the stale pre-seek tail that
    /// would otherwise play before the landed audio.
    ///
    /// Runs on the decode/worker thread and may block briefly (the real backend
    /// hands off to its feeder thread and waits for the ring to drain); it must
    /// never be called on a real-time render thread. Discarded frames were never
    /// played, so `frames_played` does not rewind.
    fn flush(&mut self);

    /// Frames the device has actually consumed since the stream opened.
    fn frames_played(&self) -> u64;

    /// Cumulative **counted** underrun events (while actively playing, outside a
    /// deliberate flush/open gap).
    fn underruns(&self) -> u64;

    /// Cumulative **raw** ring-empty events, including those suppressed while idle or
    /// in a deliberate gap. Defaults to [`AudioSink::underruns`] for sinks that do not
    /// distinguish (the offline/mocks).
    fn underruns_raw(&self) -> u64 {
        self.underruns()
    }

    /// Cumulative raw underruns that were suppressed (idle silence or a flush/open
    /// gap). Defaults to 0.
    fn underruns_suppressed(&self) -> u64 {
        0
    }

    /// `true` once the device was invalidated / unplugged mid-stream.
    fn device_lost(&self) -> bool;

    /// Tell the sink whether the engine is actively feeding it (playing, decoder
    /// loaded). While `false` the feeder still renders silence but does not count the
    /// ring-empty as an underrun (ADR-017 Part 1). Default no-op (offline/mocks).
    fn set_active(&self, _active: bool) {}

    /// Signal that the worker has primed the ring for this open, so the feeder's
    /// pre-`Start` wait can release even for a track shorter than the prime cushion
    /// (ADR-017 Part 2). Default no-op (offline/mocks).
    fn mark_primed(&self) {}

    /// Pause or resume the device almost immediately (ux-006 #1c). The real WASAPI sink
    /// fades the last/first ~12 ms and calls `IAudioClient::Stop`/`Start`, so the device
    /// falls silent within a few ms instead of draining the ~2 s ring, keeping the exact
    /// position (frozen clock) and a seamless resume. Default no-op (offline/mocks: there
    /// is no device to stop, and the worker already stops feeding on `playing = false`).
    fn set_paused(&self, _paused: bool) {}
}

/// Opens an [`AudioSink`] for a requested device [`StreamSpec`]. Boxed so tests can
/// inject a fake factory and the real one captures the device/mode/options.
pub(crate) type SinkFactory = Box<dyn FnMut(&StreamSpec) -> Result<Box<dyn AudioSink>> + Send>;

/// Build the real WASAPI-backed sink factory from the engine configuration.
pub(crate) fn wasapi_sink_factory(
    device: DeviceId,
    mode: OutputMode,
    opts: OutputOptions,
) -> SinkFactory {
    Box::new(move |spec: &StreamSpec| real::open(&device, spec, mode, opts.clone()))
}

/// Build an **offline** sink factory: no audio device is opened; every device-format
/// byte the worker would push is written to `path` (continuously across gapless
/// joins) and consumed instantly. This is the headless, silent bit-perfect capture
/// path for QA — the bytes are exactly what a real device tap would record, so the
/// file compares against the golden decode directly (ADR-004).
pub(crate) fn offline_sink_factory(path: PathBuf) -> Result<SinkFactory> {
    let file = File::create(&path)
        .map_err(|e| LyraError::Io(format!("creating offline tap {}: {e}", path.display())))?;
    let writer = Arc::new(Mutex::new(BufWriter::new(file)));
    Ok(Box::new(
        move |spec: &StreamSpec| -> Result<Box<dyn AudioSink>> {
            let pcm = match spec {
                StreamSpec::Pcm(p) => *p,
                StreamSpec::Dsd(_) => {
                    return Err(LyraError::Device(
                        "offline sink carries PCM/DoP frames, not a raw DSD spec".into(),
                    ))
                }
            };
            Ok(Box::new(OfflineSink {
                spec: *spec,
                pcm,
                writer: writer.clone(),
                played: Arc::new(AtomicU64::new(0)),
            }))
        },
    ))
}

/// An [`AudioSink`] that writes device bytes to a shared file instead of a device.
struct OfflineSink {
    spec: StreamSpec,
    pcm: PcmSpec,
    writer: Arc<Mutex<BufWriter<File>>>,
    played: Arc<AtomicU64>,
}

impl AudioSink for OfflineSink {
    fn negotiated(&self) -> StreamSpec {
        // No container widening offline: the worker pads source → this same spec
        // (identity), so the file holds source-format bytes for a direct compare.
        self.spec
    }

    fn is_bit_perfect(&self) -> bool {
        // The offline file records bytes unaltered; whether the *source* path is
        // bit-perfect is decided by the delivery (DSD→PCM sets `processed`).
        !matches!(self.pcm.format, SampleFormat::F32)
    }

    fn push(&mut self, bytes: &[u8]) -> usize {
        let bpf = self.pcm.bytes_per_frame().max(1);
        let whole = (bytes.len() / bpf) * bpf;
        if whole > 0 {
            let mut w = self.writer.lock().expect("offline writer");
            if w.write_all(&bytes[..whole]).is_err() {
                return 0;
            }
            self.played
                .fetch_add((whole / bpf) as u64, Ordering::Relaxed);
        }
        whole
    }

    fn flush(&mut self) {
        // No-op: the offline sink consumes every pushed byte instantly and does
        // not model the ring/device boundary, so an offline capture of a *seek*
        // still contains the pre-seek region. Offline is the continuous-playback
        // byte-equality proof (ADR-004), not a seek-realism proof — the stale
        // real-device tail is exactly what `flush` drops on hardware.
    }

    fn frames_played(&self) -> u64 {
        self.played.load(Ordering::Relaxed)
    }

    fn underruns(&self) -> u64 {
        0
    }

    fn device_lost(&self) -> bool {
        false
    }
}

#[cfg(windows)]
mod real {
    use super::AudioSink;
    use lyra_core::{OutputMode, Result, StreamSpec};
    use lyra_output::{DeviceId, OutputHandle, OutputOptions};

    /// Wraps a live [`OutputHandle`]. Dropping it stops the render/tap threads and
    /// releases the device (handled by `OutputHandle`'s own `Drop`).
    struct WasapiSink {
        handle: OutputHandle,
    }

    impl AudioSink for WasapiSink {
        fn negotiated(&self) -> StreamSpec {
            self.handle.negotiated()
        }

        fn is_bit_perfect(&self) -> bool {
            self.handle.is_bit_perfect()
        }

        fn open_device_id(&self) -> &str {
            self.handle.open_device_id()
        }

        fn open_device_name(&self) -> &str {
            self.handle.open_device_name()
        }

        fn push(&mut self, bytes: &[u8]) -> usize {
            let (_written, remainder) = self.handle.producer().push_partial_slice(bytes);
            bytes.len() - remainder.len()
        }

        fn flush(&mut self) {
            // Discard the ring via the RT-safe producer→feeder handshake. Blocks
            // on this (worker) thread until drained or the backend's timeout.
            self.handle.flush();
        }

        fn frames_played(&self) -> u64 {
            self.handle.stats().frames_played
        }

        fn underruns(&self) -> u64 {
            self.handle.stats().underruns
        }

        fn underruns_raw(&self) -> u64 {
            self.handle.stats().underruns_raw
        }

        fn underruns_suppressed(&self) -> u64 {
            self.handle.stats().underruns_suppressed
        }

        fn device_lost(&self) -> bool {
            self.handle.stats().device_lost
        }

        fn set_active(&self, active: bool) {
            self.handle.set_active(active);
        }

        fn mark_primed(&self) {
            self.handle.mark_primed();
        }

        fn set_paused(&self, paused: bool) {
            self.handle.set_paused(paused);
        }
    }

    pub(super) fn open(
        device: &DeviceId,
        spec: &StreamSpec,
        mode: OutputMode,
        opts: OutputOptions,
    ) -> Result<Box<dyn AudioSink>> {
        let handle = lyra_output::open(device, spec, mode, opts)?;
        Ok(Box::new(WasapiSink { handle }))
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use lyra_core::{PcmSpec, SampleFormat};
        use std::sync::atomic::Ordering;
        use std::time::{Duration, Instant};

        #[test]
        fn wasapi_sink_forwards_to_its_output_handle() {
            let spec = StreamSpec::Pcm(PcmSpec {
                rate: 48_000,
                channels: 2,
                bits_valid: 24,
                format: SampleFormat::S32,
            });
            let (handle, mut consumer, stats) =
                OutputHandle::detached(spec, true, "{fake-endpoint}", "Fake DAC", 8);
            let mut sink: Box<dyn AudioSink> = Box::new(WasapiSink { handle });

            assert_eq!(sink.negotiated(), spec);
            assert!(sink.is_bit_perfect());
            let (mixed, _, _) = OutputHandle::detached(spec, false, "", "", 8);
            assert!(!WasapiSink { handle: mixed }.is_bit_perfect());
            assert_eq!(sink.open_device_id(), "{fake-endpoint}");
            assert_eq!(sink.open_device_name(), "Fake DAC");

            // `push` reports only the bytes that fit in the ring.
            assert_eq!(sink.push(&[1, 2, 3, 4, 5, 6]), 6);
            assert_eq!(sink.push(&[7, 8, 9, 10]), 2);
            let got: Vec<u8> = std::iter::from_fn(|| consumer.pop().ok()).collect();
            assert_eq!(got, [1, 2, 3, 4, 5, 6, 7, 8]);

            stats.frames_played.store(480, Ordering::Relaxed);
            stats.underruns.store(2, Ordering::Relaxed);
            stats.underruns_raw.store(5, Ordering::Relaxed);
            stats.underruns_suppressed.store(3, Ordering::Relaxed);
            assert_eq!(sink.frames_played(), 480);
            assert_eq!(sink.underruns(), 2);
            assert_eq!(sink.underruns_raw(), 5);
            assert_eq!(sink.underruns_suppressed(), 3);
            assert!(!sink.device_lost());

            sink.set_active(true);
            assert!(stats.active.load(Ordering::Acquire));
            sink.set_paused(true);
            assert!(stats.paused.load(Ordering::Acquire));
            sink.mark_primed();
            assert!(stats.prime_done.load(Ordering::Acquire));

            // A lost device never acks a flush; the sink's flush still returns promptly.
            stats.device_lost.store(true, Ordering::Relaxed);
            assert!(sink.device_lost());
            let t0 = Instant::now();
            sink.flush();
            assert!(t0.elapsed() < Duration::from_millis(400));
            assert_eq!(stats.flush_req.load(Ordering::Acquire), 1);
        }
    }
}

#[cfg(not(windows))]
mod real {
    use super::AudioSink;
    use lyra_core::{LyraError, OutputMode, Result, StreamSpec};
    use lyra_output::{DeviceId, OutputOptions};

    pub(super) fn open(
        _device: &DeviceId,
        _spec: &StreamSpec,
        _mode: OutputMode,
        _opts: OutputOptions,
    ) -> Result<Box<dyn AudioSink>> {
        Err(LyraError::Device(
            "WASAPI output is only available on Windows (ADR-002)".into(),
        ))
    }
}

#[cfg(test)]
mod tests;
