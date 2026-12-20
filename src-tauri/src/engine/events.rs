use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;

use lyra_core::{DsdRate, EngineEvent, PlayState, SampleFormat, StreamSpec, TrackInfo};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

/// The event channel the webview listens on for engine events.
pub const EVENT_CHANNEL: &str = "engine://event";

/// Shared, cheaply-cloneable context the event thread and the command handlers
/// both touch: the last known source sample rate (for seconds↔frames) and the
/// current track's container extension (for the format badge).
#[derive(Default)]
pub(super) struct Shared {
    pub(super) source_rate: AtomicU32,
    pub(super) track_ext: Mutex<Option<String>>,
    /// Whether the EQ stage is enabled, mirrored here so the event thread can build
    /// the "Processed · EQ …" badge. Set at engine start and by [`super::apply_eq`].
    pub(super) eq_enabled: AtomicBool,
    /// Crossfeed preset label when on (`"Natural"`), or `None` when off (ADR-020).
    pub(super) crossfeed_label: Mutex<Option<String>>,
    /// ReplayGain application for the signal path: `""`/`"none"`, `"deviceVolume"` or
    /// `"digital"`, and its dB (ADR-021).
    pub(super) rg_source: Mutex<String>,
    pub(super) rg_db: Mutex<f64>,
    /// Output mode + device labels for the signal path, set at engine start.
    pub(super) output_mode_label: Mutex<String>,
    /// `true` when the output opened in WASAPI **shared** mode — the Windows mixer
    /// owns the samples (float mix, possible resample to the device mix format,
    /// system volume), so the output stage can never be bit-perfect (ux-006 #1b).
    /// Set at engine start from the configured mode.
    pub(super) output_shared: AtomicBool,
    /// Friendly name of the device shown in the signal path. Set at start to the
    /// configured device, then overwritten on `DeviceOpened` with the endpoint actually
    /// opened — so "Playing on …" tells the truth even after a fallback (ux-004 A1).
    pub(super) device_name: Mutex<String>,
    /// WASAPI id of the endpoint the engine actually has open (A1); for `engine_status`.
    pub(super) open_device_id: Mutex<String>,
    /// Latest transport state + position, cached from the event stream so `engine_status`
    /// can return one truthful snapshot (open device + state + position) for the UI/tests.
    pub(super) last_state: Mutex<String>,
    pub(super) last_position_ms: AtomicU64,
    /// The last format seen (for rebuilding the signal path on a DSP change).
    pub(super) last_format: Mutex<Option<FormatSnapshot>>,
    /// The current signal path (cached for `signal_path_get`).
    pub(super) signal_path: Mutex<Option<crate::signalpath::SignalPathDto>>,
}

/// A snapshot of the last `Format` event, used to rebuild the signal path when a DSP
/// stage changes without a new track.
#[derive(Clone)]
pub(super) struct FormatSnapshot {
    pub(super) source_desc: String,
    pub(super) device_desc: String,
    pub(super) codec_ext: Option<String>,
    pub(super) source_is_dsd: bool,
    pub(super) bit_perfect: bool,
}

// --- Transport commands from the webview -----------------------------------

/// A transport command from the webview, mirroring [`lyra_core::EngineCommand`].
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
    /// [`lyra_core::TrackRef`]).
    SetQueue {
        /// Source file paths, in queue order.
        paths: Vec<String>,
    },
    /// Apply edits to the playing playlist, retaining the loaded track if possible.
    UpdateQueue {
        /// Updated file paths in queue order.
        paths: Vec<String>,
    },
    /// Replace the play queue order/loops without interrupting active playback.
    SyncQueueOrder {
        /// Ordered file paths.
        paths: Vec<String>,
        /// Parallel loop counts (`1..=99`).
        loops: Vec<u32>,
        /// New 0-based index of the currently active track, if any.
        #[serde(default)]
        current_index: Option<usize>,
    },
    /// Set per-item loop counts (`1..=99`) parallel to the active queue.
    SetQueueLoops {
        /// Total play counts per queue item.
        loops: Vec<u32>,
    },
    /// Update one track's loop count (`1..=99`) live.
    SetTrackLoop {
        /// Zero-based playlist/queue item index.
        index: usize,
        /// Total play count before advancing.
        loops: u32,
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
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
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
    /// Current loop pass (`1..=total`) for the active queue item.
    LoopPass {
        /// Zero-based source queue item index.
        index: usize,
        /// Current 1-based repetition pass.
        pass: u32,
        /// Total configured plays for this item.
        total: u32,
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
    /// The output device was unplugged / disabled DURING playback (hot-plug watcher).
    /// Per Hoai's decision (ux-005 #4 case 1) the UI PAUSES, keeping position, so
    /// plugging the device back resumes from the same spot (case 4). Distinct from
    /// [`Self::DeviceFallback`] (a start-time fallback that keeps playing on the default).
    DeviceLost {
        /// Friendly message, e.g. "Sony Audio was disconnected — playback paused."
        message: String,
    },
    /// The saved output device became available again (hot-plug watcher). The webview
    /// switches playback back to it. The Windows default is **not** changed.
    DeviceReturned {
        /// Friendly message, e.g. "Sony Audio is back — switching to it."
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
pub(super) fn dsd_label(rate: DsdRate) -> &'static str {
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
pub(super) fn format_name(f: SampleFormat) -> &'static str {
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
pub(super) fn to_payload(ev: EngineEvent, shared: &Shared) -> (EnginePayload, bool) {
    let mut signal_path_changed = false;
    let payload = match ev {
        EngineEvent::State(s) => {
            let state = match s {
                PlayState::Playing => "playing",
                PlayState::Paused => "paused",
                PlayState::Stopped => "stopped",
            };
            *shared.last_state.lock().unwrap() = state.to_string();
            if s == PlayState::Stopped {
                shared.last_position_ms.store(0, Ordering::Relaxed);
            }
            EnginePayload::State { state }
        }
        EngineEvent::Position { frame } => {
            let rate = shared.source_rate.load(Ordering::Relaxed);
            let seconds = frames_to_seconds(frame, rate);
            shared
                .last_position_ms
                .store((seconds * 1000.0) as u64, Ordering::Relaxed);
            EnginePayload::Position { frame, seconds }
        }
        EngineEvent::DeviceOpened {
            device_id,
            device_name,
        } => {
            // Record + show the endpoint audio ACTUALLY plays on (A1). Update the signal
            // path's device label so "Playing on …" tells the truth after any fallback.
            *shared.open_device_id.lock().unwrap() = device_id.clone();
            if !device_name.is_empty() {
                *shared.device_name.lock().unwrap() = device_name.clone();
            }
            signal_path_changed = true;
            EnginePayload::DeviceOpened {
                device_id,
                device_name,
            }
        }
        EngineEvent::Track(TrackInfo {
            track,
            title,
            artist,
            album,
            duration_frames,
            spec,
        }) => {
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
        EngineEvent::LoopPass { index, pass, total } => {
            EnginePayload::LoopPass { index, pass, total }
        }
        EngineEvent::Format {
            source,
            device,
            bit_perfect,
        } => {
            shared
                .source_rate
                .store(spec_rate(&source), Ordering::Relaxed);
            let source_desc = spec_desc(&source);
            let device_desc = spec_desc(&device);
            let badge = eq_badge(
                &source,
                &device,
                &source_desc,
                &device_desc,
                bit_perfect,
                shared,
            );
            *shared.last_format.lock().unwrap() = Some(FormatSnapshot {
                source_desc: source_desc.clone(),
                device_desc: device_desc.clone(),
                codec_ext: shared.track_ext.lock().unwrap().clone(),
                source_is_dsd: matches!(source, StreamSpec::Dsd(_)),
                bit_perfect,
            });
            signal_path_changed = true;
            EnginePayload::Format {
                source_desc,
                device_desc,
                bit_perfect,
                badge,
            }
        }
        // The UI shows the honest, audible-glitch count (idle pause/stop silence does
        // not reach here — the engine fires this only when `counted` rises, ADR-017).
        EngineEvent::Underrun { counted, .. } => EnginePayload::Underrun { count: counted },
        EngineEvent::Meter { peak, rms } => EnginePayload::Meter {
            peak_l: peak[0],
            peak_r: peak[1],
            rms_l: rms[0],
            rms_r: rms[1],
        },
        // Keep the friendly, id-free device-error text (fix-ux-001) on main's tuple-returning to_payload.
        EngineEvent::Error(e) => EnginePayload::Error {
            message: friendly_error(&e.to_string()),
        },
    };
    (payload, signal_path_changed)
}

/// Build the signal path from the last format snapshot + the live DSP state, cache
/// it in `shared` and emit it on the signal-path channel. No-op before any format.
pub(super) fn emit_signal_path(app: &AppHandle, shared: &Shared) {
    if let Some(dto) = refresh_signal_path(shared) {
        let _ = app.emit(crate::signalpath::EVENT_CHANNEL, dto);
    }
}

/// Body of [`emit_signal_path`]: build the path, cache it in `shared` and return it
/// for the emit. `None` before any format.
fn refresh_signal_path(shared: &Shared) -> Option<crate::signalpath::SignalPathDto> {
    let snap = shared.last_format.lock().unwrap().clone();
    let snap = snap?;
    let crossfeed = shared.crossfeed_label.lock().unwrap().clone();
    let rg_source = shared.rg_source.lock().unwrap().clone();
    let rg_source = if rg_source.is_empty() {
        "none".to_string()
    } else {
        rg_source
    };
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
        output_shared: shared.output_shared.load(Ordering::Relaxed),
        device_name: &device_name,
        bit_perfect: snap.bit_perfect,
    };
    let dto = crate::signalpath::build(&ctx);
    *shared.signal_path.lock().unwrap() = Some(dto.clone());
    Some(dto)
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
    } else if lower.contains("access is denied")
        || lower.contains("(os error 5)")
        || lower.contains("permission denied")
    {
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

#[cfg(test)]
mod payload_field_names {
    use lyra_output::DeviceId;

    use crate::engine::{apply_resolved_device, restart_settings, EngineConfigDto};

    use super::{friendly_error, EnginePayload};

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

        let fmt = EnginePayload::Format {
            source_desc: "DSD64".into(),
            device_desc: "24/176.4".into(),
            bit_perfect: false,
            badge: "b".into(),
        };
        let j = serde_json::to_value(&fmt).unwrap();
        assert_eq!(j["bitPerfect"], false);
        assert_eq!(j["sourceDesc"], "DSD64");
    }

    #[test]
    fn restart_keeps_eq_and_uses_destination_device_preferences() {
        let mut saved = crate::settings::AppSettings::default();
        saved.eq.enabled = true;
        saved
            .crossfeed_devices
            .entry("dac".into())
            .or_default()
            .enabled = true;
        saved.dsd_devices.insert(
            "dac".into(),
            crate::settings::DsdDevicePref {
                delivery: "dop".into(),
                dop_tested: true,
                signature: "tested".into(),
            },
        );
        let config = restart_settings(
            saved,
            EngineConfigDto {
                device_id: "dac".into(),
                mode: "exclusive".into(),
                dsd_mode: "auto".into(),
            },
        )
        .to_engine_config();
        assert!(config.eq.enabled && config.crossfeed.enabled);
        assert!(config.force_dop && !config.force_pcm);
    }

    #[test]
    fn dop_permission_stays_on_the_tested_endpoint() {
        let dac = DeviceId::Endpoint("tested".into());
        for fallback in [DeviceId::Default, DeviceId::Endpoint("other".into())] {
            let mut config = lyra_engine::EngineConfig {
                device: dac.clone(),
                force_dop: true,
                ..Default::default()
            };
            apply_resolved_device(&mut config, dac.clone());
            assert!(config.force_dop && !config.force_pcm);
            apply_resolved_device(&mut config, fallback.clone());
            assert_eq!(config.device, fallback);
            assert!(config.force_pcm && !config.force_dop);
        }
    }

    #[test]
    fn raw_endpoint_ids_never_reach_the_user() {
        // The exact shape Hoai saw in the toast must be scrubbed to friendly text.
        let raw = "device error: no Render endpoint with id {0.0.0.00000000}.{f9acaf4a-1234}";
        let friendly = friendly_error(raw);
        assert!(
            !friendly.contains("0.0.0"),
            "endpoint id leaked: {friendly}"
        );
        assert!(!friendly.contains('{'), "raw id braces leaked: {friendly}");
        assert_eq!(
            friendly,
            "The selected audio device is no longer available."
        );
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
        assert!(
            !friendly.contains("os error"),
            "raw OS error leaked: {friendly}"
        );
        assert!(
            !friendly.to_lowercase().contains("i/o"),
            "raw i/o text leaked: {friendly}"
        );
        assert!(
            friendly.to_lowercase().contains("skip"),
            "tells the user it skips: {friendly}"
        );

        // A missing file is humanised too.
        let missing =
            friendly_error("i/o error: The system cannot find the file specified. (os error 2)");
        assert!(!missing.contains("os error"), "leaked: {missing}");
        assert!(
            missing.to_lowercase().contains("missing") || missing.to_lowercase().contains("moved")
        );

        // A generic decode/IO error still gets a human message, no raw tail.
        let generic = friendly_error("i/o error: unexpected end of stream");
        assert!(
            !generic.to_lowercase().starts_with("i/o"),
            "leaked raw prefix: {generic}"
        );
    }

    #[test]
    fn fallback_payload_tag_is_camel_case() {
        let p = EnginePayload::DeviceFallback {
            message: "x isn’t connected — playing on y.".into(),
        };
        let j = serde_json::to_value(&p).unwrap();
        assert_eq!(j["kind"], "deviceFallback");
        assert_eq!(j["message"], "x isn’t connected — playing on y.");
    }

    #[test]
    fn device_lost_payload_tag_is_camel_case() {
        // ux-005 #4: the pause-on-unplug event the webview listens for as `deviceLost`.
        let p = EnginePayload::DeviceLost {
            message: "Sony Audio was disconnected — playback paused.".into(),
        };
        let j = serde_json::to_value(&p).unwrap();
        assert_eq!(j["kind"], "deviceLost");
        assert_eq!(
            j["message"],
            "Sony Audio was disconnected — playback paused."
        );
    }

    #[test]
    fn to_payload_and_format_helpers_cover_all_variants() {
        use super::{dsd_label, format_name, frames_to_seconds, khz, to_payload, Shared};
        use lyra_core::{
            DsdRate, DsdSpec, EngineEvent, LyraError, PcmSpec, PlayState, SampleFormat, StreamSpec,
            TrackInfo, TrackRef,
        };
        use std::sync::atomic::Ordering;

        assert_eq!(khz(44_100), "44.1");
        assert_eq!(khz(96_000), "96");
        assert_eq!(dsd_label(DsdRate::Dsd64), "DSD64");
        assert_eq!(dsd_label(DsdRate::Dsd128), "DSD128");
        assert_eq!(dsd_label(DsdRate::Dsd256), "DSD256");
        assert_eq!(dsd_label(DsdRate::Dsd512), "DSD512");
        assert_eq!(format_name(SampleFormat::S16), "S16");
        assert_eq!(format_name(SampleFormat::S24), "S24");
        assert_eq!(format_name(SampleFormat::S32), "S32");
        assert_eq!(format_name(SampleFormat::F32), "F32");
        assert_eq!(frames_to_seconds(48_000, 0), 0.0);
        assert_eq!(frames_to_seconds(96_000, 48_000), 2.0);

        let shared = Shared::default();
        let (p, changed) = to_payload(EngineEvent::State(PlayState::Playing), &shared);
        assert!(!changed);
        assert!(matches!(p, EnginePayload::State { state: "playing" }));
        let _ = to_payload(EngineEvent::State(PlayState::Paused), &shared);
        assert_eq!(*shared.last_state.lock().unwrap(), "paused");

        let pcm = StreamSpec::Pcm(PcmSpec {
            rate: 96_000,
            channels: 2,
            bits_valid: 24,
            format: SampleFormat::S24,
        });
        let dsd = StreamSpec::Dsd(DsdSpec {
            rate: DsdRate::Dsd64,
            channels: 2,
            msb_first: false,
        });

        let (tr, changed) = to_payload(
            EngineEvent::Track(TrackInfo {
                track: TrackRef::file("music/song.flac"),
                title: Some("Song".into()),
                artist: Some("Artist".into()),
                album: Some("Album".into()),
                duration_frames: Some(192_000),
                spec: pcm,
            }),
            &shared,
        );
        assert!(!changed);
        assert!(
            matches!(tr, EnginePayload::Track { duration_seconds: Some(s), source: Some(ref src), .. } if (s - 2.0).abs() < 1e-9 && src == "FLAC")
        );

        let (pos, _) = to_payload(EngineEvent::Position { frame: 96_000 }, &shared);
        assert!(
            matches!(pos, EnginePayload::Position { frame: 96_000, seconds } if (seconds - 1.0).abs() < 1e-9)
        );
        assert_eq!(shared.last_position_ms.load(Ordering::Relaxed), 1000);

        let (opened, changed) = to_payload(
            EngineEvent::DeviceOpened {
                device_id: "ep-1".into(),
                device_name: "USB DAC".into(),
            },
            &shared,
        );
        assert!(changed);
        assert!(
            matches!(opened, EnginePayload::DeviceOpened { ref device_id, ref device_name } if device_id == "ep-1" && device_name == "USB DAC")
        );
        assert_eq!(*shared.device_name.lock().unwrap(), "USB DAC");

        let (lp, _) = to_payload(
            EngineEvent::LoopPass {
                index: 1,
                pass: 2,
                total: 3,
            },
            &shared,
        );
        assert!(matches!(
            lp,
            EnginePayload::LoopPass {
                index: 1,
                pass: 2,
                total: 3
            }
        ));

        // Format badge: EQ off with ext, EQ off without ext, EQ on PCM, EQ on DSD->PCM.
        let (f1, changed) = to_payload(
            EngineEvent::Format {
                source: pcm,
                device: pcm,
                bit_perfect: true,
            },
            &shared,
        );
        assert!(changed);
        assert!(
            matches!(f1, EnginePayload::Format { ref badge, bit_perfect: true, .. } if badge == "FLAC 24/96 → 24/96 ✓")
        );

        *shared.track_ext.lock().unwrap() = None;
        let (f2, _) = to_payload(
            EngineEvent::Format {
                source: pcm,
                device: pcm,
                bit_perfect: false,
            },
            &shared,
        );
        assert!(
            matches!(f2, EnginePayload::Format { ref badge, bit_perfect: false, .. } if badge == "24/96 → 24/96 ✗")
        );

        shared.eq_enabled.store(true, Ordering::Relaxed);
        let (f3, _) = to_payload(
            EngineEvent::Format {
                source: pcm,
                device: pcm,
                bit_perfect: false,
            },
            &shared,
        );
        assert!(
            matches!(f3, EnginePayload::Format { ref badge, .. } if badge == "Processed · EQ (64-bit float)")
        );

        let pcm_dop = StreamSpec::Pcm(PcmSpec {
            rate: 176_400,
            channels: 2,
            bits_valid: 24,
            format: SampleFormat::S32,
        });
        let (f4, _) = to_payload(
            EngineEvent::Format {
                source: dsd,
                device: pcm_dop,
                bit_perfect: false,
            },
            &shared,
        );
        assert!(
            matches!(f4, EnginePayload::Format { ref badge, .. } if badge == "Processed · EQ · DSD64 → PCM 176.4 kHz")
        );
        let (f5, _) = to_payload(
            EngineEvent::Format {
                source: dsd,
                device: dsd,
                bit_perfect: false,
            },
            &shared,
        );
        assert!(matches!(f5, EnginePayload::Format { ref badge, .. } if badge.contains("DSD64")));

        let (ur, _) = to_payload(
            EngineEvent::Underrun {
                raw: 5,
                counted: 2,
                suppressed: 3,
            },
            &shared,
        );
        assert!(matches!(ur, EnginePayload::Underrun { count: 2 }));
        let (mt, _) = to_payload(
            EngineEvent::Meter {
                peak: [0.5, 0.25],
                rms: [0.1, 0.2],
            },
            &shared,
        );
        assert!(
            matches!(mt, EnginePayload::Meter { peak_l, peak_r, rms_l, rms_r } if peak_l == 0.5 && peak_r == 0.25 && rms_l == 0.1 && rms_r == 0.2)
        );
        let (er, _) = to_payload(
            EngineEvent::Error(LyraError::Io("is a directory (os error 21)".into())),
            &shared,
        );
        assert!(matches!(er, EnginePayload::Error { ref message } if message.contains("folder")));

        let _ = to_payload(EngineEvent::State(PlayState::Stopped), &shared);
        assert_eq!(shared.last_position_ms.load(Ordering::Relaxed), 0);

        assert!(friendly_error("is a directory (os error 21)").contains("folder"));
        assert!(friendly_error("cannot find the path specified").contains("missing"));
        assert!(friendly_error("boom (os error 99)").contains("can’t be played"));
    }

    #[test]
    fn signal_path_is_built_from_shared_state_and_cached() {
        use super::{refresh_signal_path, FormatSnapshot, Shared};
        use std::sync::atomic::Ordering;
        let shared = Shared::default();
        assert!(
            refresh_signal_path(&shared).is_none(),
            "no format yet: nothing to build"
        );
        assert!(shared.signal_path.lock().unwrap().is_none());

        *shared.last_format.lock().unwrap() = Some(FormatSnapshot {
            source_desc: "FLAC 16/44.1".into(),
            device_desc: "S16 44.1 kHz".into(),
            codec_ext: Some("flac".into()),
            source_is_dsd: false,
            bit_perfect: true,
        });
        *shared.device_name.lock().unwrap() = "Desk DAC".into();
        *shared.output_mode_label.lock().unwrap() = "WASAPI exclusive".into();
        let clean = refresh_signal_path(&shared).unwrap();
        assert!(clean.bit_perfect);
        assert!(clean
            .stages
            .iter()
            .any(|s| s.detail.as_deref() == Some("Desk DAC")));
        assert_eq!(
            shared
                .signal_path
                .lock()
                .unwrap()
                .as_ref()
                .map(|p| p.bit_perfect),
            Some(true)
        );

        let detail = |p: &crate::signalpath::SignalPathDto, name: &str| {
            p.stages
                .iter()
                .find(|s| s.name == name)
                .and_then(|s| s.detail.clone())
        };
        assert_eq!(detail(&clean, "EQ").as_deref(), Some("off"));
        assert_eq!(
            detail(&clean, "Output").as_deref(),
            Some("WASAPI exclusive · no dither")
        );

        // Live DSP state is read from `shared` on every refresh.
        shared.eq_enabled.store(true, Ordering::Relaxed);
        let eq = refresh_signal_path(&shared).unwrap();
        assert_eq!(detail(&eq, "EQ").as_deref(), Some("active"));
        // Shared mode: the Windows mixer owns the samples, never bit-perfect.
        shared.output_shared.store(true, Ordering::Relaxed);
        *shared.output_mode_label.lock().unwrap() = "WASAPI shared".into();
        let mixed = refresh_signal_path(&shared).unwrap();
        assert!(!mixed.bit_perfect);
        assert_eq!(
            detail(&mixed, "Output").as_deref(),
            Some("WASAPI shared · Windows mixer")
        );
        assert_eq!(
            shared
                .signal_path
                .lock()
                .unwrap()
                .as_ref()
                .map(|p| p.bit_perfect),
            Some(false)
        );
    }
}
