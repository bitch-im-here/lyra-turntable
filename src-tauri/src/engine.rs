//! Native lyra-engine control surface for the webview (P4.1).
//!
//! The React `NativeBackend` (P4.3, a separate task) drives the native engine
//! entirely through the commands here plus one event stream:
//!
//! * [`engine_start`] / [`engine_send`] / [`engine_shutdown`] — lifecycle and
//!   transport. One [`Engine`] is created lazily and kept in Tauri state; sending
//!   a command before an explicit start lazily starts it from persisted settings.
//! * [`devices`] — enumerate render endpoints with their exclusive-mode caps.
//! * Event stream — every [`EngineEvent`] is forwarded to the webview on the
//!   `engine://event` channel as a serde-tagged [`EnginePayload`] (see its docs
//!   for the exact JSON shape, including the pre-built format badge string).
//!
//! # Units
//! Positions and durations travel to the webview as both source **frames** and
//! derived **seconds**. `Seek` is accepted from the webview in **seconds** and
//! converted to a source frame here using the last sample rate seen on a `Track`
//! or `Format` event (so the webview never needs the source spec to seek).

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use lyra_core::{DsdRate, EngineCommand, EngineEvent, EqConfig, PlayState, SampleFormat, StreamSpec, TrackInfo, TrackRef};
use lyra_engine::Engine;
use lyra_output::{DeviceId, ExclusiveFormat};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::settings;

/// The event channel the webview listens on for engine events.
pub const EVENT_CHANNEL: &str = "engine://event";

/// Shared, cheaply-cloneable context the event thread and the command handlers
/// both touch: the last known source sample rate (for seconds↔frames) and the
/// current track's container extension (for the format badge).
#[derive(Default)]
struct Shared {
    source_rate: AtomicU32,
    track_ext: Mutex<Option<String>>,
    /// Whether the EQ stage is enabled, mirrored here so the event thread can build
    /// the "Processed · EQ …" badge. Set at engine start and by [`apply_eq`].
    eq_enabled: AtomicBool,
    /// Crossfeed preset label when on (`"Natural"`), or `None` when off (ADR-020).
    crossfeed_label: Mutex<Option<String>>,
    /// ReplayGain application for the signal path: `""`/`"none"`, `"deviceVolume"` or
    /// `"digital"`, and its dB (ADR-021).
    rg_source: Mutex<String>,
    rg_db: Mutex<f64>,
    /// Output mode + device labels for the signal path, set at engine start.
    output_mode_label: Mutex<String>,
    /// Friendly name of the device shown in the signal path. Set at start to the
    /// configured device, then overwritten on `DeviceOpened` with the endpoint actually
    /// opened — so "Playing on …" tells the truth even after a fallback (ux-004 A1).
    device_name: Mutex<String>,
    /// WASAPI id of the endpoint the engine actually has open (A1); for `engine_status`.
    open_device_id: Mutex<String>,
    /// Latest transport state + position, cached from the event stream so `engine_status`
    /// can return one truthful snapshot (open device + state + position) for the UI/tests.
    last_state: Mutex<String>,
    last_position_ms: AtomicU64,
    /// The render loop reported the device lost (unplugged) while playing. The engine
    /// then goes to `stopped`; the device watcher reads this so a loss that raced its
    /// own notification still counts as "paused because of the unplug" (ux-005).
    lost_while_playing: AtomicBool,
    /// Which engine start this is (1, 2, 3 …). The device-loss policy compares it with
    /// the start it saw the loss on: a different one means the engine was restarted
    /// (Play after the loss, Settings Apply, a switch), so the loss is over (ux-005).
    generation: AtomicU64,
    /// The last format seen (for rebuilding the signal path on a DSP change).
    last_format: Mutex<Option<FormatSnapshot>>,
    /// The current signal path (cached for `signal_path_get`).
    signal_path: Mutex<Option<crate::signalpath::SignalPathDto>>,
}

/// A snapshot of the last `Format` event, used to rebuild the signal path when a DSP
/// stage changes without a new track.
#[derive(Clone)]
struct FormatSnapshot {
    source_desc: String,
    device_desc: String,
    codec_ext: Option<String>,
    source_is_dsd: bool,
    bit_perfect: bool,
}

/// One running engine plus its event-forwarding thread.
struct EngineRuntime {
    /// `None` only transiently while shutting down (the handle is consumed by
    /// [`EngineHandle::shutdown`]).
    handle: Option<lyra_engine::EngineHandle>,
    event_thread: Option<JoinHandle<()>>,
    shared: Arc<Shared>,
}

/// Tauri-managed state: at most one engine at a time.
#[derive(Default)]
pub struct EngineState(Mutex<Option<EngineRuntime>>);

impl EngineState {
    /// Snapshot of the engine for the device-loss policy (ux-005): running, playing,
    /// lost-while-playing and the endpoint actually open. `open_present` is filled in
    /// by the watcher.
    #[must_use]
    pub fn watch_view(&self) -> crate::devicewatch::EngineView {
        let guard = self.0.lock().unwrap();
        let Some(rt) = guard.as_ref() else { return crate::devicewatch::EngineView::default() };
        let s = &rt.shared;
        let playing = s.last_state.lock().unwrap().as_str() == "playing";
        let open_id = s.open_device_id.lock().unwrap().clone();
        let open_name = s.device_name.lock().unwrap().clone();
        crate::devicewatch::EngineView {
            running: true,
            playing,
            lost_while_playing: s.lost_while_playing.load(Ordering::Relaxed),
            generation: s.generation.load(Ordering::Relaxed),
            open_id,
            open_name,
            open_present: true,
        }
    }
}

// --- Transport commands from the webview -----------------------------------

/// A transport command from the webview, mirroring [`EngineCommand`].
///
/// Serde-tagged by `type` (camelCase), e.g. `{ "type": "playAt", "index": 2 }`
/// or `{ "type": "seek", "seconds": 42.5 }`.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum UiCommand {
    /// Start or resume playback.
    Play,
    /// Pause, keeping position.
    Pause,
    /// Stop and reset position.
    Stop,
    /// Advance to the next queued track.
    Next,
    /// Go back to the previous queued track.
    Prev,
    /// Play the queue entry at this zero-based index.
    PlayAt {
        /// Zero-based queue index.
        index: usize,
    },
    /// Seek to a position in **seconds** (converted to a source frame here).
    Seek {
        /// Target position in seconds from the start of the track.
        seconds: f64,
    },
    /// Replace the play queue with these file paths (each becomes a whole-file
    /// [`TrackRef`]).
    SetQueue {
        /// Source file paths, in queue order.
        paths: Vec<String>,
    },
}

// --- Event payload to the webview ------------------------------------------

/// A single engine event, serialized for the webview on [`EVENT_CHANNEL`].
///
/// Tagged by `kind` (camelCase). The variants map 1:1 to [`EngineEvent`] but add
/// webview-friendly derived fields: seconds alongside frames, and a ready-to-show
/// format badge string so the UI never has to assemble it.
#[derive(Debug, Clone, Serialize)]
// `rename_all` only renames the variant tags; `rename_all_fields` is what turns the
// struct-variant fields (duration_seconds, bit_perfect, source_desc, ...) into the
// camelCase names the webview reads. Without it the track length was never shown
// and seeking stayed disabled (2026-11-27).
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum EnginePayload {
    /// Transport state changed. `state` is `"playing" | "paused" | "stopped"`.
    State {
        /// Lowercase state name.
        state: &'static str,
    },
    /// Playback position advanced.
    Position {
        /// Source frame.
        frame: u64,
        /// `frame` converted to seconds using the last known source rate.
        seconds: f64,
    },
    /// A new track started.
    Track {
        /// Source file path.
        path: String,
        /// Title, if tagged.
        title: Option<String>,
        /// Artist, if tagged.
        artist: Option<String>,
        /// Album, if tagged.
        album: Option<String>,
        /// Exact length in source frames, if known.
        duration_frames: Option<u64>,
        /// `duration_frames` converted to seconds, if known.
        duration_seconds: Option<f64>,
        /// Upper-cased container extension, e.g. `"FLAC"` (best-effort, from the
        /// path).
        source: Option<String>,
    },
    /// The source/device formats were negotiated.
    Format {
        /// Short source format, e.g. `"24/96"` or `"DSD64"`.
        source_desc: String,
        /// Short device format, e.g. `"24/96"`.
        device_desc: String,
        /// `true` when the device stream equals the source bit-for-bit (ADR-004).
        bit_perfect: bool,
        /// Ready-to-display badge, e.g. `"FLAC 24/96 → 24/96 ✓"`. Built from the
        /// current track's container extension, the source and device formats and
        /// the bit-perfect flag; `✓` when bit-perfect, `✗` otherwise.
        badge: String,
    },
    /// The output ring buffer ran dry; `count` is the running total.
    Underrun {
        /// Cumulative underrun count.
        count: u64,
    },
    /// Live stereo output level for the VU meters (feat-ui-002). Linear 0..1,
    /// read non-destructively from the PCM going to the device, so the
    /// bit-perfect path is untouched (ADR-004). Emitted ~20 Hz while playing
    /// PCM/DSD→PCM; not emitted for DoP (the UI rests the needles).
    Meter {
        /// Left-channel peak this window, linear 0..=1.
        peak_l: f32,
        /// Right-channel peak this window, linear 0..=1.
        peak_r: f32,
        /// Left-channel RMS this window, linear 0..=1.
        rms_l: f32,
        /// Right-channel RMS this window, linear 0..=1.
        rms_r: f32,
    },
    /// A recoverable or fatal error occurred.
    Error {
        /// Human-readable message.
        message: String,
    },
    /// The saved output device was missing when the engine started, so it fell back
    /// to the current default render device. The Windows default is **not** changed.
    /// Shown to the user as a friendly, id-free info message (never an error). Also
    /// used by the hot-plug watcher when the saved device is lost during playback.
    DeviceFallback {
        /// Friendly message, e.g. "Sony Audio isn't connected — playing on Speakers
        /// (Senary Audio)."
        message: String,
    },
    /// The saved output device became available again (hot-plug watcher). The webview
    /// switches playback back to it. The Windows default is **not** changed.
    DeviceReturned {
        /// Friendly message, e.g. "Sony Audio is back — switching to it."
        message: String,
        /// `true` = playback was paused because this device was unplugged: resume at
        /// the remembered place after switching (ux-005 rule 4). `false` = keep the
        /// current play/pause state (rule 3).
        #[serde(default)]
        resume: bool,
    },
    /// The device audio was playing on was unplugged (hot-plug watcher). The webview
    /// pauses and remembers the place; the next Play (or the device's return) resumes
    /// it (ux-005 rules 1, 2, 4). Friendly, id-free.
    DeviceLost {
        /// e.g. "Sony Audio was disconnected — playback paused."
        message: String,
    },
    /// The engine opened (or re-opened) its output on a concrete endpoint; the webview
    /// shows "Playing on …" and knows exactly where audio is (ux-004 A1).
    DeviceOpened {
        /// WASAPI endpoint id actually opened.
        device_id: String,
        /// Friendly name of that endpoint.
        device_name: String,
    },
}

// --- Formatting helpers (shared with the badge builder) --------------------

/// Sample rate in kHz, trimmed: `96000 → "96"`, `44100 → "44.1"`.
fn khz(rate: u32) -> String {
    let k = f64::from(rate) / 1000.0;
    if (k.fract()).abs() < 1e-6 {
        format!("{}", k as u64)
    } else {
        format!("{k:.1}")
    }
}

/// Human DSD label, e.g. `"DSD64"`.
fn dsd_label(rate: DsdRate) -> &'static str {
    match rate {
        DsdRate::Dsd64 => "DSD64",
        DsdRate::Dsd128 => "DSD128",
        DsdRate::Dsd256 => "DSD256",
        DsdRate::Dsd512 => "DSD512",
    }
}

/// Short format description: `"24/96"` for PCM, `"DSD64"` for DSD.
fn spec_desc(spec: &StreamSpec) -> String {
    match spec {
        StreamSpec::Pcm(p) => format!("{}/{}", p.bits_valid, khz(p.rate)),
        StreamSpec::Dsd(d) => dsd_label(d.rate).to_string(),
    }
}

/// The sample rate used for seconds↔frames: the PCM rate, or the raw DSD rate.
fn spec_rate(spec: &StreamSpec) -> u32 {
    match spec {
        StreamSpec::Pcm(p) => p.rate,
        StreamSpec::Dsd(d) => d.rate.hz(),
    }
}

/// Short container name from a path extension, upper-cased (`"FLAC"`).
fn ext_codec(path: &str) -> Option<String> {
    std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_uppercase)
}

/// `SampleFormat` as a short string for the device-caps payload.
fn format_name(f: SampleFormat) -> &'static str {
    match f {
        SampleFormat::S16 => "S16",
        SampleFormat::S24 => "S24",
        SampleFormat::S32 => "S32",
        SampleFormat::F32 => "F32",
    }
}

/// Build the format badge, honouring the EQ stage (ADR-018).
///
/// EQ off: the existing `CODEC src → dev ✓/✗` badge. EQ on: an honest "Processed ·
/// EQ …" badge — `(64-bit float)` for a PCM source, or `DSD64 → PCM 176.4 kHz` when
/// a DSD source was converted to PCM so the EQ could run.
fn eq_badge(
    source: &StreamSpec,
    device: &StreamSpec,
    source_desc: &str,
    device_desc: &str,
    bit_perfect: bool,
    shared: &Shared,
) -> String {
    if shared.eq_enabled.load(Ordering::Relaxed) {
        return match source {
            StreamSpec::Dsd(_) => {
                let dev_khz = match device {
                    StreamSpec::Pcm(p) => khz(p.rate),
                    StreamSpec::Dsd(_) => device_desc.to_string(),
                };
                format!("Processed · EQ · {source_desc} → PCM {dev_khz} kHz")
            }
            StreamSpec::Pcm(_) => "Processed · EQ (64-bit float)".to_string(),
        };
    }
    let mark = if bit_perfect { "✓" } else { "✗" };
    match shared.track_ext.lock().unwrap().clone() {
        Some(c) => format!("{c} {source_desc} → {device_desc} {mark}"),
        None => format!("{source_desc} → {device_desc} {mark}"),
    }
}

/// Convert a frame count to seconds given a sample rate (0 rate → 0.0).
fn frames_to_seconds(frame: u64, rate: u32) -> f64 {
    if rate == 0 {
        0.0
    } else {
        frame as f64 / f64::from(rate)
    }
}

/// Turn one [`EngineEvent`] into its webview payload, updating `shared` with the
/// rate/extension the later `Position`/`Seek` math depends on. Returns whether the
/// signal path should be rebuilt (a format change).
fn to_payload(ev: EngineEvent, shared: &Shared) -> (EnginePayload, bool) {
    let mut signal_path_changed = false;
    let payload = match ev {
        EngineEvent::State(s) => {
            let state = match s {
                PlayState::Playing => "playing",
                PlayState::Paused => "paused",
                PlayState::Stopped => "stopped",
            };
            *shared.last_state.lock().unwrap() = state.to_string();
            if s == PlayState::Playing {
                // Playing again on this engine: an earlier loss is no longer "the
                // current pause" (ux-005 review).
                shared.lost_while_playing.store(false, Ordering::Relaxed);
            }
            if s == PlayState::Stopped {
                shared.last_position_ms.store(0, Ordering::Relaxed);
            }
            EnginePayload::State { state }
        }
        EngineEvent::Position { frame } => {
            let rate = shared.source_rate.load(Ordering::Relaxed);
            let seconds = frames_to_seconds(frame, rate);
            shared.last_position_ms.store((seconds * 1000.0) as u64, Ordering::Relaxed);
            EnginePayload::Position { frame, seconds }
        }
        EngineEvent::DeviceOpened { device_id, device_name } => {
            // Record + show the endpoint audio ACTUALLY plays on (A1). Update the signal
            // path's device label so "Playing on …" tells the truth after any fallback.
            *shared.open_device_id.lock().unwrap() = device_id.clone();
            if !device_name.is_empty() {
                *shared.device_name.lock().unwrap() = device_name.clone();
            }
            signal_path_changed = true;
            EnginePayload::DeviceOpened { device_id, device_name }
        }
        EngineEvent::Track(TrackInfo { track, title, artist, album, duration_frames, spec }) => {
            let rate = spec_rate(&spec);
            shared.source_rate.store(rate, Ordering::Relaxed);
            let source = ext_codec(&track.path);
            *shared.track_ext.lock().unwrap() = source.clone();
            EnginePayload::Track {
                path: track.path,
                title,
                artist,
                album,
                duration_frames,
                duration_seconds: duration_frames.map(|f| frames_to_seconds(f, rate)),
                source,
            }
        }
        EngineEvent::Format { source, device, bit_perfect } => {
            shared.source_rate.store(spec_rate(&source), Ordering::Relaxed);
            let source_desc = spec_desc(&source);
            let device_desc = spec_desc(&device);
            let badge = eq_badge(&source, &device, &source_desc, &device_desc, bit_perfect, shared);
            *shared.last_format.lock().unwrap() = Some(FormatSnapshot {
                source_desc: source_desc.clone(),
                device_desc: device_desc.clone(),
                codec_ext: shared.track_ext.lock().unwrap().clone(),
                source_is_dsd: matches!(source, StreamSpec::Dsd(_)),
                bit_perfect,
            });
            signal_path_changed = true;
            EnginePayload::Format { source_desc, device_desc, bit_perfect, badge }
        }
        // The UI shows the honest, audible-glitch count (idle pause/stop silence does
        // not reach here — the engine fires this only when `counted` rises, ADR-017).
        EngineEvent::Underrun { counted, .. } => EnginePayload::Underrun { count: counted },
        EngineEvent::Meter { peak, rms } => {
            EnginePayload::Meter { peak_l: peak[0], peak_r: peak[1], rms_l: rms[0], rms_r: rms[1] }
        }
        // Keep the friendly, id-free device-error text (fix-ux-001) on main's tuple-returning to_payload.
        EngineEvent::Error(e) => {
            // The render loop's "device lost" (control.rs) — remember it for the watcher
            // (ux-005): the engine is about to report `stopped`, but this was a loss
            // while playing, i.e. "paused because of the unplug".
            // Only a loss WHILE PLAYING counts: the render thread keeps clocking while
            // paused, so unplugging a paused device also reports "device lost" — that
            // must not arm the auto-resume (ux-005 review). control.rs emits this Error
            // before it switches the state to Stopped, so `last_state` is still current.
            if matches!(&e, lyra_core::LyraError::Device(m) if m == "device lost")
                && shared.last_state.lock().unwrap().as_str() == "playing"
            {
                shared.lost_while_playing.store(true, Ordering::Relaxed);
            }
            EnginePayload::Error { message: friendly_error(&e.to_string()) }
        }
    };
    (payload, signal_path_changed)
}

/// Build the signal path from the last format snapshot + the live DSP state, cache
/// it in `shared` and emit it on the signal-path channel. No-op before any format.
fn emit_signal_path(app: &AppHandle, shared: &Shared) {
    let snap = shared.last_format.lock().unwrap().clone();
    let Some(snap) = snap else { return };
    let crossfeed = shared.crossfeed_label.lock().unwrap().clone();
    let rg_source = shared.rg_source.lock().unwrap().clone();
    let rg_source = if rg_source.is_empty() { "none".to_string() } else { rg_source };
    let rg_db = *shared.rg_db.lock().unwrap();
    let mode_label = shared.output_mode_label.lock().unwrap().clone();
    let device_name = shared.device_name.lock().unwrap().clone();
    let ctx = crate::signalpath::BuildCtx {
        source_desc: &snap.source_desc,
        device_desc: &snap.device_desc,
        codec_ext: snap.codec_ext.as_deref(),
        source_is_dsd: snap.source_is_dsd,
        eq_enabled: shared.eq_enabled.load(Ordering::Relaxed),
        crossfeed_label: crossfeed.as_deref(),
        rg_source: &rg_source,
        rg_db,
        output_mode_label: &mode_label,
        device_name: &device_name,
        bit_perfect: snap.bit_perfect,
    };
    let dto = crate::signalpath::build(&ctx);
    *shared.signal_path.lock().unwrap() = Some(dto.clone());
    let _ = app.emit(crate::signalpath::EVENT_CHANNEL, dto);
}

/// Translate low-level errors into user-facing text that never leaks a raw WASAPI
/// endpoint id (e.g. `no Render endpoint with id {0.0.0.0...}`) or a raw OS/Rust I/O
/// message (e.g. `i/o error: Access is denied. (os error 5)` — fix-ux-003 B5). A file
/// that cannot be read gets a plain-language message; anything we do not recognise is
/// returned unchanged (the webview scrubs it again as defence-in-depth).
fn friendly_error(raw: &str) -> String {
    let lower = raw.to_lowercase();
    if lower.contains("endpoint with id") || lower.contains("no render endpoint") {
        "The selected audio device is no longer available.".to_string()
    } else if lower.contains("access is denied") || lower.contains("(os error 5)") || lower.contains("permission denied") {
        "This file can’t be opened (access denied) — skipping to the next track.".to_string()
    } else if lower.contains("is a directory") || lower.contains("(os error 21)") {
        // Defence-in-depth: a folder should never reach playback (fix-ux-003 B4), but if
        // one ever does, show a human message rather than a raw OS error.
        "That’s a folder, not a track — skipping it.".to_string()
    } else if lower.contains("(os error 2)")
        || lower.contains("(os error 3)")
        || lower.contains("no such file")
        || lower.contains("cannot find the")
        || lower.contains("not found")
    {
        "This file is missing or was moved — skipping to the next track.".to_string()
    } else if lower.starts_with("i/o error") || lower.contains("(os error") {
        "This file can’t be played — skipping to the next track.".to_string()
    } else {
        raw.to_string()
    }
}

/// Resolve the configured output device against the devices actually present.
///
/// If a specific saved endpoint is selected but is **not** currently connected, fall
/// back to the system default render device (the Windows default itself is never
/// changed) and return a friendly, id-free message naming the fallback. A `Default`
/// device, a present endpoint, or an enumeration failure all pass through unchanged
/// (let the open attempt proceed and report its own result).
fn resolve_device(dev: &DeviceId, saved_name: &str) -> (DeviceId, Option<String>) {
    let DeviceId::Endpoint(id) = dev else {
        return (dev.clone(), None);
    };
    let sim_absent = crate::devicewatch::sim_is_absent(id);
    match lyra_output::devices() {
        Ok(list) if sim_absent || !list.iter().any(|d| &d.id == id) => {
            // Test seam (real-app harness only): land on a chosen silent endpoint
            // instead of the real Windows default.
            if let Some(fb) = crate::devicewatch::sim_fallback() {
                let dn = list.iter().find(|d| d.id == fb).map(|d| d.name.clone()).unwrap_or_default();
                let saved = if saved_name.is_empty() { "The selected audio device".to_string() } else { saved_name.to_string() };
                return (DeviceId::Endpoint(fb), Some(format!("{saved} isn’t connected — playing on {dn}.")));
            }
            let def_name = list.iter().find(|d| d.is_default).map(|d| d.name.clone());
            let saved = if saved_name.is_empty() { "The selected audio device".to_string() } else { saved_name.to_string() };
            let msg = match def_name {
                Some(dn) => format!("{saved} isn’t connected — playing on {dn}."),
                None => format!("{saved} isn’t connected — playing on the default device."),
            };
            (DeviceId::Default, Some(msg))
        }
        _ => (dev.clone(), None),
    }
}

/// Start the engine with `config`, but first swap a missing saved endpoint for the
/// default device; emit a friendly fallback notice to the webview when that happens.
/// Used by the normal (non-DoP-test) start paths. The DoP test path deliberately does
/// NOT fall back: a DoP stream must never be re-routed to an unverified default DAC.
fn start_resolved(app: &AppHandle, state: &EngineState, mut config: lyra_engine::EngineConfig, saved_name: &str) -> Result<(), String> {
    let (device, notice) = resolve_device(&config.device, saved_name);
    config.device = device;
    start(app, state, config)?;
    if let Some(message) = notice {
        let _ = app.emit(EVENT_CHANNEL, EnginePayload::DeviceFallback { message });
    }
    Ok(())
}

// --- Lifecycle --------------------------------------------------------------

/// Start (or restart) the engine with these output options and begin forwarding
/// its events to the webview. Restarting first tears down any running engine, so
/// two engines never produce sound at once.
fn start(app: &AppHandle, state: &EngineState, config: lyra_engine::EngineConfig) -> Result<(), String> {
    // Tear down an existing engine before opening another device.
    stop(state);

    let eq_enabled = config.eq.enabled;
    let crossfeed_label = crossfeed_preset_label(&config.crossfeed);
    let mode_label = output_mode_label(config.mode).to_string();
    let device_name = device_label(&config.device);
    let (handle, rx) = Engine::new(config).map_err(|e| e.to_string())?;
    let shared = Arc::new(Shared::default());
    static GENERATION: AtomicU64 = AtomicU64::new(0);
    shared.generation.store(GENERATION.fetch_add(1, Ordering::Relaxed) + 1, Ordering::Relaxed);
    shared.eq_enabled.store(eq_enabled, Ordering::Relaxed);
    *shared.crossfeed_label.lock().unwrap() = crossfeed_label;
    *shared.output_mode_label.lock().unwrap() = mode_label;
    *shared.device_name.lock().unwrap() = device_name;
    let thread_shared = Arc::clone(&shared);
    let app = app.clone();
    let event_thread = std::thread::Builder::new()
        .name("lyra-engine-events".into())
        .spawn(move || {
            // `rx.iter()` ends when the engine drops its event sender during
            // shutdown, so this thread exits on its own and joins cleanly.
            for ev in rx.iter() {
                let (payload, signal_path_changed) = to_payload(ev, &thread_shared);
                let _ = app.emit(EVENT_CHANNEL, payload);
                if signal_path_changed {
                    emit_signal_path(&app, &thread_shared);
                }
            }
        })
        .map_err(|e| e.to_string())?;

    *state.0.lock().unwrap() = Some(EngineRuntime { handle: Some(handle), event_thread: Some(event_thread), shared });
    Ok(())
}

/// Start (or restart) the engine with an explicit [`EngineConfig`]. Used by the
/// Test DoP flow (feat-ui-002) to bring the engine up with `force_dop` on the
/// device under test, without going through persisted settings.
pub(crate) fn start_config(app: &AppHandle, state: &EngineState, config: lyra_engine::EngineConfig) -> Result<(), String> {
    start(app, state, config)
}

/// Send one [`EngineCommand`] to the running engine, if any. No-op when stopped.
pub(crate) fn send_to_engine(state: &EngineState, cmd: EngineCommand) {
    let guard = state.0.lock().unwrap();
    if let Some(rt) = guard.as_ref() {
        if let Some(h) = rt.handle.as_ref() {
            h.send(cmd);
        }
    }
}

/// Shut the running engine down and join its event thread. No-op if not running.
fn stop(state: &EngineState) {
    let runtime = state.0.lock().unwrap().take();
    if let Some(mut runtime) = runtime {
        if let Some(handle) = runtime.handle.take() {
            handle.shutdown(); // joins the engine's own threads, releases the device
        }
        if let Some(join) = runtime.event_thread.take() {
            join.join().ok();
        }
    }
}

/// Ensure an engine is running, lazily starting it from persisted settings.
/// Start the engine if it is not running. Returns `true` when it was started now
/// (its queue is then empty).
fn ensure_started(app: &AppHandle, state: &EngineState) -> Result<bool, String> {
    if state.0.lock().unwrap().is_some() {
        return Ok(false);
    }
    let s = settings::load(app);
    start_resolved(app, state, s.to_engine_config(), &s.device_name)?;
    Ok(true)
}

// --- Commands ---------------------------------------------------------------

/// Output options the webview passes to [`engine_start`].
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineConfigDto {
    /// Endpoint id, or empty for the system default.
    pub device_id: String,
    /// `"exclusive" | "shared" | "asio"`.
    pub mode: String,
    /// `"auto" | "dop" | "native" | "pcm"`.
    pub dsd_mode: String,
}

/// Start (or restart) the engine with explicit output options. Non-blocking
/// relative to decode/device I/O (the engine opens its device only on first play).
#[tauri::command]
pub fn engine_start(app: AppHandle, state: State<'_, EngineState>, config: EngineConfigDto) -> Result<(), String> {
    let cfg = settings::engine_config(&config.device_id, &config.mode, &config.dsd_mode);
    // Name the device for the fallback message when we know it (saved settings).
    let s = settings::load(&app);
    let saved_name = if s.device_id == config.device_id { s.device_name } else { String::new() };
    start_resolved(&app, &state, cfg, &saved_name)
}

/// Shut the native engine down and release its device. Call when switching away
/// from the native backend and on app exit.
#[tauri::command]
pub fn engine_shutdown(state: State<'_, EngineState>) {
    stop(&state);
}

/// `true` if the native engine is currently running.
#[tauri::command]
pub fn engine_running(state: State<'_, EngineState>) -> bool {
    state.0.lock().unwrap().is_some()
}

/// A truthful snapshot of the engine: the endpoint audio is ACTUALLY playing on, the
/// transport state and the position (ux-004 A1). Unlike the saved settings, `openDeviceId`
/// is the endpoint the output really opened, so a device switch is provably on the chosen
/// endpoint — the exact thing Hoai's bug got wrong (setting saved, sound on the old device).
#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatusDto {
    /// `true` while an engine is running.
    pub running: bool,
    /// WASAPI id of the endpoint the engine has open (empty if none opened yet).
    pub open_device_id: String,
    /// Friendly name of that endpoint.
    pub open_device_name: String,
    /// `"playing" | "paused" | "stopped"`.
    pub state: String,
    /// Playback position in milliseconds.
    pub position_ms: u64,
}

/// Return [`EngineStatusDto`] — the open endpoint + state + position.
#[tauri::command]
pub fn engine_status(state: State<'_, EngineState>) -> EngineStatusDto {
    let guard = state.0.lock().unwrap();
    let Some(rt) = guard.as_ref() else { return EngineStatusDto::default() };
    let s = &rt.shared;
    // Extract into locals first so the inner mutex guards drop before `guard` does.
    let open_device_id = s.open_device_id.lock().unwrap().clone();
    let open_device_name = s.device_name.lock().unwrap().clone();
    let mut state = s.last_state.lock().unwrap().clone();
    if state.is_empty() {
        state = "stopped".to_string();
    }
    let position_ms = s.last_position_ms.load(Ordering::Relaxed);
    EngineStatusDto { running: true, open_device_id, open_device_name, state, position_ms }
}

/// Send a transport command, lazily starting the engine from persisted settings
/// on the first command. Never blocks on decode or device I/O.
#[tauri::command]
pub fn engine_send(app: AppHandle, state: State<'_, EngineState>, cmd: UiCommand) -> Result<bool, String> {
    // Returns true when the engine had to be (re)started for this command, e.g.
    // after a switch to the foobar2000 backend shut it down. Its queue is then
    // empty, so Play/Next/Prev are NOT forwarded: the webview reloads the queue and
    // plays the intended track instead.
    let fresh = ensure_started(&app, &state)?;
    if fresh && matches!(cmd, UiCommand::Play | UiCommand::Next | UiCommand::Prev) {
        return Ok(true);
    }
    let guard = state.0.lock().unwrap();
    let runtime = guard.as_ref().ok_or("engine not running")?;
    let engine_cmd = match cmd {
        UiCommand::Play => EngineCommand::Play,
        UiCommand::Pause => EngineCommand::Pause,
        UiCommand::Stop => EngineCommand::Stop,
        UiCommand::Next => EngineCommand::Next,
        UiCommand::Prev => EngineCommand::Prev,
        UiCommand::PlayAt { index } => EngineCommand::PlayAt(index),
        UiCommand::Seek { seconds } => {
            let rate = runtime.shared.source_rate.load(Ordering::Relaxed);
            let frame = (seconds.max(0.0) * f64::from(rate)).round() as u64;
            EngineCommand::Seek(frame)
        }
        UiCommand::SetQueue { paths } => {
            EngineCommand::SetQueue(paths.into_iter().map(TrackRef::file).collect())
        }
    };
    if let Some(handle) = runtime.handle.as_ref() {
        handle.send(engine_cmd);
    }
    Ok(fresh)
}

// --- Device enumeration -----------------------------------------------------

/// One probed exclusive-mode format, for the device-caps payload.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatDto {
    /// Sample rate in Hz.
    pub rate: u32,
    /// Container word, `"S16" | "S24" | "S32" | "F32"`.
    pub format: &'static str,
    /// Valid bits advertised to the driver.
    pub valid_bits: u8,
}

impl From<&ExclusiveFormat> for FormatDto {
    fn from(f: &ExclusiveFormat) -> Self {
        Self { rate: f.rate, format: format_name(f.format), valid_bits: f.valid_bits }
    }
}

/// A render endpoint with its exclusive-mode capabilities, for the settings UI.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDto {
    /// Stable WASAPI endpoint id (empty-safe: pass back as `device_id`).
    pub id: String,
    /// Human-readable name.
    pub name: String,
    /// `true` if this is the current default render endpoint.
    pub is_default: bool,
    /// Exclusive-mode formats the device accepted on the probe grid. Empty when
    /// probing failed for this device.
    pub exclusive_formats: Vec<FormatDto>,
    /// Marked DoP-capable (never assumed for unknown devices, ADR-009).
    pub dop_capable: bool,
    /// Native DSD rates over ASIO, e.g. `["DSD64", "DSD128"]` (empty without an
    /// ASIO driver).
    pub native_dsd_rates: Vec<&'static str>,
}

/// Enumerate render endpoints and probe each for its exclusive-mode caps.
///
/// Probing calls `IsFormatSupported` (no stream is opened for playback); a device
/// that fails to probe is still returned with empty `exclusive_formats`.
#[tauri::command]
pub fn devices() -> Result<Vec<DeviceDto>, String> {
    let infos = lyra_output::devices().map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(infos.len());
    for info in infos {
        let probe = lyra_output::probe(&DeviceId::Endpoint(info.id.clone())).ok();
        let (exclusive_formats, dop_capable, native_dsd_rates) = match probe {
            Some(p) => (
                p.exclusive_formats.iter().map(FormatDto::from).collect(),
                p.dop_capable,
                p.native_dsd_rates.iter().map(|r| dsd_label(*r)).collect(),
            ),
            None => (Vec::new(), false, Vec::new()),
        };
        out.push(DeviceDto {
            id: info.id,
            name: info.name,
            is_default: info.is_default,
            exclusive_formats,
            dop_capable,
            native_dsd_rates,
        });
    }
    Ok(out)
}

/// Apply an EQ config to the running engine live (ADR-018): update the badge flag
/// and push a `SetEq` command. No-op if the engine is not running (the next lazy
/// start reads the persisted config). Called by the `eq_set` command.
pub fn apply_eq(state: &EngineState, enabled: bool, config: EqConfig) {
    let guard = state.0.lock().unwrap();
    if let Some(rt) = guard.as_ref() {
        rt.shared.eq_enabled.store(enabled, Ordering::Relaxed);
        if let Some(handle) = rt.handle.as_ref() {
            handle.send(EngineCommand::SetEq(config));
        }
    }
}

/// Apply a crossfeed config to the running engine live (ADR-020): update the
/// signal-path label and push a `SetCrossfeed` command. No-op if not running.
pub fn apply_crossfeed(state: &EngineState, config: lyra_core::CrossfeedConfig) {
    let guard = state.0.lock().unwrap();
    if let Some(rt) = guard.as_ref() {
        *rt.shared.crossfeed_label.lock().unwrap() = crossfeed_preset_label(&config);
        if let Some(handle) = rt.handle.as_ref() {
            handle.send(EngineCommand::SetCrossfeed(config));
        }
    }
}

/// Apply a ReplayGain decision to the running engine live (ADR-021): record the
/// source/dB for the signal path, push the **digital** gain to the engine
/// (`SetGain`; 0 dB for the device-volume / off paths), and refresh the signal path.
/// No-op if the engine is not running.
pub fn apply_replaygain(app: &AppHandle, state: &EngineState, source: &str, gain_db: f64, digital_db: f64) {
    let guard = state.0.lock().unwrap();
    if let Some(rt) = guard.as_ref() {
        *rt.shared.rg_source.lock().unwrap() = source.to_string();
        *rt.shared.rg_db.lock().unwrap() = gain_db;
        if let Some(handle) = rt.handle.as_ref() {
            handle.send(EngineCommand::SetGain(digital_db));
        }
        // The digital path triggers a Format event that refreshes the path; the
        // device-volume / off paths do not, so refresh here too (cheap, idempotent).
        emit_signal_path(app, &rt.shared);
    }
}

/// The current cached signal path, if any.
#[must_use]
pub fn current_signal_path(state: &EngineState) -> Option<crate::signalpath::SignalPathDto> {
    let guard = state.0.lock().unwrap();
    guard.as_ref().and_then(|rt| rt.shared.signal_path.lock().unwrap().clone())
}

/// The crossfeed preset label for the signal path (`Some("Natural")` when on).
fn crossfeed_preset_label(config: &lyra_core::CrossfeedConfig) -> Option<String> {
    if !config.enabled {
        return None;
    }
    let label = match config.preset {
        lyra_core::CrossfeedPreset::Natural => "Natural",
        lyra_core::CrossfeedPreset::Classic => "Classic",
        lyra_core::CrossfeedPreset::Strong => "Strong",
        lyra_core::CrossfeedPreset::Custom => "Custom",
    };
    Some(label.to_string())
}

/// A human output-mode label for the signal path.
fn output_mode_label(mode: lyra_core::OutputMode) -> &'static str {
    match mode {
        lyra_core::OutputMode::WasapiExclusive => "WASAPI exclusive",
        lyra_core::OutputMode::WasapiShared => "WASAPI shared",
        lyra_core::OutputMode::Asio { .. } => "ASIO",
    }
}

/// A device label for the signal path from the configured device id.
fn device_label(device: &DeviceId) -> String {
    match device {
        DeviceId::Default => "System default".to_string(),
        DeviceId::Endpoint(id) => id.clone(),
    }
}

/// Shut the engine down from the app-exit hook (takes an [`AppHandle`] so it can
/// reach the managed state without a command context).
pub fn shutdown_on_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<EngineState>() {
        stop(&state);
    }
}

#[cfg(test)]
mod payload_field_names {
    use super::EnginePayload;

    // The webview reads camelCase field names (durationSeconds, bitPerfect, ...).
    // Regression test for the 1.0.0 bug where they went out as snake_case, so the
    // track length showed 0:00 and the seek bar stayed disabled.
    #[test]
    fn struct_variant_fields_are_camel_case() {
        let track = EnginePayload::Track {
            path: "a.dff".into(),
            title: None,
            artist: None,
            album: None,
            duration_frames: Some(994_049_280),
            duration_seconds: Some(352.2),
            source: Some("DFF".into()),
        };
        let j = serde_json::to_value(&track).unwrap();
        assert_eq!(j["kind"], "track");
        assert_eq!(j["durationSeconds"], 352.2);
        assert_eq!(j["durationFrames"], 994_049_280u64);
        assert!(j.get("duration_seconds").is_none());

        let fmt = EnginePayload::Format { source_desc: "DSD64".into(), device_desc: "24/176.4".into(), bit_perfect: false, badge: "b".into() };
        let j = serde_json::to_value(&fmt).unwrap();
        assert_eq!(j["bitPerfect"], false);
        assert_eq!(j["sourceDesc"], "DSD64");
    }
}

#[cfg(test)]
mod device_fallback {
    use super::{friendly_error, resolve_device, EnginePayload};
    use lyra_output::DeviceId;

    #[test]
    fn raw_endpoint_ids_never_reach_the_user() {
        // The exact shape Hoai saw in the toast must be scrubbed to friendly text.
        let raw = "device error: no Render endpoint with id {0.0.0.00000000}.{f9acaf4a-1234}";
        let friendly = friendly_error(raw);
        assert!(!friendly.contains("0.0.0"), "endpoint id leaked: {friendly}");
        assert!(!friendly.contains('{'), "raw id braces leaked: {friendly}");
        assert_eq!(friendly, "The selected audio device is no longer available.");
    }

    #[test]
    fn non_device_errors_pass_through() {
        let raw = "unsupported format: DSD output (DoP / native) is a P5 feature";
        assert_eq!(friendly_error(raw), raw);
    }

    #[test]
    fn raw_os_io_errors_never_reach_the_user() {
        // The exact shape Hoai saw for the folder item (fix-ux-003 B5).
        let raw = "i/o error: Access is denied. (os error 5)";
        let friendly = friendly_error(raw);
        assert!(!friendly.contains("os error"), "raw OS error leaked: {friendly}");
        assert!(!friendly.to_lowercase().contains("i/o"), "raw i/o text leaked: {friendly}");
        assert!(friendly.to_lowercase().contains("skip"), "tells the user it skips: {friendly}");

        // A missing file is humanised too.
        let missing = friendly_error("i/o error: The system cannot find the file specified. (os error 2)");
        assert!(!missing.contains("os error"), "leaked: {missing}");
        assert!(missing.to_lowercase().contains("missing") || missing.to_lowercase().contains("moved"));

        // A generic decode/IO error still gets a human message, no raw tail.
        let generic = friendly_error("i/o error: unexpected end of stream");
        assert!(!generic.to_lowercase().starts_with("i/o"), "leaked raw prefix: {generic}");
    }

    #[test]
    fn default_device_is_never_overridden() {
        // Default resolves without enumerating (no COM call) and never falls back.
        let (dev, notice) = resolve_device(&DeviceId::Default, "");
        assert!(matches!(dev, DeviceId::Default));
        assert!(notice.is_none());
    }

    #[test]
    fn device_lost_only_counts_while_playing() {
        use super::{to_payload, Shared};
        use lyra_core::{EngineEvent, PlayState};
        use std::sync::atomic::Ordering;
        // ux-005 review: the render thread keeps clocking while paused, so a paused
        // device can also report "device lost" — that must not arm the auto-resume.
        let lost = || EngineEvent::Error(lyra_core::LyraError::Device("device lost".into()));
        let shared = Shared::default();
        *shared.last_state.lock().unwrap() = "paused".into();
        let _ = to_payload(lost(), &shared);
        assert!(!shared.lost_while_playing.load(Ordering::Relaxed), "paused: not a loss while playing");
        *shared.last_state.lock().unwrap() = "playing".into();
        let _ = to_payload(lost(), &shared);
        assert!(shared.lost_while_playing.load(Ordering::Relaxed), "playing: a loss while playing");
        // Playing again on this engine clears it.
        let _ = to_payload(EngineEvent::State(PlayState::Playing), &shared);
        assert!(!shared.lost_while_playing.load(Ordering::Relaxed));
        // Any other device error never sets it.
        *shared.last_state.lock().unwrap() = "playing".into();
        let _ = to_payload(EngineEvent::Error(lyra_core::LyraError::Device("device accepts no exclusive container".into())), &shared);
        assert!(!shared.lost_while_playing.load(Ordering::Relaxed));
    }

    #[test]
    fn fallback_payload_tag_is_camel_case() {
        let p = EnginePayload::DeviceFallback { message: "x isn’t connected — playing on y.".into() };
        let j = serde_json::to_value(&p).unwrap();
        assert_eq!(j["kind"], "deviceFallback");
        assert_eq!(j["message"], "x isn’t connected — playing on y.");
    }
}