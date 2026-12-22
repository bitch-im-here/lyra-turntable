//! The decode worker thread.
//!
//! The worker owns the current decoder, the next-track pre-roll, the DSD delivery
//! state and the output [`AudioSink`]. It opens tracks, fills the output ring
//! (never blocking on the control channel), and reports playback position from the
//! frames the device has consumed. It talks to the control thread over two
//! [`crossbeam_channel`] queues: it receives [`WorkerCmd`] and sends [`WorkerEvt`].
//!
//! # Gapless (P3.3)
//! Control arms the worker with the next queue entry ([`WorkerCmd::PreloadNext`]).
//! The worker opens that decoder ahead of the current track's end (the pre-roll).
//! When the current track reaches its end the worker **appends** the next track's
//! frames to the same ring with no inserted silence when the device spec is
//! unchanged, or drains the ring and re-opens the device when the spec changes
//! (emitting [`WorkerEvt::Advanced`] either way). Two virtual tracks of one cue
//! image reuse the single open decoder across the join (no re-open, no re-seek when
//! contiguous).
//!
//! Only the worker moves audio bytes, and it only *moves* them — padding into the
//! device container happens here (off the real-time render thread), never any
//! change to sample values on a bit-perfect path.

use std::time::{Duration, Instant};

use crossbeam_channel::{Receiver, Sender};
use lyra_core::{CrossfeedConfig, EqConfig, LyraError, PcmSpec, StreamSpec, TrackInfo, TrackRef};
use lyra_output::pad_frames;

use crate::clock::PositionClock;
use crate::dsp::{DspChain, DspConfig};
use crate::sink::{AudioSink, SinkFactory};
use crate::source::{Delivery, Opened, Resolved, SourceBox};

/// How often the worker wakes to pump audio and poll stats.
const TICK: Duration = Duration::from_millis(5);
/// Minimum spacing between periodic position reports (~10×/second).
const POSITION_INTERVAL: Duration = Duration::from_millis(100);
/// Depth of audio the pump keeps buffered **ahead of the device**, as a wall-clock
/// duration of device output.
///
/// Each wake the pump tops the ring up to this cushion rather than stopping after a
/// fixed number of decode chunks. The cushion is sized so that neither the heavier
/// first fill on the DSD→PCM path (a whole-chunk FIR before any frames exist) nor a
/// transient converter-cost spike can drain the ring between 5 ms ticks: at
/// 176.4 kHz the device eats ~882 frames per tick, and 250 ms is ~44 100 frames of
/// slack. It stays well under `lyra_output`'s ~2 s ring, so production is bounded
/// and never fights back-pressure for the common case.
///
/// Replacing the old fixed 8-chunk cap matters for DSD→PCM because one decode read
/// yields 16× fewer output frames after decimation; a fixed small chunk budget
/// could produce fewer frames per tick than the device consumes and starve the ring
/// periodically. A frame-depth target keeps the feed rate matched to the device
/// regardless of the per-chunk output size.
const FILL_TARGET: Duration = Duration::from_millis(250);
/// Hard safety cap on produce iterations per wake. The real bound on per-tick work
/// is [`FILL_TARGET`] worth of frames; this only guards against a pathological
/// zero-output read loop (far above the chunk count any real fill needs).
const MAX_PRODUCE_ITERS_PER_TICK: usize = 4096;

/// A request from the control thread to the worker.
pub(crate) enum WorkerCmd {
    /// Open this track now (resetting any pre-roll; reusing the device if the spec
    /// is unchanged).
    Load(TrackRef),
    /// Arm the gapless pre-roll with the next queue entry, or `None` if the queue
    /// has no track after the current one (end after the current track).
    PreloadNext(Option<TrackRef>),
    /// Begin / continue filling the ring.
    Resume,
    /// Stop filling the ring but keep the device open.
    Pause,
    /// Stop playback and drop the current decoder; the device stays open.
    Stop,
    /// Seek the current (virtual) track to this frame, relative to its start.
    Seek(u64),
    /// Replace the equalizer configuration (ADR-018). Applied live.
    SetEq(EqConfig),
    /// Replace the crossfeed configuration (ADR-020). Applied live.
    SetCrossfeed(CrossfeedConfig),
    /// Set the digital ReplayGain gain in dB (ADR-021); `0.0` = none. Applied live.
    SetGain(f64),
    /// Tear down and exit.
    Shutdown,
    /// Test-only two-phase barrier: the worker signals `parked` (so the test KNOWS the
    /// worker has already drained this batch and is held inside `handle`, not about to
    /// pull a later command into the same wake), then blocks on `release`. The test
    /// enqueues a whole batch of commands while the worker is parked, then opens
    /// `release`, so the worker drains that batch in ONE wake — deterministic coalescing
    /// (see `coalesced_reloads_flush_and_reprime_once`). Never sent in production.
    #[cfg(test)]
    Sync(
        std::sync::Arc<std::sync::Barrier>,
        std::sync::Arc<std::sync::Barrier>,
    ),
}

/// A notification from the worker to the control thread.
pub(crate) enum WorkerEvt {
    /// A track opened after an explicit load; the device format was negotiated.
    Opened {
        /// Resolved track info.
        info: TrackInfo,
        /// The native source format.
        source: StreamSpec,
        /// The negotiated device format.
        device: StreamSpec,
        /// `true` when samples reach the device unaltered.
        bit_perfect: bool,
    },
    /// The worker advanced to the pre-loaded next track at the gapless join.
    Advanced {
        /// Resolved info for the new track.
        info: TrackInfo,
        /// The native source format of the new track.
        source: StreamSpec,
        /// The negotiated device format (re-opened only when `spec_changed`).
        device: StreamSpec,
        /// `true` when samples reach the device unaltered.
        bit_perfect: bool,
        /// `true` when the device was drained and re-opened for a new spec.
        spec_changed: bool,
    },
    /// Opening a track failed.
    OpenFailed(LyraError),
    /// Current position, in frames relative to the (virtual) track start.
    Position(u64),
    /// The current track reached its end and the device drained it, with no next
    /// track pre-loaded.
    TrackEnded,
    /// The cumulative **counted** underrun total rose. Carries the engine-session
    /// cumulative counted / raw / suppressed totals (not reset on device re-open).
    /// Emitted only when `counted` rises, so idle pause/stop silence never spams it.
    Underrun {
        counted: u64,
        raw: u64,
        suppressed: u64,
    },
    /// The device was lost mid-stream.
    DeviceLost,
    /// The format/bit-perfect state changed without a new track — the EQ was toggled
    /// or re-tuned live. Control re-emits [`lyra_core::EngineEvent::Format`] so the
    /// badge updates at once.
    FormatChanged {
        /// The native source format (unchanged).
        source: StreamSpec,
        /// The negotiated device format (unchanged).
        device: StreamSpec,
        /// Recomputed bit-perfect flag (EQ on ⇒ `false`).
        bit_perfect: bool,
    },
    /// A concrete output endpoint was (re-)opened; carries the id + friendly name of the
    /// endpoint audio actually plays on (ux-004 A1). Emitted only when a NEW device opened
    /// (not when a same-spec join reuses the open one).
    DeviceOpened {
        /// WASAPI endpoint id actually opened.
        device_id: String,
        /// Friendly name of that endpoint.
        device_name: String,
    },
    /// An EQ change altered DSD routing (DoP ↔ PCM), which is fixed at track open, so
    /// the current track must be reloaded to take effect. Control re-issues the load.
    ReloadRequested,
    /// A VU-meter window's worth of device PCM was produced: per-channel peak and
    /// RMS, linear 0..=1, `[L, R]`. Read-only — computed off a copy of the produced
    /// bytes, never altering output. Emitted only on the real-PCM path (not DoP).
    Meter { peak: [f32; 2], rms: [f32; 2] },
    /// A recoverable error occurred during playback.
    Error(LyraError),
}

/// Pre-roll state for the next queue entry.
enum Preload {
    /// Nothing armed (end after the current track).
    None,
    /// Control named a next track; resolve it on the next tick.
    Pending(TrackRef),
    /// Resolved to a virtual track of the current image: reuse the open decoder at
    /// the join (no new open).
    Reuse { resolved: Resolved },
    /// Resolved to a different image: open its decoder once inside the pre-roll
    /// window.
    FreshPending { track: TrackRef, resolved: Resolved },
    /// Opened and ready to swap in at the join.
    Ready { resolved: Resolved, opened: Opened },
}

/// How a ring fill is driven.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Fill {
    /// Steady-state per-wake top-up: cap work at one cushion of production so a wake
    /// never runs long; the next wake continues topping the ring up.
    Pump,
    /// Synchronous device-open / post-flush prime: keep filling until the ring truly
    /// holds a full cushion **ahead of the device**, so the device's first (or next,
    /// after a flush) drain finds real audio rather than the empty ring the flush
    /// left. A real device drains while the prime runs, so stopping after merely
    /// *producing* a cushion can still leave the ring under-filled (P8); this mode
    /// loops on `buffered_ahead` instead.
    Prime,
}

/// A spec change in flight: the ring is draining before the device re-opens.
struct Respec {
    resolved: Resolved,
    opened: Opened,
    /// Device frames that must play out before the re-open.
    target: u64,
}

/// Spawn-side worker state. Created on the worker thread by [`run`].
struct Worker {
    evt_tx: Sender<WorkerEvt>,
    cmd_rx: Receiver<WorkerCmd>,
    sink_factory: SinkFactory,
    source: SourceBox,
    preroll: Duration,

    sink: Option<Box<dyn AudioSink>>,
    current_device_spec: Option<StreamSpec>,
    dev_pcm: Option<PcmSpec>,

    /// The active EQ configuration (ADR-018).
    eq_config: EqConfig,
    /// The active crossfeed configuration (ADR-020).
    crossfeed_config: CrossfeedConfig,
    /// The active digital ReplayGain gain in dB (ADR-021); `0.0` = none.
    gain_db: f64,
    /// The unified DSP stage for the current segment (gain → EQ → crossfeed →
    /// dither), built from the three configs above, the segment's produced-PCM spec
    /// and the device format. `None` when nothing is active or no segment is loaded;
    /// then the worker uses `pad_frames` and the path stays bit-perfect.
    dsp: Option<DspChain>,

    // Current segment (flat, to keep delivery mutation and scratch buffers from
    // fighting the borrow checker).
    decoder: Option<Box<dyn lyra_core::Decoder>>,
    delivery: Option<Delivery>,
    produced_pcm: Option<PcmSpec>,
    source_spec: Option<StreamSpec>,
    image_key: String,
    virtual_start: u64,
    virtual_end: Option<u64>,
    src_pos: u64,
    length: Option<u64>,

    clock: PositionClock,
    /// Engine-session cumulative underrun totals (counted / raw / suppressed), summed
    /// across device re-opens so a spec change does not reset them (ADR-017). The
    /// `last_*` baselines hold the current sink's last-seen values; each poll adds the
    /// delta, and a fresh sink rebaselines to its (zero) counters.
    session_counted: u64,
    session_raw: u64,
    session_suppressed: u64,
    last_counted: u64,
    last_raw: u64,
    last_suppressed: u64,
    /// Device frames-played value at which the current segment's frame 0 plays.
    seg_base_dev: u64,
    /// Device frames the ring has been filled to since the device opened (the
    /// append point for the next segment). Never reset while the device stays open.
    ring_end_dev: u64,

    preload: Preload,
    respec: Option<Respec>,

    playing: bool,
    eos: bool,
    /// `true` only while **paused** (distinct from stopped/end-of-queue). Drives the
    /// sink's `set_paused` so the device is `Stop`-frozen within a few ms on pause and
    /// `Start`-resumed on play (ux-006 #1c). Stopped is NOT paused — a stopped exclusive
    /// stream keeps clocking silence (ADR-017), so only an explicit Pause freezes it.
    paused: bool,

    /// Source bytes read past a virtual-track end, to hand to the next segment.
    carry: Vec<u8>,
    pending: Vec<u8>,
    pending_off: usize,
    in_buf: Vec<u8>,
    conv_buf: Vec<u8>,
    dev_buf: Vec<u8>,

    last_position_at: Instant,
    device_lost_reported: bool,

    /// VU-meter accumulators over the current ~50 ms window of produced device PCM.
    /// `meter_peak` is the running per-channel peak magnitude, `meter_sumsq` the
    /// running per-channel sum of squares and `meter_frames` the frames accumulated;
    /// a `Meter` event fires and these reset once `meter_frames >= rate/20`. These
    /// never influence output — they are derived read-only from the device bytes.
    meter_peak: [f32; 2],
    meter_sumsq: [f64; 2],
    meter_frames: u64,
}

/// Run the worker loop until [`WorkerCmd::Shutdown`] or a disconnected channel.
pub(crate) fn run(
    evt_tx: Sender<WorkerEvt>,
    cmd_rx: Receiver<WorkerCmd>,
    sink_factory: SinkFactory,
    source: SourceBox,
    preroll: Duration,
    dsp: DspConfig,
) {
    // Raise the decode worker above normal priority (MMCSS "Audio", ADR-017 fix 4) so
    // a CPU-stress load cannot starve the expensive DSD→PCM first fill. Kept below the
    // feeder's "Pro Audio". Held for the whole worker lifetime; a no-op off Windows or
    // if the OS declines. (The offline QA sink opens no device but the modest priority
    // bump is harmless there.)
    let _audio_priority = lyra_output::decode_thread_priority();

    let mut worker = Worker {
        evt_tx,
        cmd_rx,
        sink_factory,
        source,
        preroll,
        sink: None,
        current_device_spec: None,
        dev_pcm: None,
        eq_config: dsp.eq,
        crossfeed_config: dsp.crossfeed,
        gain_db: dsp.gain_db,
        dsp: None,
        decoder: None,
        delivery: None,
        produced_pcm: None,
        source_spec: None,
        image_key: String::new(),
        virtual_start: 0,
        virtual_end: None,
        src_pos: 0,
        length: None,
        clock: PositionClock::new(1, 1),
        session_counted: 0,
        session_raw: 0,
        session_suppressed: 0,
        last_counted: 0,
        last_raw: 0,
        last_suppressed: 0,
        seg_base_dev: 0,
        ring_end_dev: 0,
        preload: Preload::None,
        respec: None,
        playing: false,
        eos: false,
        paused: false,
        carry: Vec::new(),
        pending: Vec::new(),
        pending_off: 0,
        in_buf: Vec::new(),
        conv_buf: Vec::new(),
        dev_buf: Vec::new(),
        last_position_at: Instant::now(),
        device_lost_reported: false,
        meter_peak: [0.0; 2],
        meter_sumsq: [0.0; 2],
        meter_frames: 0,
    };
    worker.main_loop();
    // Teardown: dropping the sink stops the render/tap threads and releases the
    // device; dropping the decoder closes the file.
    worker.sink = None;
    worker.decoder = None;
    worker.delivery = None;
    worker.dsp = None;
}

impl Worker {
    fn main_loop(&mut self) {
        loop {
            match self.cmd_rx.recv_timeout(TICK) {
                Ok(first) => {
                    // Drain the whole batch that arrived within this wake, then
                    // coalesce it, so a storm of back-to-back reloads/seeks (the P8
                    // soak fires a PlayAt then a second PlayAt within one device
                    // period) collapses to the user's last action and flushes +
                    // re-primes the ring **once**, not once per command. Collecting
                    // the batch before handling any command is what lets the
                    // coalescer see — and drop — the superseded reloads.
                    let mut batch = vec![first];
                    while let Ok(next) = self.cmd_rx.try_recv() {
                        batch.push(next);
                    }
                    if !self.run_batch(coalesce(batch)) {
                        break; // a Shutdown in the batch: stop (teardown runs in `run`)
                    }
                }
                Err(crossbeam_channel::RecvTimeoutError::Timeout) => {}
                Err(crossbeam_channel::RecvTimeoutError::Disconnected) => break,
            }
            self.maybe_open_preload();
            self.pump();
            self.finish_respec();
            self.poll_stats();
            self.emit_position(false);
            self.check_track_end();
            self.update_active();
        }
    }

    /// Handle each command of an already-coalesced batch in order; stop at the first
    /// [`WorkerCmd::Shutdown`] (returning `false`), leaving any trailing commands
    /// unprocessed exactly as an immediate shutdown would.
    fn run_batch(&mut self, batch: Vec<WorkerCmd>) -> bool {
        for cmd in batch {
            if !self.handle(cmd) {
                return false;
            }
        }
        true
    }

    /// Handle one command; returns `false` to stop the loop.
    fn handle(&mut self, cmd: WorkerCmd) -> bool {
        use lyra_output::diag;
        match cmd {
            WorkerCmd::Load(track) => {
                diag::set_intent(diag::INTENT_OPENING);
                self.load(&track);
                if self.playing {
                    diag::set_intent(diag::INTENT_PLAYING);
                }
            }
            WorkerCmd::PreloadNext(next) => self.arm_preload(next),
            WorkerCmd::Resume => {
                self.playing = true;
                self.paused = false;
                // Un-freeze the device NOW (fade in + Start) so sound returns in a few
                // ms, not after a status poll (ux-006 #1c).
                if let Some(sink) = self.sink.as_ref() {
                    sink.set_paused(false);
                }
                diag::set_intent(diag::INTENT_PLAYING);
            }
            WorkerCmd::Pause => {
                self.playing = false;
                self.paused = true;
                // Freeze the device NOW (fade out + Stop) so it goes silent in a few ms
                // instead of draining the ~2 s ring (ux-006 #1c). Keeps the exact position.
                if let Some(sink) = self.sink.as_ref() {
                    sink.set_paused(true);
                }
                diag::set_intent(diag::INTENT_PAUSED);
            }
            WorkerCmd::Stop => {
                self.stop();
                diag::set_intent(diag::INTENT_STOPPED);
            }
            WorkerCmd::Seek(frame) => {
                diag::set_intent(diag::INTENT_TRANSITION);
                self.seek(frame);
                if self.playing {
                    diag::set_intent(diag::INTENT_PLAYING);
                }
            }
            WorkerCmd::SetEq(cfg) => self.set_eq(cfg),
            WorkerCmd::SetCrossfeed(cfg) => self.set_crossfeed(cfg),
            WorkerCmd::SetGain(db) => self.set_gain(db),
            WorkerCmd::Shutdown => return false,
            // Test-only rendezvous: signal `parked` (this batch is fully drained and we
            // are held here), then block on `release` until the test has enqueued its
            // batch, so that batch is drained in a single later wake.
            #[cfg(test)]
            WorkerCmd::Sync(parked, release) => {
                parked.wait();
                release.wait();
            }
        }
        true
    }

    // --- Loading -----------------------------------------------------------

    fn load(&mut self, track: &TrackRef) {
        lyra_output::diag::mark(lyra_output::diag::LOAD_START, 0, 0);
        // A load is always followed by Resume, so clear the paused flag: a sink reused
        // from a paused track must not come up frozen (ux-006 #1c).
        self.paused = false;
        // An explicit load abandons any pre-roll or spec change in flight.
        self.preload = Preload::None;
        self.respec = None;
        self.carry.clear();
        // Drop the previous track's un-pushed device bytes too (the ring is dropped
        // by `flush_sink` below). Without this, a reload while the ring was applying
        // back-pressure could leak a superseded track's tail into the new segment —
        // the exact B1 resurrection a coalesced double-reload must never cause.
        self.pending.clear();
        self.pending_off = 0;

        let resolved = match self.source.resolve(track) {
            Ok(r) => r,
            Err(e) => {
                self.evt(WorkerEvt::OpenFailed(e));
                return;
            }
        };
        let opened = match self.source.open(track, &resolved) {
            Ok(o) => o,
            Err(e) => {
                self.evt(WorkerEvt::OpenFailed(e));
                return;
            }
        };

        // Reuse the open device when the spec is unchanged; otherwise re-open.
        let reuse = self.sink.is_some() && self.current_device_spec == Some(resolved.device_spec);
        if !reuse {
            self.sink = None; // release the old device before opening the next
            applog::applog!(
                info,
                CRT_ENG_SRC,
                1,
                "opening sink",
                P2("spec", format!("{:?}", resolved.device_spec))
            );
            match (self.sink_factory)(&resolved.device_spec) {
                Ok(s) => {
                    applog::applog!(info, CRT_ENG_SRC, 2, "sink opened");
                    self.sink = Some(s);
                    self.current_device_spec = Some(resolved.device_spec);
                }
                Err(e) => {
                    applog::applog!(
                        error,
                        CRT_ENG_SRC,
                        3,
                        "sink open failed",
                        P2("error", e.to_string())
                    );
                    self.evt(WorkerEvt::OpenFailed(e));
                    self.current_device_spec = None;
                    return;
                }
            }
        } else {
            // An explicit (re)load onto the still-open device — Next/Prev/PlayAt, or
            // a restart — must drop the previous track's audio still queued toward the
            // device so the new track starts at once, not after the stale tail (B1).
            // The `prime_ring` below then refills the emptied ring from the new track,
            // so the device never drains into the post-flush gap (P8).
            self.flush_sink();
        }

        let sink = self.sink.as_ref().expect("sink present after open");
        let negotiated = sink.negotiated();
        let dev_pcm = match negotiated {
            StreamSpec::Pcm(p) => p,
            StreamSpec::Dsd(_) => {
                self.evt(WorkerEvt::OpenFailed(LyraError::Device(
                    "device negotiated a DSD stream, unsupported on the PCM path".into(),
                )));
                return;
            }
        };
        let bit_perfect = sink.is_bit_perfect() && !resolved.processed && !self.dsp_active();
        // A fresh device restarts the append point; a reused device appends after
        // whatever is still queued.
        if !reuse {
            self.ring_end_dev = sink.frames_played();
            // Report the endpoint actually opened so the UI/tests know where audio plays
            // (ux-004 A1). Only on a genuine open — a reused device hasn't changed.
            let device_id = sink.open_device_id().to_string();
            let device_name = sink.open_device_name().to_string();
            if !device_id.is_empty() {
                self.evt(WorkerEvt::DeviceOpened {
                    device_id,
                    device_name,
                });
            }
        }

        self.dev_pcm = Some(dev_pcm);
        self.install_segment(opened, &resolved);

        let source = resolved.source_spec;
        let info = resolved.info;
        self.evt(WorkerEvt::Opened {
            info,
            source,
            device: negotiated,
            bit_perfect,
        });
        self.emit_position(true);
        // Fill the ring to the cushion now, synchronously, before the device drains
        // its startup silence out from under the (expensive) first DSD→PCM fill.
        self.prime_ring();
        // Release the feeder's pre-`Start` wait: the ring now holds the cushion (or the
        // whole short track). On a reused device this is a no-op — already started.
        if let Some(sink) = self.sink.as_ref() {
            sink.mark_primed();
        }
        lyra_output::diag::mark(lyra_output::diag::LOAD_END, 0, 0);
    }

    /// Install `opened`/`resolved` as the current segment, rebasing the clock to
    /// the current append point.
    fn install_segment(&mut self, opened: Opened, resolved: &Resolved) {
        self.decoder = Some(opened.decoder);
        self.delivery = Some(opened.delivery);
        self.produced_pcm = opened.produced_pcm;
        self.source_spec = Some(resolved.source_spec);
        self.image_key = resolved.image_key.clone();
        self.virtual_start = resolved.virtual_start;
        self.virtual_end = resolved.virtual_end;
        self.src_pos = resolved.virtual_start;
        self.length = resolved.length();
        self.carry.clear();

        let dev_pcm = self.dev_pcm.expect("dev_pcm set");
        let (src_hz, dev_hz) = segment_rates(resolved.source_spec, dev_pcm);
        self.seg_base_dev = self.ring_end_dev;
        self.clock = PositionClock::new(src_hz, dev_hz);
        self.clock.rebase(0, self.ring_end_dev);
        self.eos = false;
        // Re-baseline the per-sink underrun counters to whatever this sink currently
        // reads (0 for a fresh device, the running value for a reused one), so
        // `poll_stats` adds only new deltas into the session totals (ADR-017).
        if let Some(s) = self.sink.as_ref() {
            self.last_counted = s.underruns();
            self.last_raw = s.underruns_raw();
            self.last_suppressed = s.underruns_suppressed();
        }
        self.device_lost_reported = false;
        self.last_position_at = Instant::now();
        self.rebuild_dsp();
    }

    /// The combined DSP configuration (EQ + crossfeed + digital gain).
    fn dsp_config(&self) -> DspConfig {
        DspConfig {
            eq: self.eq_config.clone(),
            crossfeed: self.crossfeed_config,
            gain_db: self.gain_db,
        }
    }

    /// `true` when any DSP stage (EQ, crossfeed or a digital gain) will process the
    /// samples, so the path is no longer bit-perfect.
    fn dsp_active(&self) -> bool {
        self.dsp_config().is_active()
    }

    /// (Re)build the unified DSP stage for the current segment from the active
    /// configs, the segment's produced-PCM spec and the device format. Clears to
    /// `None` when nothing is active or no PCM-producing segment is loaded. Runs on
    /// the worker thread (off the RT feeder), so coefficient design never touches the
    /// render path.
    fn rebuild_dsp(&mut self) {
        let cfg = self.dsp_config();
        self.dsp = match (cfg.is_active(), self.produced_pcm, self.dev_pcm) {
            (true, Some(src), Some(dev)) => {
                Some(DspChain::new(&cfg, src, dev.format, dev.bits_valid))
            }
            _ => None,
        };
    }

    /// `true` when the current delivery alters samples before the device (DSD→PCM).
    fn segment_processed(&self) -> bool {
        matches!(self.delivery, Some(Delivery::DsdToPcm(_)))
    }

    /// Apply a live EQ change (ADR-018).
    fn set_eq(&mut self, cfg: EqConfig) {
        let was_active = self.dsp_active();
        self.eq_config = cfg;
        self.apply_dsp_change(was_active);
    }

    /// Apply a live crossfeed change (ADR-020).
    fn set_crossfeed(&mut self, cfg: CrossfeedConfig) {
        let was_active = self.dsp_active();
        self.crossfeed_config = cfg;
        self.apply_dsp_change(was_active);
    }

    /// Apply a live digital ReplayGain gain change (ADR-021).
    fn set_gain(&mut self, db: f64) {
        let was_active = self.dsp_active();
        self.gain_db = db;
        self.apply_dsp_change(was_active);
    }

    /// Shared live-DSP-change path. Updates the source's DSD routing flag, then
    /// either rebuilds the stage in place (PCM, or DSD already on the PCM path — no
    /// gap) or asks control to reload the current track when a DSP enable/disable flip
    /// changes a DSD track's DoP↔PCM routing (fixed at open).
    fn apply_dsp_change(&mut self, was_active: bool) {
        let now_active = self.dsp_active();
        self.source.set_dsp_active(now_active);

        // No segment loaded: just store; the next load builds the stage.
        if self.source_spec.is_none() || self.sink.is_none() {
            self.dsp = None;
            return;
        }
        let is_pcm = matches!(self.source_spec, Some(StreamSpec::Pcm(_)));
        if !is_pcm && was_active != now_active {
            // Toggling DSP on a DSD track changes its DoP↔PCM routing, decided at open.
            self.evt(WorkerEvt::ReloadRequested);
            return;
        }
        // PCM (live, gapless), or DSD already on the processed PCM path (re-tune).
        self.rebuild_dsp();
        self.emit_format_changed();
    }

    /// Re-emit the format with the current bit-perfect state after a live DSP change.
    fn emit_format_changed(&mut self) {
        let (Some(source), Some(sink)) = (self.source_spec, self.sink.as_ref()) else {
            return;
        };
        let device = sink.negotiated();
        let bit_perfect = sink.is_bit_perfect() && !self.segment_processed() && !self.dsp_active();
        self.evt(WorkerEvt::FormatChanged {
            source,
            device,
            bit_perfect,
        });
    }

    fn arm_preload(&mut self, next: Option<TrackRef>) {
        self.preload = match next {
            Some(track) => Preload::Pending(track),
            None => Preload::None,
        };
    }

    fn stop(&mut self) {
        self.playing = false;
        // Stopped is not paused: un-freeze the device so it keeps clocking silence
        // (ADR-017) and `flush_sink` below is serviced by the running render loop.
        self.paused = false;
        if let Some(sink) = self.sink.as_ref() {
            sink.set_paused(false);
        }
        self.eos = false;
        self.decoder = None;
        self.delivery = None;
        self.produced_pcm = None;
        self.source_spec = None;
        self.preload = Preload::None;
        self.respec = None;
        self.carry.clear();
        self.pending.clear();
        self.pending_off = 0;
        // Drop audio still queued toward the device so a resume or a new queue
        // starts clean rather than replaying the stale tail (B1). A SetQueue
        // while playing routes through Stop, so this covers it too. The device
        // stays open; only its buffered bytes are discarded.
        self.flush_sink();
        // Drop any partial meter window so a later stream starts the needles fresh.
        self.meter_peak = [0.0; 2];
        self.meter_sumsq = [0.0; 2];
        self.meter_frames = 0;
    }

    /// Discard audio still buffered toward the device — both the ring (via
    /// [`AudioSink::flush`]) and the worker's own un-pushed `pending` (cleared by
    /// the caller) — so the next bytes pushed are the next thing the device plays.
    ///
    /// Called on seek/stop/set-queue, never on pause (pause keeps the buffer so
    /// resume is seamless). Runs on the worker thread (may block up to the
    /// backend's flush timeout), never on a real-time thread.
    ///
    /// The discarded ring frames never advance `frames_played`, so the append
    /// point collapses onto the device's current played position: re-anchor
    /// `ring_end_dev` there so any clock rebase that follows maps the landed
    /// source frame to the very next frame the device will play.
    fn flush_sink(&mut self) {
        let Some(sink) = self.sink.as_mut() else {
            return;
        };
        sink.flush();
        self.ring_end_dev = sink.frames_played();
    }

    fn seek(&mut self, frame: u64) {
        if self.decoder.is_none() {
            return;
        }
        // Clamp to the virtual-track window and map to an absolute source frame.
        let frame = match self.length {
            Some(len) if len > 0 => frame.min(len - 1),
            Some(_) => 0,
            None => frame,
        };
        let target_abs = self.virtual_start.saturating_add(frame);
        let landed_abs = match self.decoder.as_mut().unwrap().seek(target_abs) {
            Ok(f) => f,
            Err(e) => {
                self.evt(WorkerEvt::Error(e));
                return;
            }
        };
        if let Some(d) = self.delivery.as_mut() {
            d.reset();
        }
        if let Some(dsp) = self.dsp.as_mut() {
            dsp.reset(); // clear filter history + reseed dither at the discontinuity
        }
        self.carry.clear();
        self.pending.clear();
        self.pending_off = 0;
        self.eos = false;
        let landed_rel = landed_abs.saturating_sub(self.virtual_start);
        self.src_pos = landed_abs;
        // Drop the pre-seek tail still queued toward the device (ring + pending)
        // so the landed audio plays immediately instead of after the stale tail
        // (B1). `flush_sink` re-anchors `ring_end_dev` to the device's current
        // played position, so the rebase below stays correct.
        self.flush_sink();
        self.seg_base_dev = self.ring_end_dev;
        self.clock.rebase(landed_rel, self.ring_end_dev);
        self.evt(WorkerEvt::Position(landed_rel));
        self.last_position_at = Instant::now();
        // Re-fill the ring the flush just emptied, synchronously, before returning to
        // the main loop — otherwise the running device drains into the empty ring in
        // the window before the next pump tick, which under CPU contention is one (or
        // several) underruns per seek (P8). Only while playing: a paused seek leaves
        // the ring empty by design (the next Resume pumps it), and the small added
        // seek latency is bounded by the cushion depth (correctness over snappy).
        if self.playing {
            self.prime_ring();
        }
    }

    // --- Pre-roll ----------------------------------------------------------

    /// Resolve a pending pre-load, and open a fresh one once inside the pre-roll
    /// window (or when `force`d at the join).
    fn ensure_preload(&mut self, force: bool) {
        if let Preload::Pending(track) = &self.preload {
            let track = track.clone();
            match self.source.resolve(&track) {
                Ok(resolved) => {
                    self.preload = if self.can_reuse(&resolved) {
                        Preload::Reuse { resolved }
                    } else {
                        Preload::FreshPending { track, resolved }
                    };
                }
                Err(e) => {
                    self.evt(WorkerEvt::Error(e));
                    self.preload = Preload::None;
                    return;
                }
            }
        }

        if matches!(self.preload, Preload::FreshPending { .. }) && (force || self.within_preroll())
        {
            let (track, resolved) = match std::mem::replace(&mut self.preload, Preload::None) {
                Preload::FreshPending { track, resolved } => (track, resolved),
                _ => unreachable!(),
            };
            match self.source.open(&track, &resolved) {
                Ok(opened) => self.preload = Preload::Ready { resolved, opened },
                Err(e) => {
                    self.evt(WorkerEvt::Error(e));
                    self.preload = Preload::None;
                }
            }
        }
    }

    /// Open the fresh pre-load lazily once the current track is near its end.
    fn maybe_open_preload(&mut self) {
        if self.decoder.is_some() && !self.eos {
            self.ensure_preload(false);
        }
    }

    /// Can the next track continue on the current decoder (same cue image)?
    fn can_reuse(&self, resolved: &Resolved) -> bool {
        self.decoder.is_some()
            && self.image_key == resolved.image_key
            && matches!(resolved.source_spec, StreamSpec::Pcm(_))
            && matches!(self.source_spec, Some(StreamSpec::Pcm(_)))
    }

    /// Are we within the pre-roll window of the current track's end?
    fn within_preroll(&self) -> bool {
        let Some(spec) = self.source_spec else {
            return true;
        };
        let src_hz = source_hz(spec);
        let preroll_frames = (self.preroll.as_secs_f64() * src_hz as f64) as u64;
        match self.length {
            Some(len) => {
                let played = self.src_pos.saturating_sub(self.virtual_start);
                len.saturating_sub(played) <= preroll_frames
            }
            None => true,
        }
    }

    // --- Pumping -----------------------------------------------------------

    /// Per-wake pump: while playing, top the ring up to the cushion. Gated on
    /// `playing` so a paused track stops refilling (the already-buffered audio keeps
    /// draining — pause never flushes, so resume is seamless).
    fn pump(&mut self) {
        if !self.playing {
            return;
        }
        self.fill(Fill::Pump);
    }

    /// Synchronously pre-fill the ring up to the [`FILL_TARGET`] cushion at a device
    /// open, **before** returning to the main loop.
    ///
    /// The feeder thread inside `lyra_output` prefills only one device buffer of
    /// silence and then starts draining the ring the instant the device opens — which
    /// happens inside `sink_factory`, before the worker can push a single frame. On
    /// the DSD→PCM path the first fill is the one expensive pass (a whole-chunk FIR
    /// decimation must run before any output frames exist), so deferring it to the
    /// next main-loop `pump` tick let the device's one-buffer silence cushion run out
    /// under CPU contention — exactly one startup underrun (P8). Priming here closes
    /// that race: the first (incrementally pushed) frames land in the ring with no
    /// tick-cadence gap and without waiting for the separate [`WorkerCmd::Resume`], so
    /// the device's first post-start wake already finds real audio.
    ///
    /// Priming is unconditional (it does not check `playing`) because every
    /// control-initiated load is immediately followed by `Resume`, and the device is
    /// already draining regardless; a later `Pause` simply stops refilling and lets
    /// the primed audio drain out, exactly as pausing mid-playback does (pause never
    /// flushes). Device-open points call this — `load` (including the same-spec reuse
    /// re-load that first flushes the old track's tail) and the spec-change re-open in
    /// `finish_respec`; same-spec gapless joins keep one continuously-fed ring and need
    /// no prime. A seek re-primes too (while playing), after its flush, so the device
    /// does not drain into the empty ring the flush left (P8).
    fn prime_ring(&mut self) {
        let target = self.fill_target_frames();
        lyra_output::diag::mark(
            lyra_output::diag::PRIME_START,
            target,
            self.buffered_ahead(),
        );
        self.fill(Fill::Prime);
        lyra_output::diag::mark(lyra_output::diag::PRIME_END, self.buffered_ahead(), 0);
    }

    /// Top the ring up to the [`FILL_TARGET`] cushion ahead of the device, crossing
    /// gapless joins in the same pass so no silence is inserted.
    ///
    /// The amount produced is governed by how far the ring has fallen below the
    /// cushion, not by a fixed chunk count, so the feed rate stays matched to the
    /// device however many output frames one decode read yields (the DSD→PCM path
    /// yields 16× fewer frames per read after decimation).
    ///
    /// Work stays bounded by [`MAX_PRODUCE_ITERS_PER_TICK`] and by `mode`:
    /// * [`Fill::Pump`] stops once the ring holds a cushion ahead of the device **or**
    ///   once this wake has produced a cushion's worth of frames — so a steady-state
    ///   wake never runs long, and an instantly-draining offline sink (which never
    ///   accumulates `buffered_ahead`) cannot run away.
    /// * [`Fill::Prime`] stops only once the ring *actually* holds a cushion ahead of
    ///   the device — a real device drains while the prime runs, so a produced-count
    ///   cap would under-fill it (P8). The offline sink never accumulates
    ///   `buffered_ahead`; there the same produced-count cap still applies (stop once a
    ///   cushion has been produced with nothing queued), so prime never hangs on it.
    fn fill(&mut self, mode: Fill) {
        if self.sink.is_none() || self.respec.is_some() {
            return;
        }
        // Never spin feeding a lost device: nothing drains it and the backend push is
        // a no-op; `poll_stats` surfaces the loss instead.
        if self.sink.as_deref().is_some_and(|s| s.device_lost()) {
            return;
        }
        if !self.flush_pending() {
            return;
        }
        let target = self.fill_target_frames();
        let mut produced: u64 = 0;
        for _ in 0..MAX_PRODUCE_ITERS_PER_TICK {
            if self.decoder.is_none() {
                return;
            }
            if self.eos {
                if !self.advance_at_eos() {
                    return; // end of queue (drain to TrackEnded) or spec change
                }
                continue; // new segment installed: produce it
            }
            // The ring holds a full cushion ahead of the device: done (both modes).
            if self.buffered_ahead() >= target {
                return;
            }
            match mode {
                // Steady-state wake: cap at one cushion of production so the wake
                // returns promptly; the next wake tops the ring back up. On an
                // instant-drain offline sink `buffered_ahead` never reaches the
                // cushion, so this cap is what ends the pass.
                Fill::Pump => {
                    if produced >= target {
                        return;
                    }
                }
                // Prime: keep filling until the ring truly holds a cushion ahead of the
                // draining device. Only an instant-drain sink (offline), where
                // `buffered_ahead` stays at 0, falls back to the produced-count cap so
                // the prime cannot loop forever — its missing cushion is produced by the
                // next pump pass, and the offline capture is continuous regardless.
                Fill::Prime => {
                    if produced >= target && self.buffered_ahead() == 0 {
                        return;
                    }
                }
            }
            // Source bytes: the carry from a crossed virtual-track boundary first,
            // then the decoder.
            if !self.carry.is_empty() {
                let carry = std::mem::take(&mut self.carry);
                self.in_buf.clear();
                self.in_buf.extend_from_slice(&carry);
            } else {
                self.in_buf.clear();
                let frames = match self.decoder.as_mut().unwrap().read(&mut self.in_buf) {
                    Ok(n) => n,
                    Err(e) => {
                        self.evt(WorkerEvt::Error(e));
                        self.eos = true;
                        continue;
                    }
                };
                if frames == 0 {
                    self.eos = true;
                    continue;
                }
            }
            let before = self.ring_end_dev;
            self.produce_into_pending();
            produced += self.ring_end_dev.saturating_sub(before);
            if !self.flush_pending() {
                break; // ring filled; carry the remainder next tick
            }
        }
    }

    /// The [`FILL_TARGET`] cushion expressed in device frames for the current output
    /// format (at least one frame, so the pump always makes progress while playing).
    fn fill_target_frames(&self) -> u64 {
        let rate = self.dev_pcm.map_or(0, |p| u64::from(p.rate));
        ((rate * FILL_TARGET.as_millis() as u64) / 1000).max(1)
    }

    /// Device frames currently queued ahead of the device: everything produced into
    /// the ring (and the worker's own un-pushed `pending`) that the device has not
    /// yet consumed. Derived from `frames_played`, so it reflects real draining.
    fn buffered_ahead(&self) -> u64 {
        let played = self.sink.as_ref().map_or(0, |s| s.frames_played());
        self.ring_end_dev.saturating_sub(played)
    }

    /// Convert `in_buf` (source bytes) to device bytes in `pending`, truncating at a
    /// virtual-track end and stashing the overflow in `carry`.
    fn produce_into_pending(&mut self) {
        let dev_format = self.dev_pcm.expect("dev_pcm set while playing").format;
        // Meter only real PCM. On the DoP path `dev_buf` holds DSD-over-PCM marker
        // words, not audio samples, so decoding them as PCM would be garbage — leave
        // the needles resting for DoP (ADR: engine never interprets DoP bytes).
        let meter_this = !matches!(self.delivery, Some(Delivery::Dop { .. }));
        let mut overflow: Option<Vec<u8>> = None;
        match self.delivery.as_mut().expect("delivery set while playing") {
            Delivery::Pcm => {
                let src = self.produced_pcm.expect("produced spec for PCM");
                let bpf = src.bytes_per_frame().max(1);
                let frames_in = self.in_buf.len() / bpf;
                let allowed = match self.virtual_end {
                    Some(end) => end.saturating_sub(self.src_pos) as usize,
                    None => frames_in,
                };
                let use_frames = frames_in.min(allowed);
                let use_bytes = use_frames * bpf;
                // DSP on: 64-bit float gain/EQ/crossfeed + dither replaces the lossless
                // pad (processed path). DSP off: identical `pad_frames` as before, so
                // the bit-perfect output stays byte-for-byte unchanged.
                if let Some(dsp) = self.dsp.as_mut() {
                    dsp.process(&self.in_buf[..use_bytes], &mut self.dev_buf);
                } else {
                    pad_frames(
                        src,
                        dev_format,
                        &self.in_buf[..use_bytes],
                        &mut self.dev_buf,
                    );
                }
                self.src_pos += use_frames as u64;
                if use_frames < frames_in {
                    overflow = Some(self.in_buf[use_bytes..].to_vec());
                }
                if let Some(end) = self.virtual_end {
                    if self.src_pos >= end {
                        self.eos = true;
                    }
                }
            }
            Delivery::DsdToPcm(conv) => {
                self.conv_buf.clear();
                conv.process(&self.in_buf, &mut self.conv_buf);
                let src = conv.out_spec();
                // DSD→PCM is already a processed path; with DSP on, the decimated PCM
                // additionally runs through the gain/EQ/crossfeed chain.
                if let Some(dsp) = self.dsp.as_mut() {
                    dsp.process(&self.conv_buf, &mut self.dev_buf);
                } else {
                    pad_frames(src, dev_format, &self.conv_buf, &mut self.dev_buf);
                }
            }
            Delivery::Dop { packer, word_spec } => {
                self.conv_buf.clear();
                packer.pack(&self.in_buf, &mut self.conv_buf);
                pad_frames(*word_spec, dev_format, &self.conv_buf, &mut self.dev_buf);
            }
        }
        let bpf = self.dev_pcm.unwrap().bytes_per_frame().max(1);
        self.ring_end_dev += (self.dev_buf.len() / bpf) as u64;
        // Read-only VU metering off the just-produced device bytes (never on DoP).
        if meter_this {
            self.accumulate_meter();
        }
        self.pending.extend_from_slice(&self.dev_buf);
        if let Some(c) = overflow {
            self.carry = c;
        }
    }

    /// Accumulate the per-channel peak and sum-of-squares of the device PCM just
    /// written into `dev_buf`, and emit a [`WorkerEvt::Meter`] once a ~50 ms window
    /// (`rate/20` frames) has accumulated, then reset the accumulators.
    ///
    /// Strictly read-only on the audio path: it borrows `&self.dev_buf`, never
    /// mutating any output state. Called only on the real-PCM delivery paths.
    fn accumulate_meter(&mut self) {
        let spec = self.dev_pcm.expect("dev_pcm set while metering");
        let frames = meter_accumulate(
            &self.dev_buf,
            spec,
            &mut self.meter_peak,
            &mut self.meter_sumsq,
        );
        self.meter_frames += frames;
        // Emit roughly every 1/20 s of produced audio (~20 Hz needle updates).
        let window = (u64::from(spec.rate) / 20).max(1);
        if self.meter_frames >= window {
            let n = self.meter_frames.max(1) as f64;
            let rms = [
                (self.meter_sumsq[0] / n).sqrt() as f32,
                (self.meter_sumsq[1] / n).sqrt() as f32,
            ];
            self.evt(WorkerEvt::Meter {
                peak: self.meter_peak,
                rms,
            });
            self.meter_peak = [0.0; 2];
            self.meter_sumsq = [0.0; 2];
            self.meter_frames = 0;
        }
    }

    /// At a track end, advance to the pre-loaded next track. Returns `false` when
    /// there is no gapless continuation (end of queue, or a spec-change drain).
    fn advance_at_eos(&mut self) -> bool {
        self.ensure_preload(true);
        match std::mem::replace(&mut self.preload, Preload::None) {
            Preload::None | Preload::Pending(_) | Preload::FreshPending { .. } => false,
            Preload::Reuse { resolved } => {
                self.swap_reuse(resolved);
                true
            }
            Preload::Ready { resolved, opened } => {
                if self.current_device_spec == Some(resolved.device_spec) {
                    self.swap_fresh(resolved, opened);
                    true
                } else {
                    self.begin_respec(resolved, opened);
                    false
                }
            }
        }
    }

    /// Gapless swap to a virtual track of the same image: keep the one decoder,
    /// seeking only if the next window is not contiguous.
    fn swap_reuse(&mut self, resolved: Resolved) {
        let need_seek = self.src_pos != resolved.virtual_start;
        if need_seek {
            if let Some(d) = self.decoder.as_mut() {
                if let Err(e) = d.seek(resolved.virtual_start) {
                    self.evt(WorkerEvt::Error(e));
                }
            }
            if let Some(d) = self.delivery.as_mut() {
                d.reset();
            }
            self.carry.clear();
        }
        // The decoder/delivery/produced_pcm are unchanged (same image, same spec).
        self.image_key = resolved.image_key.clone();
        self.virtual_start = resolved.virtual_start;
        self.virtual_end = resolved.virtual_end;
        self.src_pos = resolved.virtual_start;
        self.length = resolved.length();
        self.rebase_segment(resolved.source_spec);
        self.emit_advanced(&resolved, false);
    }

    /// Gapless swap to a different image on the same device spec: install the
    /// pre-opened decoder and keep appending to the same ring.
    fn swap_fresh(&mut self, resolved: Resolved, opened: Opened) {
        self.carry.clear();
        self.decoder = Some(opened.decoder);
        self.delivery = Some(opened.delivery);
        self.produced_pcm = opened.produced_pcm;
        self.image_key = resolved.image_key.clone();
        self.virtual_start = resolved.virtual_start;
        self.virtual_end = resolved.virtual_end;
        self.src_pos = resolved.virtual_start;
        self.length = resolved.length();
        self.rebase_segment(resolved.source_spec);
        self.emit_advanced(&resolved, false);
    }

    /// Begin a spec-change join: stop producing and wait for the ring to drain
    /// before the device re-opens.
    fn begin_respec(&mut self, resolved: Resolved, opened: Opened) {
        self.carry.clear();
        self.eos = true;
        self.respec = Some(Respec {
            resolved,
            opened,
            target: self.ring_end_dev,
        });
    }

    /// Re-anchor the clock for a new same-device segment at the append point.
    fn rebase_segment(&mut self, source_spec: StreamSpec) {
        self.source_spec = Some(source_spec);
        let dev_pcm = self.dev_pcm.expect("dev_pcm set");
        let (src_hz, dev_hz) = segment_rates(source_spec, dev_pcm);
        self.seg_base_dev = self.ring_end_dev;
        self.clock = PositionClock::new(src_hz, dev_hz);
        self.clock.rebase(0, self.ring_end_dev);
        self.eos = false;
        self.last_position_at = Instant::now();
        self.rebuild_dsp();
    }

    fn emit_advanced(&mut self, resolved: &Resolved, spec_changed: bool) {
        let sink = self.sink.as_ref().expect("sink present at advance");
        let bit_perfect = sink.is_bit_perfect() && !resolved.processed && !self.dsp_active();
        let device = sink.negotiated();
        self.evt(WorkerEvt::Advanced {
            info: resolved.info.clone(),
            source: resolved.source_spec,
            device,
            bit_perfect,
            spec_changed,
        });
    }

    /// Once the ring has drained to the spec-change boundary, re-open the device
    /// and install the pending segment.
    fn finish_respec(&mut self) {
        let Some(respec) = self.respec.as_ref() else {
            return;
        };
        if !self.pending.is_empty() {
            return;
        }
        let played = self.sink.as_ref().map_or(0, |s| s.frames_played());
        if played < respec.target {
            return;
        }
        let respec = self.respec.take().unwrap();

        self.sink = None; // drain complete: release the old device
        applog::applog!(
            info,
            CRT_ENG_SRC,
            4,
            "re-opening sink for a new spec",
            P2("spec", format!("{:?}", respec.resolved.device_spec))
        );
        match (self.sink_factory)(&respec.resolved.device_spec) {
            Ok(s) => {
                applog::applog!(info, CRT_ENG_SRC, 5, "sink re-opened");
                self.sink = Some(s);
                self.current_device_spec = Some(respec.resolved.device_spec);
            }
            Err(e) => {
                applog::applog!(
                    error,
                    CRT_ENG_SRC,
                    6,
                    "sink re-open failed",
                    P2("error", e.to_string())
                );
                self.evt(WorkerEvt::OpenFailed(e));
                self.current_device_spec = None;
                self.decoder = None;
                self.delivery = None;
                return;
            }
        }
        let sink = self.sink.as_ref().unwrap();
        let negotiated = sink.negotiated();
        let dev_pcm = match negotiated {
            StreamSpec::Pcm(p) => p,
            StreamSpec::Dsd(_) => {
                self.evt(WorkerEvt::OpenFailed(LyraError::Device(
                    "device negotiated a DSD stream, unsupported on the PCM path".into(),
                )));
                return;
            }
        };
        self.dev_pcm = Some(dev_pcm);
        self.ring_end_dev = sink.frames_played();
        self.install_segment(respec.opened, &respec.resolved);
        self.emit_advanced(&respec.resolved, true);
        self.emit_position(true);
        // Re-opening for a new spec is the same startup race as a fresh load: prime
        // the ring to the cushion before the re-opened device drains its silence, then
        // release the fresh feeder's pre-`Start` wait.
        self.prime_ring();
        if let Some(sink) = self.sink.as_ref() {
            sink.mark_primed();
        }
    }

    /// Push as much of `pending` as the ring accepts. Returns `true` when `pending`
    /// is fully drained (so it is safe to produce more).
    fn flush_pending(&mut self) -> bool {
        if self.pending_off >= self.pending.len() {
            self.pending.clear();
            self.pending_off = 0;
            return true;
        }
        let sink = self.sink.as_mut().expect("sink present in flush");
        let accepted = sink.push(&self.pending[self.pending_off..]);
        self.pending_off += accepted;
        if self.pending_off >= self.pending.len() {
            self.pending.clear();
            self.pending_off = 0;
            true
        } else {
            false
        }
    }

    fn poll_stats(&mut self) {
        let Some(sink) = self.sink.as_ref() else {
            return;
        };
        // Accumulate the current sink's deltas into the engine-session totals, so a
        // spec-change re-open (fresh sink, counters back at 0) keeps adding rather than
        // resetting the reported totals (ADR-017). `last_*` are re-baselined to a fresh
        // sink in `install_segment`.
        let counted = sink.underruns();
        let raw = sink.underruns_raw();
        let suppressed = sink.underruns_suppressed();
        self.session_counted += counted.saturating_sub(self.last_counted);
        self.session_raw += raw.saturating_sub(self.last_raw);
        self.session_suppressed += suppressed.saturating_sub(self.last_suppressed);
        let counted_rose = counted > self.last_counted;
        self.last_counted = counted;
        self.last_raw = raw;
        self.last_suppressed = suppressed;
        // Fire only when the counted (audible) total rose: idle pause/stop silence
        // bumps `raw`/`suppressed` but never `counted`, so it does not spam the UI.
        if counted_rose {
            self.evt(WorkerEvt::Underrun {
                counted: self.session_counted,
                raw: self.session_raw,
                suppressed: self.session_suppressed,
            });
        }
        if sink.device_lost() && !self.device_lost_reported {
            self.device_lost_reported = true;
            applog::applog!(warn, CRT_ENG_SRC, 7, "output device lost");
            // A lost device may be the system default switching; the next open probes
            // fresh caps rather than trusting the cached ones (ADR-017 fix 3).
            self.source.invalidate_caps();
            self.evt(WorkerEvt::DeviceLost);
        }
    }

    /// Publish whether the engine is actively feeding the device, so the feeder counts
    /// underruns only while playing with a decoder loaded (ADR-017 Part 1). Called each
    /// wake; a cheap relaxed store. Pause / stop / end-of-queue all drop `playing` or
    /// the decoder, so the idle exclusive stream stops inflating the count.
    fn update_active(&self) {
        if let Some(sink) = self.sink.as_ref() {
            sink.set_active(self.playing && self.decoder.is_some());
            // Re-assert the pause state each tick so a sink created while paused (e.g. a
            // device re-open from Settings during a pause) comes up frozen, not playing
            // (ux-006 #1c). Cheap relaxed store; the Pause/Resume handlers also set it
            // immediately for low latency.
            sink.set_paused(self.paused);
        }
    }

    /// Emit a position report, throttled to [`POSITION_INTERVAL`] unless `force`.
    fn emit_position(&mut self, force: bool) {
        if self.decoder.is_none() || self.sink.is_none() {
            return;
        }
        if !self.playing && !force {
            return;
        }
        if !force && self.last_position_at.elapsed() < POSITION_INTERVAL {
            return;
        }
        let played = self.sink.as_ref().unwrap().frames_played();
        let mut frame = self.clock.source_frame(played);
        if let Some(len) = self.length {
            frame = frame.min(len);
        }
        self.evt(WorkerEvt::Position(frame));
        self.last_position_at = Instant::now();
    }

    /// After a track's end with no gapless continuation, once the device has played
    /// everything pushed, signal end-of-track.
    fn check_track_end(&mut self) {
        if !self.eos || !self.pending.is_empty() || self.respec.is_some() {
            return;
        }
        if self.decoder.is_none() {
            return;
        }
        let Some(sink) = self.sink.as_ref() else {
            return;
        };
        if sink.frames_played() >= self.ring_end_dev {
            if let Some(len) = self.length {
                self.evt(WorkerEvt::Position(len));
            }
            self.decoder = None;
            self.delivery = None;
            self.produced_pcm = None;
            self.source_spec = None;
            self.eos = false;
            self.carry.clear();
            self.evt(WorkerEvt::TrackEnded);
        }
    }

    fn evt(&self, event: WorkerEvt) {
        self.evt_tx.send(event).ok();
    }
}

/// Collapse a batch of commands that arrived within one wake into the minimal set
/// that reaches the same end state, so redundant navigation never flushes and
/// re-primes the ring more than once.
///
/// The soak storm fires a navigation command (seek / next / prev / playat) every
/// device period, and every 7th step a second one lands in the *same* period. Each
/// `Load`/`Seek` the control thread forwards drives its own flush + synchronous
/// re-prime; applying two in a row starts the second re-prime before the first has
/// settled, doubling the empty-ring window the device can drain into. The user's
/// intent is "the last action wins", so this keeps only the latest navigation and
/// drops the ones it supersedes.
///
/// Rules (preserving original order for everything kept):
/// * A `Load` or `Stop` fully (re)establishes the stream, so any earlier `Load`,
///   `Stop` **or** `Seek` before the last such reset is dropped — its track/position
///   no longer matters. This also upholds ADR-013 B1: the surviving `Load`/`Stop`
///   still flushes the stale pre-reload tail before new audio is primed, and a
///   superseded track's buffered audio is never resurrected.
/// * A `Seek` is dropped when a later `Seek` (or a later reset) supersedes it; the
///   last `Seek` after the last reset is the one that lands. A `Seek` that follows a
///   surviving `Load` within the batch is kept — it targets that freshly loaded
///   track.
/// * `Resume` / `Pause` / `PreloadNext` / `Shutdown` carry their own semantics and
///   are cheap (a flag set, an arm, or loop exit); each is kept, and the last of
///   each wins naturally when applied in order. `Shutdown` is never dropped.
pub(crate) fn coalesce(batch: Vec<WorkerCmd>) -> Vec<WorkerCmd> {
    if batch.len() < 2 {
        return batch;
    }
    let n = batch.len();
    // Suffix scan: for each index, does a stronger command come later?
    let mut later_reset = vec![false; n]; // a later `Load` or `Stop`
    let mut later_seek = vec![false; n];
    let mut acc_reset = false;
    let mut acc_seek = false;
    for i in (0..n).rev() {
        later_reset[i] = acc_reset;
        later_seek[i] = acc_seek;
        match &batch[i] {
            WorkerCmd::Load(_) | WorkerCmd::Stop => acc_reset = true,
            WorkerCmd::Seek(_) => acc_seek = true,
            _ => {}
        }
    }
    let mut out = Vec::with_capacity(n);
    for (i, cmd) in batch.into_iter().enumerate() {
        let keep = match &cmd {
            WorkerCmd::Load(_) | WorkerCmd::Stop => !later_reset[i],
            WorkerCmd::Seek(_) => !later_reset[i] && !later_seek[i],
            _ => true,
        };
        if keep {
            out.push(cmd);
        }
    }
    out
}

/// Accumulate per-channel peak magnitude and sum-of-squares from interleaved device
/// PCM `bytes`, read as `spec.channels` samples of `spec.format` (little-endian).
///
/// Channel 0 maps to the left lane (`[0]`), channel 1 to the right (`[1]`); mono
/// duplicates its single channel into both lanes, and more than two channels meters
/// only the first two. Returns the number of whole frames consumed.
///
/// Read-only: it borrows `bytes` and only updates the caller's accumulators, never
/// the audio buffer — metering must not perturb the bit-perfect output path.
pub(crate) fn meter_accumulate(
    bytes: &[u8],
    spec: PcmSpec,
    peak: &mut [f32; 2],
    sumsq: &mut [f64; 2],
) -> u64 {
    let bps = spec.format.bytes_per_sample();
    let ch = (spec.channels as usize).max(1);
    let frame_bytes = bps * ch;
    if frame_bytes == 0 {
        return 0;
    }
    let frames = bytes.len() / frame_bytes;
    let lanes = ch.min(2);
    for f in 0..frames {
        let base = f * frame_bytes;
        for c in 0..lanes {
            let off = base + c * bps;
            let v = lyra_eq::read_sample(spec.format, &bytes[off..off + bps]) as f32;
            let a = v.abs();
            let sq = f64::from(v) * f64::from(v);
            if ch == 1 {
                // Mono: fan the one channel into both lanes.
                if a > peak[0] {
                    peak[0] = a;
                }
                if a > peak[1] {
                    peak[1] = a;
                }
                sumsq[0] += sq;
                sumsq[1] += sq;
            } else {
                if a > peak[c] {
                    peak[c] = a;
                }
                sumsq[c] += sq;
            }
        }
    }
    frames as u64
}

/// Source and device frame rates for the position clock.
fn segment_rates(source: StreamSpec, dev: PcmSpec) -> (u64, u64) {
    (source_hz(source), u64::from(dev.rate))
}

/// Source frames per second for a spec (PCM rate, or DSD samples/channel per sec).
fn source_hz(source: StreamSpec) -> u64 {
    match source {
        StreamSpec::Pcm(p) => u64::from(p.rate),
        StreamSpec::Dsd(d) => u64::from(d.rate.hz()),
    }
}
