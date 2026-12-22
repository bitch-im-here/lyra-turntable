//! The WASAPI backend (Windows): device enumeration, `IsFormatSupported`
//! capability probing, the event-driven exclusive render stream with a push-mode
//! fallback, shared mode (always flagged *not* bit-perfect), device-lost handling
//! and the exclusive capture helper.
//!
//! # Threading and COM
//! Every COM object is created and used on the thread that initialised COM in the
//! multithreaded apartment. [`devices`], [`probe`] and [`capture_exclusive`] run
//! fully on the caller's thread inside one [`ComGuard`]. [`open`] spawns a
//! dedicated **feeder thread** that initialises its own MTA, opens the device,
//! negotiates the format, and runs the render loop; nothing COM ever crosses a
//! thread boundary. The feeder sends the owner side only plain `Send` values
//! (the ring producer, the negotiated spec, the tap drain).
//!
//! # Real-time rules on the feeder loop
//! Once running, the loop only: waits the event handle, asks the device how much
//! space is free, pulls that many bytes from the ring with a lock-free, no-alloc
//! copy ([`crate::ring::pull_into`]), copies them into the device buffer via the
//! `wasapi` API, optionally copies them into the tap ring, and bumps relaxed
//! atomics. No allocation, no locks, no logging, no file I/O (PLAN §5).

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

use lyra_core::{LyraError, OutputMode, PcmSpec, Result, SampleFormat, StreamSpec};
use wasapi::{
    deinitialize, get_default_device, initialize_mta, AudioCaptureClient, AudioClient,
    AudioRenderClient, Device, DeviceCollection, Direction, Handle, SampleType, ShareMode,
    WaveFormat,
};
use windows::Win32::Media::Audio::AUDCLNT_E_DEVICE_INVALIDATED;

use crate::handle::OutputHandle;
use crate::mmcss::MmcssGuard;
use crate::negotiate::{negotiate_exclusive, ExclusiveFormat, PROBE_CANDIDATES};
use crate::ring::{pull_into, service_flush, FlushGrace};
use crate::stats::SharedStats;
use crate::tap::{make_tap, TapDrain, TapWriter};
use crate::types::{DeviceId, DeviceInfo, DeviceProbe, OutputOptions, PROBE_RATES};

// --- small error helpers ---------------------------------------------------

/// Map a `wasapi` error into the shared error type.
fn werr(e: Box<dyn std::error::Error>) -> LyraError {
    LyraError::Device(e.to_string())
}

/// `true` if a `wasapi` error is `AUDCLNT_E_DEVICE_INVALIDATED` (the endpoint was
/// removed, its format changed, or the service stopped — hot-unplug).
fn is_device_lost(e: &(dyn std::error::Error + 'static)) -> bool {
    e.downcast_ref::<windows::core::Error>()
        .is_some_and(|we| we.code() == AUDCLNT_E_DEVICE_INVALIDATED)
}

// --- COM lifetime ----------------------------------------------------------

/// RAII COM initialisation (MTA) for one thread. Calls `CoUninitialize` on drop
/// only if this guard performed the matching `CoInitializeEx`.
struct ComGuard {
    owned: bool,
}

impl ComGuard {
    fn enter() -> Result<Self> {
        let hr = initialize_mta();
        if hr.is_ok() {
            Ok(Self { owned: true })
        } else if hr.0 == 0x8001_0106u32 as i32 {
            // RPC_E_CHANGED_MODE: COM is already initialised on this thread in a
            // different apartment (e.g. STA under Tauri). Use it; do not uninit.
            Ok(Self { owned: false })
        } else {
            Err(LyraError::Device(format!("COM init failed: {hr:?}")))
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.owned {
            deinitialize();
        }
    }
}

// --- format helpers --------------------------------------------------------

/// Build a `WAVEFORMATEXTENSIBLE` (always integer PCM) for the given parameters.
fn wave_format_for(rate: u32, channels: u16, format: SampleFormat, valid_bits: u8) -> WaveFormat {
    let store_bits = format.bytes_per_sample() * 8;
    WaveFormat::new(
        store_bits,
        valid_bits as usize,
        &SampleType::Int,
        rate as usize,
        channels as usize,
        None,
    )
}

/// Ask the driver (via `IsFormatSupported`) whether one exclusive candidate is
/// accepted at `rate`. Retries 1- and 2-channel formats as a plain `WAVEFORMATEX`,
/// which some drivers accept when they reject the extensible form (wasapi docs).
fn is_exclusive_supported(
    client: &AudioClient,
    rate: u32,
    channels: u16,
    format: SampleFormat,
    valid_bits: u8,
) -> bool {
    let wf = wave_format_for(rate, channels, format, valid_bits);
    if client.is_supported(&wf, &ShareMode::Exclusive).is_ok() {
        return true;
    }
    if channels <= 2 {
        if let Ok(wfex) = wf.to_waveformatex() {
            if client.is_supported(&wfex, &ShareMode::Exclusive).is_ok() {
                return true;
            }
        }
    }
    false
}

/// Every exclusive container the device accepts for `source.rate`.
fn supported_exclusive(client: &AudioClient, source: PcmSpec) -> Vec<ExclusiveFormat> {
    let mut out = Vec::new();
    for &(format, valid_bits) in &PROBE_CANDIDATES {
        if is_exclusive_supported(client, source.rate, source.channels, format, valid_bits) {
            out.push(ExclusiveFormat {
                rate: source.rate,
                format,
                valid_bits,
            });
        }
    }
    out
}

// --- endpoint lookup -------------------------------------------------------

fn default_id(direction: &Direction) -> Option<String> {
    get_default_device(direction)
        .ok()
        .and_then(|d| d.get_id().ok())
}

/// Open the requested render/capture endpoint (or the default).
fn open_endpoint(dev: &DeviceId, direction: Direction) -> Result<Device> {
    match dev.as_str() {
        None => get_default_device(&direction).map_err(werr),
        Some(id) => {
            let coll = DeviceCollection::new(&direction).map_err(werr)?;
            let n = coll.get_nbr_devices().map_err(werr)?;
            for i in 0..n {
                let d = coll.get_device_at_index(i).map_err(werr)?;
                if d.get_id().map_err(werr)? == id {
                    return Ok(d);
                }
            }
            Err(LyraError::Device(format!(
                "no {direction} endpoint with id {id}"
            )))
        }
    }
}

// --- public: enumeration + probe ------------------------------------------

/// Enumerate the active render endpoints.
///
/// # Errors
/// Fails if COM or the device enumerator cannot be initialised.
pub fn devices() -> Result<Vec<DeviceInfo>> {
    let _com = ComGuard::enter()?;
    let coll = DeviceCollection::new(&Direction::Render).map_err(werr)?;
    let n = coll.get_nbr_devices().map_err(werr)?;
    let def = default_id(&Direction::Render);
    let mut out = Vec::with_capacity(n as usize);
    for i in 0..n {
        let d = coll.get_device_at_index(i).map_err(werr)?;
        let id = d.get_id().map_err(werr)?;
        let name = d
            .get_friendlyname()
            .unwrap_or_else(|_| "Unknown device".into());
        let is_default = def.as_deref() == Some(id.as_str());
        out.push(DeviceInfo {
            id,
            name,
            is_default,
        });
    }
    Ok(out)
}

/// Probe one endpoint's exclusive capabilities (rates × containers) and its
/// shared mix rate (`lyra-play --probe`, ADR-009). DoP and native DSD are left
/// off here — a built-in codec supports neither, and ASIO/DoP land in P5.
///
/// # Errors
/// Fails if the endpoint or its audio client cannot be opened.
pub fn probe(dev: &DeviceId) -> Result<DeviceProbe> {
    let _com = ComGuard::enter()?;
    let device = open_endpoint(dev, Direction::Render)?;
    let id = device.get_id().map_err(werr)?;
    let name = device
        .get_friendlyname()
        .unwrap_or_else(|_| "Unknown device".into());
    let is_default = default_id(&Direction::Render).as_deref() == Some(id.as_str());
    let info = DeviceInfo {
        id,
        name,
        is_default,
    };

    let client = device.get_iaudioclient().map_err(werr)?;
    let shared_mix_rate = client.get_mixformat().ok().map(|f| f.get_samplespersec());

    let mut exclusive_formats = Vec::new();
    for &rate in &PROBE_RATES {
        for &(format, valid_bits) in &PROBE_CANDIDATES {
            if is_exclusive_supported(&client, rate, 2, format, valid_bits) {
                exclusive_formats.push(ExclusiveFormat {
                    rate,
                    format,
                    valid_bits,
                });
            }
        }
    }

    Ok(DeviceProbe {
        info,
        shared_mix_rate,
        exclusive_formats,
        dop_capable: false,
        native_dsd_rates: Vec::new(),
    })
}

// --- public: open ----------------------------------------------------------

/// Open `dev` for `spec` in `mode` and start the feeder thread.
///
/// On success the returned [`OutputHandle`] carries the ring producer (push
/// device-format bytes), the negotiated format, the live counters and, if a tap
/// was requested, the running tap-drain thread. The call blocks only until the
/// feeder has opened and started the device (or reported why it could not).
///
/// # Errors
/// - [`LyraError::UnsupportedFormat`] for a DSD spec (DoP/native DSD is P5) or an
///   ASIO mode (P5).
/// - [`LyraError::Device`] if the device rejects the source rate/format without
///   resampling, or any device call fails.
pub fn open(
    dev: &DeviceId,
    spec: &StreamSpec,
    mode: OutputMode,
    opts: OutputOptions,
) -> Result<OutputHandle> {
    let source = match spec {
        StreamSpec::Pcm(p) => *p,
        StreamSpec::Dsd(_) => {
            return Err(LyraError::UnsupportedFormat(
                "DSD output (DoP / native) is a P5 feature".into(),
            ))
        }
    };
    if let OutputMode::Asio { .. } = mode {
        return Err(LyraError::UnsupportedFormat(
            "ASIO output is a P5 feature".into(),
        ));
    }

    let stats = Arc::new(SharedStats::default());
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cfg = FeederConfig {
        dev: dev.clone(),
        source,
        mode,
        tap_path: opts.tap_path.clone(),
        allow_poll_fallback: opts.allow_poll_fallback,
    };

    let (ready_tx, ready_rx) = mpsc::channel::<Result<Ready>>();
    let stats_f = Arc::clone(&stats);
    let stop_f = Arc::clone(&stop);
    let feeder = thread::Builder::new()
        .name("lyra-output-feeder".into())
        .spawn(move || feeder_main(cfg, stats_f, stop_f, ready_tx))
        .map_err(|e| LyraError::Device(format!("spawn feeder thread: {e}")))?;

    let ready = match ready_rx.recv() {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => {
            let _ = feeder.join();
            applog::applog!(
                error,
                CRT_OUT_WAS,
                1,
                "output open failed",
                P2("device", format!("{dev:?}")),
                P2("mode", format!("{mode:?}")),
                P2("source", format!("{source:?}")),
                P2("error", e.to_string())
            );
            return Err(e);
        }
        Err(_) => {
            let _ = feeder.join();
            applog::applog!(
                error,
                CRT_OUT_WAS,
                2,
                "feeder thread exited before init",
                P2("device", format!("{dev:?}"))
            );
            return Err(LyraError::Device("feeder thread exited before init".into()));
        }
    };

    let (tap_drain, tap_dropped) = match ready.tap {
        Some((drain, dropped)) => {
            let h = thread::Builder::new()
                .name("lyra-output-tap".into())
                .spawn(move || drain.run())
                .map_err(|e| LyraError::Device(format!("spawn tap thread: {e}")))?;
            (Some(h), Some(dropped))
        }
        None => (None, None),
    };

    Ok(OutputHandle {
        producer: ready.producer,
        negotiated: ready.negotiated,
        bit_perfect: ready.bit_perfect,
        open_device_id: ready.device_id,
        open_device_name: ready.device_name,
        stats,
        stop,
        feeder: Some(feeder),
        tap_drain,
        tap_dropped,
    })
}

// --- feeder internals ------------------------------------------------------

struct FeederConfig {
    dev: DeviceId,
    source: PcmSpec,
    mode: OutputMode,
    tap_path: Option<PathBuf>,
    allow_poll_fallback: bool,
}

/// The `Send` values handed back to [`open`] once the stream is live.
struct Ready {
    negotiated: StreamSpec,
    producer: rtrb::Producer<u8>,
    bit_perfect: bool,
    tap: Option<(TapDrain, Arc<AtomicU64>)>,
    /// The endpoint the feeder ACTUALLY opened — its WASAPI id and friendly name.
    /// For `DeviceId::Default` this is the resolved default endpoint, so it always
    /// names the device the audio truly plays on (ux-004 A1: "Playing on …").
    device_id: String,
    device_name: String,
}

/// Everything the render loop owns (all on the feeder thread; none `Send`).
struct RunState {
    client: AudioClient,
    render: AudioRenderClient,
    event: Option<Handle>,
    consumer: rtrb::Consumer<u8>,
    scratch: Vec<u8>,
    buffer_frames: usize,
    bytes_per_frame: usize,
    tap: Option<TapWriter>,
    period_ms: u32,
    /// Negotiated device sample rate (frames/sec), for sizing the pre-`Start` prime.
    device_rate: u32,
    /// Container sample format of the device bytes, so the pause fade can ramp the
    /// last/first few ms to/from zero without a click (ux-006 #1c).
    device_format: SampleFormat,
    /// Channel count (device bytes are interleaved), for the pause fade.
    channels: usize,
}

fn feeder_main(
    cfg: FeederConfig,
    stats: Arc<SharedStats>,
    stop: Arc<std::sync::atomic::AtomicBool>,
    ready_tx: mpsc::Sender<Result<Ready>>,
) {
    let _com = match ComGuard::enter() {
        Ok(c) => c,
        Err(e) => {
            let _ = ready_tx.send(Err(e));
            return;
        }
    };

    match setup_stream(&cfg) {
        Ok((mut run, ready)) => {
            // If the owner already hung up, do not start the device.
            if ready_tx.send(Ok(ready)).is_ok() {
                run_loop(&mut run, &stats, &stop);
            }
        }
        Err(e) => {
            let _ = ready_tx.send(Err(e));
        }
    }
}

fn setup_stream(cfg: &FeederConfig) -> Result<(RunState, Ready)> {
    let device = open_endpoint(&cfg.dev, Direction::Render)?;
    // The endpoint actually opened (Default is resolved to a concrete device here), so
    // the engine can report the truth about where audio is playing (ux-004 A1).
    let open_device_id = device.get_id().map_err(werr)?;
    let open_device_name = device
        .get_friendlyname()
        .unwrap_or_else(|_| "Unknown device".into());
    applog::applog!(
        info,
        CRT_OUT_WAS,
        3,
        "endpoint resolved",
        P2("id", &open_device_id),
        P2("name", &open_device_name),
        P2("mode", format!("{:?}", cfg.mode))
    );
    let mut client = device.get_iaudioclient().map_err(werr)?;

    // Decide format + container and whether the path is bit-perfect.
    let (wave_fmt, negotiated_spec, device_spec, bit_perfect, convert) = match cfg.mode {
        OutputMode::WasapiExclusive => {
            let supported = supported_exclusive(&client, cfg.source);
            let neg = negotiate_exclusive(cfg.source, &supported)?;
            let wf = wave_format_for(
                cfg.source.rate,
                cfg.source.channels,
                neg.spec.format,
                neg.request_valid_bits,
            );
            (wf, StreamSpec::Pcm(neg.spec), neg.spec, true, false)
        }
        OutputMode::WasapiShared => {
            // Shared mode is fed in the *source* format; Windows mixes/converts it,
            // so it is never bit-perfect on this path (ADR-004).
            let wf = wave_format_for(
                cfg.source.rate,
                cfg.source.channels,
                cfg.source.format,
                cfg.source.bits_valid,
            );
            (wf, StreamSpec::Pcm(cfg.source), cfg.source, false, true)
        }
        OutputMode::Asio { .. } => {
            return Err(LyraError::UnsupportedFormat(
                "ASIO output is a P5 feature".into(),
            ))
        }
    };

    let share = match cfg.mode {
        OutputMode::WasapiShared => ShareMode::Shared,
        _ => ShareMode::Exclusive,
    };

    let (def_period, _min_period) = client.get_periods().map_err(werr)?;
    let period = match share {
        ShareMode::Exclusive => client
            .calculate_aligned_period_near(def_period, Some(128), &wave_fmt)
            .map_err(werr)?,
        ShareMode::Shared => def_period,
    };

    client
        .initialize_client(&wave_fmt, period, &Direction::Render, &share, convert)
        .map_err(|e| {
            applog::applog!(
                error,
                CRT_OUT_WAS,
                4,
                "initialize_client failed",
                P2("device", &open_device_name),
                P2("share", format!("{share:?}")),
                P2("error", e.to_string())
            );
            werr(e)
        })?;
    applog::applog!(
        info,
        CRT_OUT_WAS,
        5,
        "stream initialized",
        P2("device", &open_device_name),
        P2("share", format!("{share:?}")),
        P2("bit_perfect", bit_perfect)
    );

    // Event-driven by default; fall back to timer/push mode only if asked.
    let event = match client.set_get_eventhandle() {
        Ok(h) => Some(h),
        Err(e) if cfg.allow_poll_fallback => {
            // Push mode: no event handle, the loop uses a timer. (Allowed only
            // when the caller opted in.)
            let _ = e;
            None
        }
        Err(e) => return Err(LyraError::Device(format!("event handle setup failed: {e}"))),
    };

    let buffer_frames = client.get_bufferframecount().map_err(werr)? as usize;
    let render = client.get_audiorenderclient().map_err(werr)?;
    let bytes_per_frame = device_spec.bytes_per_frame();

    // ~2 s decode-side ring (S04), at least a few device buffers.
    let two_sec = bytes_per_frame * device_spec.rate as usize * 2;
    let floor = bytes_per_frame * buffer_frames * 4;
    let (producer, consumer) = rtrb::RingBuffer::<u8>::new(two_sec.max(floor).max(bytes_per_frame));

    let scratch = vec![0u8; buffer_frames * bytes_per_frame];

    let (tap, tap_pair) = match &cfg.tap_path {
        None => (None, None),
        Some(path) => {
            let cap = bytes_per_frame * device_spec.rate as usize * 2;
            let (writer, drain) =
                make_tap(path, cap).map_err(|e| LyraError::Io(format!("open tap file: {e}")))?;
            let dropped = writer.dropped_counter();
            (Some(writer), Some((drain, dropped)))
        }
    };

    // Force diag init on this non-RT setup thread (if LYRA_DIAG is set) so the ring
    // allocation / writer-thread spawn never lands on the feeder loop below.
    crate::diag::init();
    crate::diag::mark(
        crate::diag::OPEN,
        u64::from(period_to_ms(period)),
        buffer_frames as u64,
    );

    let run = RunState {
        client,
        render,
        event,
        consumer,
        scratch,
        buffer_frames,
        bytes_per_frame,
        tap,
        period_ms: period_to_ms(period),
        device_rate: device_spec.rate,
        device_format: device_spec.format,
        channels: device_spec.channels as usize,
    };
    let ready = Ready {
        negotiated: negotiated_spec,
        producer,
        bit_perfect,
        tap: tap_pair,
        device_id: open_device_id,
        device_name: open_device_name,
    };
    Ok((run, ready))
}

/// The render loop. Runs under MMCSS "Pro Audio"; see the module docs for the
/// real-time rules it obeys.
fn run_loop(run: &mut RunState, stats: &SharedStats, stop: &std::sync::atomic::AtomicBool) {
    // Prime before Start (ADR-017 Part 2). This driver fires a burst of ~11 device
    // buffers within ~1 ms of `Start()`; the old "pre-fill one period of silence then
    // Start" let a slow first fill (DSD→PCM needs ~45 ms) empty the ring during that
    // burst, so zero-filled buffers played later as a tick. Wait — off the real-time
    // path, before joining MMCSS — until the producer has primed a real-audio cushion
    // (or signalled end of data, or a bounded timeout elapses), then pre-roll the
    // device buffer with *real* audio and only then Start.
    wait_for_prime(run, stats, stop);

    let _mmcss = MmcssGuard::pro_audio();

    // Pre-roll the device buffer with real audio pulled from the (now primed) ring,
    // so the very first device buffer the driver plays is music, not silence. If the
    // ring is still short (producer never primed, e.g. a failed decoder) the tail is
    // zero-filled exactly as a normal underrun would be — bounded, never a hang.
    if prefill_from_ring(run).is_err() {
        stats.device_lost.store(true, Ordering::Relaxed);
        return;
    }
    if run.client.start_stream().is_err() {
        stats.device_lost.store(true, Ordering::Relaxed);
        return;
    }
    crate::diag::mark(crate::diag::START, 0, 0);
    // One-shot latch so FIRST_PUSH is recorded for the first iteration that pulls
    // real bytes from the ring (time-to-first-audio after Start).
    let mut first_push_seen = false;

    // Post-flush reprime grace (ADR-013 extension; see `FlushGrace`). A flush is a
    // deliberate discontinuity, and the engine reprimes the ring to its cushion
    // right after the drain; the still-empty ring during that reprime must not be
    // counted as an underrun. Exit grace once the ring holds a whole device buffer
    // again (`low_water`), or after `grace_cap` feeder iterations so a producer that
    // never reprimes still surfaces underruns.
    let low_water = run.buffer_frames * run.bytes_per_frame;
    // Safety cap ≈ 1 s of feeder iterations (one iteration ≈ one device period).
    // The low-water early-exit ends grace as soon as the reprime lands — normally a
    // few device periods (the soak saw ~3-4 empty buffers per transition) — so the
    // cap only bounds the pathological "producer never reprimes" case: a genuine
    // post-flush stall surfaces within ~1 s instead of being masked forever.
    let grace_cap = (1000 / run.period_ms.max(1)).max(16);
    let mut grace = FlushGrace::new(low_water, grace_cap);

    while !stop.load(Ordering::Acquire) {
        // Pause (ux-006 #1c). On the transition to paused: fade the last ~12 ms to zero
        // (click-free) and `Stop` the client, which freezes the stream — its clock and
        // buffers stay intact, so `frames_played` (hence the shown position) is preserved
        // and the device goes silent in a few ms instead of draining the ~2 s decode ring.
        // Then idle (short poll; a stopped client fires no event) until resumed or torn
        // down, and on resume `Start` + fade back in from where the listener heard pause.
        if stats.paused.load(Ordering::Acquire) {
            let fade = fade_frames(run);
            render_ramp(run, stats, stop, 1.0, 0.0, fade); // fade out
            let _ = run.client.stop_stream();
            while stats.paused.load(Ordering::Acquire) && !stop.load(Ordering::Acquire) {
                // Still service flushes while frozen (a seek while paused), so the
                // owner's flush() doesn't block for its whole timeout and the ring is
                // actually discarded before resume.
                let _ = service_flush(
                    &mut run.consumer,
                    &mut run.scratch,
                    &stats.flush_req,
                    &stats.flush_ack,
                );
                thread::sleep(Duration::from_millis(4));
            }
            if stop.load(Ordering::Acquire) {
                break;
            }
            if run.client.start_stream().is_err() {
                stats.device_lost.store(true, Ordering::Relaxed);
                break;
            }
            render_ramp(run, stats, stop, 0.0, 1.0, fade); // fade in
            continue;
        }

        // Wait for the device to want more data.
        match &run.event {
            Some(h) => {
                // 200 ms timeout so we re-check `stop` even if the device is quiet.
                if h.wait_for_event(200).is_err() {
                    continue;
                }
            }
            None => {
                // Push mode timer: half the device period.
                thread::sleep(Duration::from_millis(u64::from(run.period_ms.max(2) / 2)));
            }
        }

        // Discard-on-seek (reviewer B1): if the owner requested a flush, drain the
        // ring to empty here — only this thread owns the consumer. The buffer we
        // render this iteration after an empty ring is deliberate silence, so the
        // underrun it would otherwise flag is suppressed below. Wait-free, no alloc.
        let flushed = service_flush(
            &mut run.consumer,
            &mut run.scratch,
            &stats.flush_req,
            &stats.flush_ack,
        );

        let avail = match run.client.get_available_space_in_frames() {
            Ok(a) => a as usize,
            Err(e) => {
                if is_device_lost(e.as_ref()) {
                    stats.device_lost.store(true, Ordering::Relaxed);
                }
                break;
            }
        };
        if avail == 0 {
            continue;
        }

        let frames = avail.min(run.buffer_frames);
        let bytes = frames * run.bytes_per_frame;
        // Sample the ring level after the flush drain and before the pull: it shows
        // how far the producer has reprimed, which drives the grace exit below.
        let ring_level = run.consumer.slots();
        let pull = pull_into(&mut run.consumer, &mut run.scratch[..bytes]);
        let data = &run.scratch[..bytes];
        if let Some(tap) = run.tap.as_mut() {
            tap.push(data);
        }
        match run.render.write_to_device(frames, data, None) {
            Ok(()) => {
                stats
                    .frames_played
                    .fetch_add(frames as u64, Ordering::Relaxed);
                // Underrun accounting (ADR-017). `raw` is every ring-empty event.
                // `genuine` applies the post-flush grace: a flush this iteration is an
                // intentional discard, and the bounded grace covers the reprime window
                // after it. `counted` further requires the engine to be *active*
                // (playing, expecting data): while paused/stopped the exclusive stream
                // keeps clocking silence, and that idle ring-empty must not inflate the
                // count (Part 1). `raw == counted + suppressed` always.
                let genuine = grace.count_underrun(flushed, ring_level, pull.underrun);
                let active = stats.active.load(Ordering::Acquire);
                let counted = genuine && active;
                if pull.underrun {
                    stats.underruns_raw.fetch_add(1, Ordering::Relaxed);
                }
                if counted {
                    stats.underruns.fetch_add(1, Ordering::Relaxed);
                } else if pull.underrun {
                    stats.underruns_suppressed.fetch_add(1, Ordering::Relaxed);
                }
                // Opt-in diagnostics (LYRA_DIAG): record this iteration. The whole
                // block is skipped — a single relaxed load — when diag is off.
                if crate::diag::enabled() {
                    let ack = stats.flush_ack.load(Ordering::Acquire);
                    if flushed {
                        crate::diag::mark(crate::diag::FLUSH_ACK, ack, 0);
                    }
                    if !first_push_seen && pull.bytes_from_ring > 0 {
                        first_push_seen = true;
                        crate::diag::mark(crate::diag::FIRST_PUSH, pull.bytes_from_ring as u64, 0);
                    }
                    crate::diag::iter(
                        ring_level as u64,
                        avail as u32,
                        frames as u32,
                        pull.bytes_from_ring as u32,
                        pull.underrun,
                        pull.underrun && !counted,
                        grace.remaining(),
                        ack,
                    );
                }
            }
            Err(e) => {
                if is_device_lost(e.as_ref()) {
                    stats.device_lost.store(true, Ordering::Relaxed);
                }
                break;
            }
        }
    }

    let _ = run.client.stop_stream();
}

/// Frames in the ~12 ms pause fade for this device rate (at least 1).
fn fade_frames(run: &RunState) -> usize {
    ((run.device_rate as usize) * 12 / 1000).max(1)
}

/// Render `total` frames of audio pulled from the ring with a linear gain ramp from
/// `g0` to `g1`, for a click-free pause (fade out, `1.0→0.0`) / resume (fade in,
/// `0.0→1.0`). Pulls the real queued music (zero-filled if the ring is short) and
/// scales it in place, so the fade is on the actual audio and the position (frames
/// written) advances continuously across the pause. Returns `false` on device loss.
/// The ramp runs ONLY on the pause/resume transition — the steady-state path never
/// touches sample values, so bit-perfect playback is unchanged. A 250 ms guard stops
/// it from ever hanging if the device stalls.
fn render_ramp(
    run: &mut RunState,
    stats: &SharedStats,
    stop: &AtomicBool,
    g0: f32,
    g1: f32,
    total: usize,
) -> bool {
    if total == 0 {
        return true;
    }
    let mut done = 0usize;
    let deadline = Instant::now() + Duration::from_millis(250);
    while done < total && !stop.load(Ordering::Acquire) {
        match &run.event {
            Some(h) => {
                if h.wait_for_event(50).is_err() {
                    if Instant::now() >= deadline {
                        break;
                    }
                    continue;
                }
            }
            None => thread::sleep(Duration::from_millis(u64::from(run.period_ms.max(2) / 2))),
        }
        let avail = match run.client.get_available_space_in_frames() {
            Ok(a) => a as usize,
            Err(e) => {
                if is_device_lost(e.as_ref()) {
                    stats.device_lost.store(true, Ordering::Relaxed);
                }
                return false;
            }
        };
        if avail == 0 {
            if Instant::now() >= deadline {
                break;
            }
            continue;
        }
        let frames = avail.min(run.buffer_frames).min(total - done);
        let bytes = frames * run.bytes_per_frame;
        let _ = pull_into(&mut run.consumer, &mut run.scratch[..bytes]);
        let ga = g0 + (g1 - g0) * (done as f32 / total as f32);
        let gb = g0 + (g1 - g0) * ((done + frames) as f32 / total as f32);
        apply_fade(
            &mut run.scratch[..bytes],
            run.device_format,
            run.channels,
            ga,
            gb,
        );
        let data = &run.scratch[..bytes];
        if let Some(tap) = run.tap.as_mut() {
            tap.push(data);
        }
        if run.render.write_to_device(frames, data, None).is_err() {
            stats.device_lost.store(true, Ordering::Relaxed);
            return false;
        }
        stats
            .frames_played
            .fetch_add(frames as u64, Ordering::Relaxed);
        done += frames;
    }
    true
}

/// Scale `bytes` (interleaved device frames) in place by a linear gain ramp from `g0`
/// (first frame) to `g1` (last frame). Used only by the pause fade; never on the
/// steady-state bit-perfect path.
fn apply_fade(bytes: &mut [u8], format: SampleFormat, channels: usize, g0: f32, g1: f32) {
    let bps = format.bytes_per_sample();
    let frame_bytes = bps * channels;
    if frame_bytes == 0 {
        return;
    }
    let frames = bytes.len() / frame_bytes;
    if frames == 0 {
        return;
    }
    for f in 0..frames {
        let t = if frames > 1 {
            f as f32 / (frames - 1) as f32
        } else {
            1.0
        };
        let g = g0 + (g1 - g0) * t;
        let base = f * frame_bytes;
        for c in 0..channels {
            let off = base + c * bps;
            scale_sample(&mut bytes[off..off + bps], format, g);
        }
    }
}

/// Scale one container sample in place by `g` (saturating).
fn scale_sample(b: &mut [u8], format: SampleFormat, g: f32) {
    match format {
        SampleFormat::S16 => {
            let v = i16::from_le_bytes([b[0], b[1]]);
            let s = (f32::from(v) * g)
                .round()
                .clamp(f32::from(i16::MIN), f32::from(i16::MAX)) as i16;
            b[..2].copy_from_slice(&s.to_le_bytes());
        }
        SampleFormat::S24 => {
            // 24-bit packed little-endian, sign-extended from 3 bytes.
            let mut v = (b[0] as i32) | ((b[1] as i32) << 8) | ((b[2] as i32) << 16);
            if v & 0x0080_0000 != 0 {
                v |= !0x00FF_FFFF; // sign extend
            }
            let s = (v as f32 * g).round().clamp(-8_388_608.0, 8_388_607.0) as i32;
            b[0] = (s & 0xFF) as u8;
            b[1] = ((s >> 8) & 0xFF) as u8;
            b[2] = ((s >> 16) & 0xFF) as u8;
        }
        SampleFormat::S32 => {
            let v = i32::from_le_bytes([b[0], b[1], b[2], b[3]]);
            let s = (f64::from(v) * f64::from(g))
                .round()
                .clamp(f64::from(i32::MIN), f64::from(i32::MAX)) as i32;
            b[..4].copy_from_slice(&s.to_le_bytes());
        }
        SampleFormat::F32 => {
            let v = f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
            let s = v * g;
            b[..4].copy_from_slice(&s.to_le_bytes());
        }
    }
}

/// Bytes of real audio the ring should hold before `Start` (ADR-017 Part 2): the
/// larger of a 250 ms cushion and 16 device buffers, so the driver's post-`Start`
/// burst (~11 buffers within ~1 ms on this codec) drains from queued music, not an
/// empty ring. Priming "one buffer" (the MS sample default) is not enough here.
fn prime_target_bytes(run: &RunState) -> usize {
    let cushion = (run.device_rate as usize / 4) * run.bytes_per_frame; // 250 ms
    let buffers = run.buffer_frames * run.bytes_per_frame * 16;
    cushion.max(buffers)
}

/// Wait, off the real-time path, for the producer to prime the ring before `Start`.
///
/// Releases as soon as any of these holds, so a slow first fill never plays into the
/// driver's start-up burst and a short or stalled producer never hangs playback:
/// * the ring holds [`prime_target_bytes`] of real audio (the normal case), **or**
/// * the producer marked the prime done (it reached end of data / primed a short
///   track below the cushion — [`crate::OutputHandle::mark_primed`]), **or**
/// * the producer was dropped (stream torn down before it fed anything), **or**
/// * a 1.5 s safety timeout elapses (a failing decoder must not stall the device).
fn wait_for_prime(run: &RunState, stats: &SharedStats, stop: &std::sync::atomic::AtomicBool) {
    let target = prime_target_bytes(run);
    let deadline = std::time::Instant::now() + Duration::from_millis(1500);
    loop {
        if stop.load(Ordering::Acquire) {
            return;
        }
        if run.consumer.slots() >= target {
            return;
        }
        if stats.prime_done.load(Ordering::Acquire) || run.consumer.is_abandoned() {
            return;
        }
        if std::time::Instant::now() >= deadline {
            return;
        }
        thread::sleep(Duration::from_millis(1));
    }
}

/// Pre-roll the device buffer once before `Start`, with **real audio** from the ring
/// (ADR-017 Part 2). Any tail the ring cannot fill is zeroed, exactly as a normal
/// underrun — bounded and safe even if the prime wait timed out on a stalled producer.
fn prefill_from_ring(run: &mut RunState) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let avail = run.client.get_available_space_in_frames()? as usize;
    let frames = avail.min(run.buffer_frames);
    let bytes = frames * run.bytes_per_frame;
    // `pull_into` copies what the ring holds and zero-fills the remainder; the
    // pre-roll is not counted as an underrun (the stream has not started).
    let _ = pull_into(&mut run.consumer, &mut run.scratch[..bytes]);
    let data = &run.scratch[..bytes];
    if let Some(tap) = run.tap.as_mut() {
        tap.push(data);
    }
    run.render.write_to_device(frames, data, None)
}

fn period_to_ms(period_100ns: i64) -> u32 {
    (period_100ns / 10_000).clamp(1, i64::from(u32::MAX)) as u32
}

// --- public: exclusive capture helper (P2.4, loopback A/B) -----------------

/// Configuration for [`capture_exclusive`].
#[derive(Debug, Clone)]
pub struct CaptureConfig {
    /// Capture endpoint (e.g. a virtual-cable input). `Default` = default capture.
    pub dev: DeviceId,
    /// Exclusive format to request from the capture endpoint.
    pub spec: PcmSpec,
    /// Where raw interleaved frames are written.
    pub out: PathBuf,
    /// Stop after this many frames (bounds unattended runs).
    pub max_frames: u64,
}

/// Open a capture endpoint in WASAPI exclusive mode and write raw frames to a
/// file (used with a virtual cable for the loopback A/B test, TEST-STRATEGY §5).
///
/// This blocks the calling thread until `max_frames` are captured or the device
/// stops. It is **not** run in unattended tests (the sound rule); it exists for
/// the human loopback gate.
///
/// # Errors
/// Fails if the endpoint rejects the format or any device/file call fails.
pub fn capture_exclusive(cfg: &CaptureConfig) -> Result<u64> {
    let _com = ComGuard::enter()?;
    let device = open_endpoint(&cfg.dev, Direction::Capture)?;
    let mut client = device.get_iaudioclient().map_err(werr)?;

    let wave_fmt = wave_format_for(
        cfg.spec.rate,
        cfg.spec.channels,
        cfg.spec.format,
        cfg.spec.bits_valid,
    );
    let (def_period, _min) = client.get_periods().map_err(werr)?;
    let period = client
        .calculate_aligned_period_near(def_period, Some(128), &wave_fmt)
        .map_err(werr)?;
    client
        .initialize_client(
            &wave_fmt,
            period,
            &Direction::Capture,
            &ShareMode::Exclusive,
            false,
        )
        .map_err(werr)?;
    let event = client.set_get_eventhandle().map_err(werr)?;
    let capture: AudioCaptureClient = client.get_audiocaptureclient().map_err(werr)?;

    let bytes_per_frame = cfg.spec.bytes_per_frame();
    let buffer_frames = client.get_bufferframecount().map_err(werr)? as usize;
    let mut buf = vec![0u8; buffer_frames * bytes_per_frame * 2];
    let mut file =
        BufWriter::new(File::create(&cfg.out).map_err(|e| LyraError::Io(e.to_string()))?);

    client.start_stream().map_err(werr)?;
    let mut total: u64 = 0;
    while total < cfg.max_frames {
        if event.wait_for_event(1000).is_err() {
            break;
        }
        let (frames, _flags) = capture.read_from_device(&mut buf).map_err(werr)?;
        if frames > 0 {
            let bytes = frames as usize * bytes_per_frame;
            file.write_all(&buf[..bytes])
                .map_err(|e| LyraError::Io(e.to_string()))?;
            total += u64::from(frames);
        }
    }
    let _ = client.stop_stream();
    file.flush().map_err(|e| LyraError::Io(e.to_string()))?;
    Ok(total)
}

#[cfg(test)]
mod fade_tests {
    use super::{apply_fade, scale_sample};
    use lyra_core::SampleFormat;

    #[test]
    fn scale_sample_s16_halves_and_zeroes() {
        let mut b = 1000i16.to_le_bytes();
        scale_sample(&mut b, SampleFormat::S16, 0.5);
        assert_eq!(i16::from_le_bytes(b), 500);
        scale_sample(&mut b, SampleFormat::S16, 0.0);
        assert_eq!(i16::from_le_bytes(b), 0);
    }

    #[test]
    fn scale_sample_s16_saturates() {
        let mut b = 30_000i16.to_le_bytes();
        scale_sample(&mut b, SampleFormat::S16, 4.0); // 120k clamps to i16::MAX
        assert_eq!(i16::from_le_bytes(b), i16::MAX);
    }

    #[test]
    fn scale_sample_s24_preserves_sign_and_scales() {
        // -4_000_000 packed as 24-bit LE.
        let v: i32 = -4_000_000;
        let mut b = [
            (v & 0xFF) as u8,
            ((v >> 8) & 0xFF) as u8,
            ((v >> 16) & 0xFF) as u8,
        ];
        scale_sample(&mut b, SampleFormat::S24, 0.5);
        let mut got = (b[0] as i32) | ((b[1] as i32) << 8) | ((b[2] as i32) << 16);
        if got & 0x0080_0000 != 0 {
            got |= !0x00FF_FFFF;
        }
        assert_eq!(got, -2_000_000);
    }

    #[test]
    fn scale_sample_s32_and_f32() {
        let mut b = 2_000_000_000i32.to_le_bytes();
        scale_sample(&mut b, SampleFormat::S32, 0.25);
        assert_eq!(i32::from_le_bytes(b), 500_000_000);
        let mut f = 0.8f32.to_le_bytes();
        scale_sample(&mut f, SampleFormat::F32, 0.5);
        assert!((f32::from_le_bytes(f) - 0.4).abs() < 1e-6);
    }

    #[test]
    fn apply_fade_out_ends_at_zero_and_starts_near_full() {
        // 4 stereo S16 frames, all samples = 1000. Fade 1.0 → 0.0.
        let frames = 4usize;
        let mut buf: Vec<u8> = Vec::new();
        for _ in 0..frames * 2 {
            buf.extend_from_slice(&1000i16.to_le_bytes());
        }
        apply_fade(&mut buf, SampleFormat::S16, 2, 1.0, 0.0);
        let first = i16::from_le_bytes([buf[0], buf[1]]);
        let last_l = i16::from_le_bytes([buf[(frames - 1) * 4], buf[(frames - 1) * 4 + 1]]);
        assert_eq!(first, 1000, "first frame is full gain");
        assert_eq!(last_l, 0, "last frame faded to zero");
        // Monotonic non-increasing across frames.
        let mut prev = i32::MAX;
        for f in 0..frames {
            let s = i16::from_le_bytes([buf[f * 4], buf[f * 4 + 1]]) as i32;
            assert!(s <= prev, "fade not monotonic at frame {f}");
            prev = s;
        }
    }

    #[test]
    fn apply_fade_in_starts_at_zero() {
        let frames = 4usize;
        let mut buf: Vec<u8> = Vec::new();
        for _ in 0..frames * 2 {
            buf.extend_from_slice(&1000i16.to_le_bytes());
        }
        apply_fade(&mut buf, SampleFormat::S16, 2, 0.0, 1.0);
        let first = i16::from_le_bytes([buf[0], buf[1]]);
        let last = i16::from_le_bytes([buf[(frames - 1) * 4], buf[(frames - 1) * 4 + 1]]);
        assert_eq!(first, 0, "fade-in starts at silence");
        assert_eq!(last, 1000, "fade-in ends at full gain");
    }

    #[test]
    fn pure_helpers_handle_errors_formats_periods_and_empty_fade() {
        use super::{is_device_lost, open, period_to_ms, wave_format_for, werr};
        use crate::types::{DeviceId, OutputOptions};
        use lyra_core::{DsdRate, DsdSpec, LyraError, OutputMode, PcmSpec, StreamSpec};
        use windows::Win32::Media::Audio::AUDCLNT_E_DEVICE_INVALIDATED;

        let e_lost = windows::core::Error::from_hresult(AUDCLNT_E_DEVICE_INVALIDATED);
        assert!(is_device_lost(&e_lost));
        let e_other = std::io::Error::other("other");
        assert!(!is_device_lost(&e_other));
        assert!(matches!(werr(Box::new(e_other)), LyraError::Device(m) if m.contains("other")));

        let wf = wave_format_for(96_000, 2, SampleFormat::S32, 24);
        assert_eq!(wf.get_samplespersec(), 96_000);
        assert_eq!(wf.get_nchannels(), 2);
        assert_eq!(wf.get_bitspersample(), 32);

        assert_eq!(period_to_ms(0), 1);
        assert_eq!(period_to_ms(100_000), 10);
        assert_eq!(period_to_ms(i64::MAX), u32::MAX);

        let mut empty = [];
        apply_fade(&mut empty, SampleFormat::S16, 0, 1.0, 0.0);
        apply_fade(&mut empty, SampleFormat::S16, 2, 1.0, 0.0);

        let dsd = StreamSpec::Dsd(DsdSpec {
            rate: DsdRate::Dsd64,
            channels: 2,
            msb_first: true,
        });
        assert!(matches!(
            open(
                &DeviceId::Default,
                &dsd,
                OutputMode::WasapiExclusive,
                OutputOptions::default()
            ),
            Err(LyraError::UnsupportedFormat(_))
        ));
        let pcm = StreamSpec::Pcm(PcmSpec {
            rate: 48_000,
            channels: 2,
            bits_valid: 16,
            format: SampleFormat::S16,
        });
        assert!(matches!(
            open(
                &DeviceId::Default,
                &pcm,
                OutputMode::Asio { native_dsd: false },
                OutputOptions::default()
            ),
            Err(LyraError::UnsupportedFormat(_))
        ));
    }
}
