//! Native lyra-engine control surface for the webview (P4.1).
//!
//! The React `NativeBackend` (P4.3) drives the native engine entirely through the
//! commands here plus one event stream:
//!
//! * [`engine_start`] / [`engine_send`] / [`engine_shutdown`] — lifecycle and
//!   transport. One [`Engine`] is created lazily and kept in Tauri state; sending
//!   a command before an explicit start lazily starts it from persisted settings.
//! * [`devices`] — enumerate render endpoints with their exclusive-mode caps.
//! * Event stream — every [`EngineEvent`] is forwarded to the webview on the
//!   `engine://event` channel as a serde-tagged [`EnginePayload`].
//!
//! # Units
//! Positions and durations travel to the webview as both source **frames** and
//! derived **seconds**. `Seek` is accepted from the webview in **seconds** and
//! converted to a source frame here using the last sample rate seen on a `Track`
//! or `Format` event (so the webview never needs the source spec to seek).

mod devices;
mod events;

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use lyra_core::{EngineCommand, EqConfig, TrackRef};
use lyra_engine::Engine;
use lyra_output::DeviceId;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::settings;

use devices::{device_label, list_devices, resolve_device, DeviceDto};
use events::{emit_signal_path, to_payload, Shared};

pub use events::{EnginePayload, UiCommand, EVENT_CHANNEL};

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
    /// `true` when an engine is currently running. Used by the device watcher.
    #[must_use]
    pub fn is_running(&self) -> bool {
        self.0.lock().unwrap().is_some()
    }
}

/// Start the engine with `config`, but first swap a missing saved endpoint for the
/// default device; emit a friendly fallback notice to the webview when that happens.
/// Used by the normal (non-DoP-test) start paths. The DoP test path deliberately does
/// NOT fall back: a DoP stream must never be re-routed to an unverified default DAC.
pub(super) fn apply_resolved_device(config: &mut lyra_engine::EngineConfig, device: DeviceId) {
    // A passing DoP test belongs only to the original endpoint.
    if config.device != device {
        config.force_dop = false;
        config.force_pcm = true;
        config.device = device;
    }
}

fn start_resolved(
    app: &AppHandle,
    state: &EngineState,
    mut config: lyra_engine::EngineConfig,
    saved_name: &str,
) -> Result<(), String> {
    let (device, notice) = resolve_device(&config.device, saved_name);
    apply_resolved_device(&mut config, device);
    start(app, state, config)?;
    if let Some(message) = notice {
        applog::applog!(
            warn,
            APP_ENG,
            13,
            "device fell back to the default",
            P2("message", &message)
        );
        let _ = app.emit(EVENT_CHANNEL, EnginePayload::DeviceFallback { message });
    }
    Ok(())
}

// --- Lifecycle --------------------------------------------------------------

/// Start (or restart) the engine with these output options and begin forwarding
/// its events to the webview. Restarting first tears down any running engine, so
/// two engines never produce sound at once.
fn start(
    app: &AppHandle,
    state: &EngineState,
    config: lyra_engine::EngineConfig,
) -> Result<(), String> {
    let app = app.clone();
    start_with(
        state,
        config,
        move |payload, signal_path_changed, shared| {
            let _ = app.emit(EVENT_CHANNEL, payload);
            if signal_path_changed {
                emit_signal_path(&app, shared);
            }
        },
    )
}

/// Body of [`start`]: the event thread hands every converted payload (and whether the
/// signal path changed) to `on_event` instead of emitting on an `AppHandle`.
fn start_with(
    state: &EngineState,
    config: lyra_engine::EngineConfig,
    on_event: impl Fn(EnginePayload, bool, &Shared) + Send + 'static,
) -> Result<(), String> {
    let eq_enabled = config.eq.enabled;
    let crossfeed_label = crossfeed_preset_label(&config.crossfeed);
    let mode_label = output_mode_label(config.mode).to_string();
    let output_shared = matches!(config.mode, lyra_core::OutputMode::WasapiShared);
    let device_name = device_label(&config.device);
    applog::applog!(
        info,
        APP_ENG,
        1,
        "engine start requested",
        P2("device", &device_name),
        P2("mode", &mode_label),
        P2("was_running", state.0.lock().unwrap().is_some())
    );
    // Tear down an existing engine before opening another device.
    stop(state);

    let (handle, rx) = Engine::new(config).map_err(|e| {
        applog::applog!(
            error,
            APP_ENG,
            2,
            "engine create failed",
            P2("device", &device_name),
            P2("error", e.to_string())
        );
        e.to_string()
    })?;
    let shared = Arc::new(Shared::default());
    shared.eq_enabled.store(eq_enabled, Ordering::Relaxed);
    *shared.crossfeed_label.lock().unwrap() = crossfeed_label;
    *shared.output_mode_label.lock().unwrap() = mode_label;
    shared.output_shared.store(output_shared, Ordering::Relaxed);
    *shared.device_name.lock().unwrap() = device_name.clone();
    let thread_shared = Arc::clone(&shared);
    let event_thread = std::thread::Builder::new()
        .name("lyra-engine-events".into())
        .spawn(move || {
            // `rx.iter()` ends when the engine drops its event sender during
            // shutdown, so this thread exits on its own and joins cleanly.
            for ev in rx.iter() {
                let (payload, signal_path_changed) = to_payload(ev, &thread_shared);
                on_event(payload, signal_path_changed, &thread_shared);
            }
        })
        .map_err(|e| {
            applog::applog!(
                error,
                APP_ENG,
                3,
                "engine event thread failed to start",
                P2("error", e.to_string())
            );
            e.to_string()
        })?;

    *state.0.lock().unwrap() = Some(EngineRuntime {
        handle: Some(handle),
        event_thread: Some(event_thread),
        shared,
    });
    applog::applog!(
        info,
        APP_ENG,
        4,
        "engine started",
        P2("device", &device_name)
    );
    Ok(())
}

/// Start (or restart) the engine with an explicit [`EngineConfig`]. Used by the
/// Test DoP flow (feat-ui-002) to bring the engine up with `force_dop` on the
/// device under test, without going through persisted settings.
pub(crate) fn start_config(
    app: &AppHandle,
    state: &EngineState,
    config: lyra_engine::EngineConfig,
) -> Result<(), String> {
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
        let t0 = std::time::Instant::now();
        applog::applog!(info, APP_ENG, 5, "engine stop begin");
        if let Some(handle) = runtime.handle.take() {
            handle.shutdown(); // joins the engine's own threads, releases the device
        }
        if let Some(join) = runtime.event_thread.take() {
            if join.join().is_err() {
                applog::applog!(error, APP_ENG, 6, "engine event thread panicked");
            }
        }
        applog::applog!(
            info,
            APP_ENG,
            7,
            "engine stopped",
            P2("elapsed_ms", t0.elapsed().as_millis() as u64)
        );
    }
}

/// Ensure an engine is running, lazily starting it from persisted settings.
/// Start the engine if it is not running. Returns `true` when it was started now
/// (its queue is then empty).
fn ensure_started(app: &AppHandle, state: &EngineState) -> Result<bool, String> {
    ensure_with(state, || {
        let s = settings::load(app);
        start_resolved(app, state, s.to_engine_config(), &s.device_name)
    })
}

/// Body of [`ensure_started`]: run `start` only when no engine is running.
fn ensure_with(
    state: &EngineState,
    start: impl FnOnce() -> Result<(), String>,
) -> Result<bool, String> {
    if state.0.lock().unwrap().is_some() {
        return Ok(false);
    }
    start()?;
    Ok(true)
}

// --- Commands ---------------------------------------------------------------

/// Output options the webview passes to [`engine_start`].
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineConfigDto {
    /// Endpoint id, or empty for the system default.
    pub device_id: String,
    /// `"exclusive" | "shared"`.
    pub mode: String,
    /// `"auto" | "dop" | "native" | "pcm"`.
    pub dsd_mode: String,
}

impl EngineConfigDto {
    fn validate(&self) -> Result<(), String> {
        if !matches!(self.mode.as_str(), "exclusive" | "shared") {
            return Err(format!("invalid output mode: {}", self.mode));
        }
        if !matches!(self.dsd_mode.as_str(), "auto" | "dop" | "native" | "pcm") {
            return Err(format!("invalid dsdMode: {}", self.dsd_mode));
        }
        Ok(())
    }
}

pub(super) fn restart_settings(
    mut saved: settings::AppSettings,
    config: EngineConfigDto,
) -> settings::AppSettings {
    if saved.device_id != config.device_id {
        saved.device_name.clear();
    }
    saved.device_id = config.device_id;
    saved.mode = config.mode;
    saved.dsd_mode = config.dsd_mode;
    saved
}

/// Start (or restart) the engine with explicit output options. Non-blocking
/// relative to decode/device I/O (the engine opens its device only on first play).
#[tauri::command]
pub fn engine_start(
    app: AppHandle,
    state: State<'_, EngineState>,
    config: EngineConfigDto,
) -> Result<(), String> {
    config.validate()?;
    let s = restart_settings(settings::load(&app), config);
    // The webview swallows this Err, so it is logged here.
    start_resolved(&app, &state, s.to_engine_config(), &s.device_name).inspect_err(|e| {
        applog::applog!(
            error,
            APP_ENG,
            8,
            "engine_start failed",
            P2("device_id", &s.device_id),
            P2("error", e)
        );
    })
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
    status_of(&state)
}

fn status_of(state: &EngineState) -> EngineStatusDto {
    let guard = state.0.lock().unwrap();
    let Some(rt) = guard.as_ref() else {
        return EngineStatusDto::default();
    };
    let s = &rt.shared;
    // Extract into locals first so the inner mutex guards drop before `guard` does.
    let open_device_id = s.open_device_id.lock().unwrap().clone();
    let open_device_name = s.device_name.lock().unwrap().clone();
    let mut state = s.last_state.lock().unwrap().clone();
    if state.is_empty() {
        state = "stopped".to_string();
    }
    let position_ms = s.last_position_ms.load(Ordering::Relaxed);
    EngineStatusDto {
        running: true,
        open_device_id,
        open_device_name,
        state,
        position_ms,
    }
}

/// Short log description of a command: queue commands carry every file path, so only
/// their length is logged (one line must not hold a whole playlist).
fn cmd_label(cmd: &UiCommand) -> String {
    match cmd {
        UiCommand::SetQueue { paths } => format!("SetQueue({} paths)", paths.len()),
        UiCommand::UpdateQueue { paths } => format!("UpdateQueue({} paths)", paths.len()),
        other => format!("{other:?}"),
    }
}

/// Send a transport command, lazily starting the engine from persisted settings
/// on the first command. Never blocks on decode or device I/O.
#[tauri::command]
pub fn engine_send(
    app: AppHandle,
    state: State<'_, EngineState>,
    cmd: UiCommand,
) -> Result<bool, String> {
    send_with(&state, cmd, || ensure_started(&app, &state))
}

/// Body of [`engine_send`]; `ensure` lazily starts the engine and returns `true` when
/// it had to.
fn send_with(
    state: &EngineState,
    cmd: UiCommand,
    ensure: impl FnOnce() -> Result<bool, String>,
) -> Result<bool, String> {
    // Returns true when the engine had to be (re)started for this command, e.g.
    // after a switch to the foobar2000 backend shut it down. Its queue is then
    // empty, so Play/Next/Prev are NOT forwarded: the webview reloads the queue and
    // plays the intended track instead.
    let editing = matches!(cmd, UiCommand::UpdateQueue { .. });
    let fresh = !editing
        && ensure().inspect_err(|e| {
            applog::applog!(
                error,
                APP_ENG,
                9,
                "engine_send could not start the engine",
                P2("error", e)
            );
        })?;
    if fresh {
        applog::applog!(
            info,
            APP_ENG,
            10,
            "engine started lazily by a command",
            P2("cmd", cmd_label(&cmd))
        );
    }
    if fresh && matches!(cmd, UiCommand::Play | UiCommand::Next | UiCommand::Prev) {
        return Ok(true);
    }
    let guard = state.0.lock().unwrap();
    if editing && guard.is_none() {
        return Ok(false);
    }
    let runtime = guard.as_ref().ok_or_else(|| {
        applog::applog!(
            error,
            APP_ENG,
            11,
            "engine_send with no engine running",
            P2("cmd", cmd_label(&cmd))
        );
        "engine not running"
    })?;
    applog::applog!(
        debug,
        APP_ENG,
        12,
        "engine command",
        P2("cmd", cmd_label(&cmd))
    );
    let engine_cmd = to_engine_command(cmd, &runtime.shared);
    if let Some(handle) = runtime.handle.as_ref() {
        handle.send(engine_cmd);
    }
    Ok(fresh)
}

/// Map a webview command to the engine command. `Seek` seconds become a source frame
/// at the last sample rate seen on a `Track`/`Format` event.
fn to_engine_command(cmd: UiCommand, shared: &Shared) -> EngineCommand {
    match cmd {
        UiCommand::Play => EngineCommand::Play,
        UiCommand::Pause => EngineCommand::Pause,
        UiCommand::Stop => EngineCommand::Stop,
        UiCommand::Next => EngineCommand::Next,
        UiCommand::Prev => EngineCommand::Prev,
        UiCommand::PlayAt { index } => EngineCommand::PlayAtPlaylistRow(index),
        UiCommand::Seek { seconds } => {
            let rate = shared.source_rate.load(Ordering::Relaxed);
            let frame = (seconds.max(0.0) * f64::from(rate)).round() as u64;
            EngineCommand::Seek(frame)
        }
        UiCommand::SetQueue { paths } => {
            EngineCommand::SetQueue(paths.into_iter().map(TrackRef::file).collect())
        }
        UiCommand::UpdateQueue { paths } => {
            EngineCommand::UpdateQueue(paths.into_iter().map(TrackRef::file).collect())
        }
        UiCommand::SyncQueueOrder {
            paths,
            loops,
            current_index,
        } => EngineCommand::SyncQueueOrder {
            queue: paths.into_iter().map(TrackRef::file).collect(),
            loops,
            current_index,
        },
        UiCommand::SetQueueLoops { loops } => EngineCommand::SetQueueLoops(loops),
        UiCommand::SetTrackLoop { index, loops } => EngineCommand::SetTrackLoop { index, loops },
    }
}

/// Enumerate render endpoints and probe each for its exclusive-mode caps.
#[tauri::command]
pub fn devices() -> Result<Vec<DeviceDto>, String> {
    list_devices()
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
pub fn apply_replaygain(
    app: &AppHandle,
    state: &EngineState,
    source: &str,
    gain_db: f64,
    digital_db: f64,
) {
    apply_replaygain_with(state, source, gain_db, digital_db, |shared| {
        emit_signal_path(app, shared)
    });
}

/// Body of [`apply_replaygain`]; `refresh` rebuilds and emits the signal path.
fn apply_replaygain_with(
    state: &EngineState,
    source: &str,
    gain_db: f64,
    digital_db: f64,
    refresh: impl FnOnce(&Shared),
) {
    let guard = state.0.lock().unwrap();
    if let Some(rt) = guard.as_ref() {
        *rt.shared.rg_source.lock().unwrap() = source.to_string();
        *rt.shared.rg_db.lock().unwrap() = gain_db;
        if let Some(handle) = rt.handle.as_ref() {
            handle.send(EngineCommand::SetGain(digital_db));
        }
        // The digital path triggers a Format event that refreshes the path; the
        // device-volume / off paths do not, so refresh here too (cheap, idempotent).
        refresh(&rt.shared);
    }
}

/// The current cached signal path, if any.
#[must_use]
pub fn current_signal_path(state: &EngineState) -> Option<crate::signalpath::SignalPathDto> {
    let guard = state.0.lock().unwrap();
    guard
        .as_ref()
        .and_then(|rt| rt.shared.signal_path.lock().unwrap().clone())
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

/// Shut the engine down from the app-exit hook (takes an [`AppHandle`] so it can
/// reach the managed state without a command context).
pub fn shutdown_on_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<EngineState>() {
        stop(&state);
    }
}

#[cfg(test)]
mod start_tests {
    use super::*;
    use lyra_core::{CrossfeedConfig, CrossfeedPreset, OutputMode};
    use std::path::{Path, PathBuf};
    use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
    use std::time::{Duration, Instant};

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lyra-tauri-start-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// 16-bit stereo 44.1 kHz sine, `frames` long.
    fn make_wav(frames: u32) -> Vec<u8> {
        let data_len = frames * 4;
        let mut b = Vec::with_capacity(44 + data_len as usize);
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + data_len).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&44_100u32.to_le_bytes());
        b.extend_from_slice(&(44_100u32 * 4).to_le_bytes());
        b.extend_from_slice(&4u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&data_len.to_le_bytes());
        for i in 0..frames * 2 {
            let s = (((i as f32) * 0.05).sin() * 10_000.0) as i16;
            b.extend_from_slice(&s.to_le_bytes());
        }
        b
    }

    fn offline(tap: &Path) -> lyra_engine::EngineConfig {
        lyra_engine::EngineConfig {
            offline: Some(tap.to_path_buf()),
            mode: OutputMode::WasapiShared,
            eq: EqConfig {
                enabled: true,
                ..Default::default()
            },
            crossfeed: CrossfeedConfig {
                enabled: true,
                preset: CrossfeedPreset::Strong,
                ..Default::default()
            },
            ..Default::default()
        }
    }

    /// Drain `rx` until its sender is dropped; `true` if that happened in time.
    fn disconnects<T>(rx: &Receiver<T>) -> bool {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Err(RecvTimeoutError::Disconnected) => return true,
                _ => continue,
            }
        }
        false
    }

    #[test]
    fn start_with_runs_an_offline_engine_forwards_events_and_restarts_cleanly() {
        let dir = tmp("run");
        let wav = dir.join("tone.wav");
        std::fs::write(&wav, make_wav(4_410)).unwrap();
        let state = EngineState::default();

        let (tx, rx) = channel();
        start_with(
            &state,
            offline(&dir.join("tap1.bin")),
            move |p, path_changed, _| {
                let _ = tx.send((p, path_changed));
            },
        )
        .expect("an offline engine opens no device");
        assert!(state.is_running());
        {
            let guard = state.0.lock().unwrap();
            let shared = &guard.as_ref().unwrap().shared;
            // The signal-path labels come from the start config.
            assert!(shared.eq_enabled.load(Ordering::Relaxed));
            assert_eq!(
                shared.crossfeed_label.lock().unwrap().as_deref(),
                Some("Strong")
            );
            assert_eq!(*shared.output_mode_label.lock().unwrap(), "WASAPI shared");
            assert!(shared.output_shared.load(Ordering::Relaxed));
            assert_eq!(
                *shared.device_name.lock().unwrap(),
                device_label(&DeviceId::Default)
            );
        }

        // UI commands reach the running engine (no lazy start: `ensure` says it was
        // already running), and its events reach the callback as webview payloads.
        let wav_s = wav.to_string_lossy().to_string();
        let set = UiCommand::SetQueue {
            paths: vec![wav_s.clone()],
        };
        assert_eq!(send_with(&state, set, || Ok(false)), Ok(false));
        assert_eq!(send_with(&state, UiCommand::Play, || Ok(false)), Ok(false));
        let deadline = Instant::now() + Duration::from_secs(10);
        let (mut track_seen, mut format_flagged) = (false, false);
        while Instant::now() < deadline && !(track_seen && format_flagged) {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok((EnginePayload::Track { path, .. }, _)) => track_seen |= path == wav_s,
                // A format change is a signal-path change: the callback is told so.
                Ok((EnginePayload::Format { .. }, changed)) => format_flagged |= changed,
                _ => {}
            }
        }
        assert!(track_seen, "the Track event must be forwarded");
        assert!(
            format_flagged,
            "a Format event must flag a signal-path change"
        );

        // A ReplayGain decision is recorded for the signal path and refreshed.
        let mut refreshed = None;
        apply_replaygain_with(&state, "album", -3.5, -3.5, |shared| {
            refreshed = Some(shared.rg_source.lock().unwrap().clone());
        });
        assert_eq!(refreshed.as_deref(), Some("album"));
        {
            let guard = state.0.lock().unwrap();
            assert_eq!(*guard.as_ref().unwrap().shared.rg_db.lock().unwrap(), -3.5);
        }

        // A second start tears the first engine down (its event thread ends and drops
        // the first callback) before the new one runs.
        let (tx2, rx2) = channel();
        start_with(&state, offline(&dir.join("tap2.bin")), move |p, _, _| {
            let _ = tx2.send(p);
        })
        .unwrap();
        assert!(disconnects(&rx), "the first engine's event thread must end");
        assert!(state.is_running());

        // A start that fails still stopped the running engine, and leaves none.
        let err = start_with(
            &state,
            offline(&dir.join("missing").join("tap.bin")),
            |_, _, _| {},
        )
        .unwrap_err();
        assert!(err.contains("creating offline tap"), "{err}");
        assert!(!state.is_running());
        assert!(disconnects(&rx2));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod cmd_label_tests {
    use super::{cmd_label, UiCommand};

    #[test]
    fn engine_config_dto_rejects_unknown_modes() {
        use super::EngineConfigDto;
        assert!(EngineConfigDto {
            device_id: String::new(),
            mode: "exclusive".into(),
            dsd_mode: "auto".into()
        }
        .validate()
        .is_ok());
        assert!(EngineConfigDto {
            device_id: "d".into(),
            mode: "shared".into(),
            dsd_mode: "pcm".into()
        }
        .validate()
        .is_ok());
        assert!(EngineConfigDto {
            device_id: String::new(),
            mode: "invalid".into(),
            dsd_mode: "auto".into()
        }
        .validate()
        .is_err());
        assert!(EngineConfigDto {
            device_id: String::new(),
            mode: "exclusive".into(),
            dsd_mode: "invalid".into()
        }
        .validate()
        .is_err());
    }

    #[test]
    fn queue_commands_log_only_their_length() {
        let paths: Vec<String> = (0..1000)
            .map(|i| format!(r"D:\music\album\track{i}.flac"))
            .collect();
        let label = cmd_label(&UiCommand::SetQueue {
            paths: paths.clone(),
        });
        assert_eq!(label, "SetQueue(1000 paths)");
        assert_eq!(
            cmd_label(&UiCommand::UpdateQueue { paths }),
            "UpdateQueue(1000 paths)"
        );
        assert_eq!(
            cmd_label(&UiCommand::PlayAt { index: 3 }),
            "PlayAt { index: 3 }"
        );
    }

    #[test]
    fn helpers_and_stopped_state_behave_safely_without_hardware() {
        use super::{
            apply_crossfeed, apply_eq, crossfeed_preset_label, current_signal_path,
            output_mode_label, stop, EngineState,
        };
        use lyra_core::{CrossfeedConfig, CrossfeedPreset, EqConfig, OutputMode};

        let state = EngineState::default();
        assert!(!state.is_running());
        assert!(current_signal_path(&state).is_none());
        // Live DSP updates and stop are safe no-ops when stopped.
        apply_eq(&state, true, EqConfig::default());
        apply_crossfeed(&state, CrossfeedConfig::default());
        stop(&state);

        assert_eq!(
            output_mode_label(OutputMode::WasapiExclusive),
            "WASAPI exclusive"
        );
        assert_eq!(output_mode_label(OutputMode::WasapiShared), "WASAPI shared");
        assert_eq!(
            output_mode_label(OutputMode::Asio { native_dsd: false }),
            "ASIO"
        );

        assert_eq!(crossfeed_preset_label(&CrossfeedConfig::default()), None);
        for (preset, expected) in [
            (CrossfeedPreset::Natural, "Natural"),
            (CrossfeedPreset::Classic, "Classic"),
            (CrossfeedPreset::Strong, "Strong"),
            (CrossfeedPreset::Custom, "Custom"),
        ] {
            let cfg = CrossfeedConfig {
                enabled: true,
                preset,
                ..Default::default()
            };
            assert_eq!(crossfeed_preset_label(&cfg).as_deref(), Some(expected));
        }
    }

    #[test]
    fn engine_status_and_live_dsp_updates_work_with_offline_engine() {
        use super::{
            apply_crossfeed, apply_eq, current_signal_path, send_to_engine, stop, EngineRuntime,
            EngineState, Shared,
        };
        use lyra_core::{CrossfeedConfig, CrossfeedPreset, EngineCommand, EqConfig};
        use std::sync::{atomic::Ordering, Arc};

        let dir = std::env::temp_dir().join(format!("lyra-tauri-eng-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out_wav = dir.join("out.wav");
        let cfg = lyra_engine::EngineConfig {
            offline: Some(out_wav),
            ..Default::default()
        };
        let (handle, rx) = lyra_engine::Engine::new(cfg).unwrap();
        let shared = Arc::new(Shared::default());
        *shared.open_device_id.lock().unwrap() = "offline".into();
        *shared.device_name.lock().unwrap() = "Offline Test".into();
        let event_thread = std::thread::spawn(move || for _ in rx.iter() {});
        let state = EngineState::default();
        *state.0.lock().unwrap() = Some(EngineRuntime {
            handle: Some(handle),
            event_thread: Some(event_thread),
            shared: Arc::clone(&shared),
        });
        assert!(state.is_running());
        assert!(current_signal_path(&state).is_none());

        apply_eq(
            &state,
            true,
            EqConfig {
                enabled: true,
                ..Default::default()
            },
        );
        assert!(shared.eq_enabled.load(Ordering::Relaxed));
        apply_crossfeed(
            &state,
            CrossfeedConfig {
                enabled: true,
                preset: CrossfeedPreset::Classic,
                ..Default::default()
            },
        );
        assert_eq!(
            shared.crossfeed_label.lock().unwrap().as_deref(),
            Some("Classic")
        );
        send_to_engine(&state, EngineCommand::Stop);

        stop(&state);
        assert!(!state.is_running());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod send_tests {
    use super::*;

    /// A running engine with no output handle: commands are mapped but not sent.
    fn running(shared: &Arc<Shared>) -> EngineState {
        let state = EngineState::default();
        *state.0.lock().unwrap() = Some(EngineRuntime {
            handle: None,
            event_thread: None,
            shared: Arc::clone(shared),
        });
        state
    }

    #[test]
    fn to_engine_command_maps_every_variant_and_converts_seek_seconds_to_frames() {
        let shared = Shared::default();
        shared.source_rate.store(48_000, Ordering::Relaxed);
        let s = |v: &[&str]| v.iter().map(|p| (*p).to_string()).collect::<Vec<_>>();
        let t = |v: &[&str]| v.iter().map(|p| TrackRef::file(*p)).collect::<Vec<_>>();
        let cases = vec![
            (UiCommand::Play, EngineCommand::Play),
            (UiCommand::Pause, EngineCommand::Pause),
            (UiCommand::Stop, EngineCommand::Stop),
            (UiCommand::Next, EngineCommand::Next),
            (UiCommand::Prev, EngineCommand::Prev),
            (
                UiCommand::PlayAt { index: 3 },
                EngineCommand::PlayAtPlaylistRow(3),
            ),
            (
                UiCommand::Seek { seconds: 1.5 },
                EngineCommand::Seek(72_000),
            ),
            // Negative seconds clamp to the start.
            (UiCommand::Seek { seconds: -4.0 }, EngineCommand::Seek(0)),
            (
                UiCommand::SetQueue {
                    paths: s(&["a.flac", "b.flac"]),
                },
                EngineCommand::SetQueue(t(&["a.flac", "b.flac"])),
            ),
            (
                UiCommand::UpdateQueue {
                    paths: s(&["b.flac"]),
                },
                EngineCommand::UpdateQueue(t(&["b.flac"])),
            ),
            (
                UiCommand::SyncQueueOrder {
                    paths: s(&["b.flac", "a.flac"]),
                    loops: vec![2, 1],
                    current_index: Some(1),
                },
                EngineCommand::SyncQueueOrder {
                    queue: t(&["b.flac", "a.flac"]),
                    loops: vec![2, 1],
                    current_index: Some(1),
                },
            ),
            (
                UiCommand::SetQueueLoops { loops: vec![1, 3] },
                EngineCommand::SetQueueLoops(vec![1, 3]),
            ),
            (
                UiCommand::SetTrackLoop { index: 2, loops: 5 },
                EngineCommand::SetTrackLoop { index: 2, loops: 5 },
            ),
        ];
        for (ui, want) in cases {
            let label = format!("{ui:?}");
            assert_eq!(to_engine_command(ui, &shared), want, "{label}");
        }
        // Rounds to the nearest frame at a 44.1 kHz source.
        shared.source_rate.store(44_100, Ordering::Relaxed);
        assert_eq!(
            to_engine_command(UiCommand::Seek { seconds: 0.5 }, &shared),
            EngineCommand::Seek(22_050)
        );
    }

    #[test]
    fn send_with_lazy_start_rules() {
        let shared = Arc::new(Shared::default());

        // No engine + a queue edit: nothing starts and nothing is sent.
        let idle = EngineState::default();
        let mut started = false;
        let r = send_with(&idle, UiCommand::UpdateQueue { paths: vec![] }, || {
            started = true;
            Ok(true)
        });
        assert_eq!(r, Ok(false));
        assert!(!started, "a queue edit must not start the engine");

        // A fresh start swallows Play/Next/Prev (the webview reloads the queue).
        for cmd in [UiCommand::Play, UiCommand::Next, UiCommand::Prev] {
            assert_eq!(send_with(&idle, cmd, || Ok(true)), Ok(true));
        }

        // Start failure is returned as the error.
        assert_eq!(
            send_with(&idle, UiCommand::Stop, || Err("no device".into())),
            Err("no device".into())
        );

        // Nothing running and nothing started: an error, not a silent drop.
        assert_eq!(
            send_with(&idle, UiCommand::Pause, || Ok(false)),
            Err("engine not running".into())
        );

        // Running engine: commands go through and report "not freshly started".
        let state = running(&shared);
        assert_eq!(
            send_with(&state, UiCommand::Seek { seconds: 2.0 }, || Ok(false)),
            Ok(false)
        );
        assert_eq!(
            send_with(
                &state,
                UiCommand::UpdateQueue {
                    paths: vec!["x.flac".into()]
                },
                || unreachable!()
            ),
            Ok(false)
        );
        // A fresh start with a non-transport command still forwards it and says "fresh".
        assert_eq!(send_with(&state, UiCommand::Stop, || Ok(true)), Ok(true));
    }

    #[test]
    fn ensure_with_starts_only_an_idle_engine() {
        let mut starts = 0;
        assert_eq!(
            ensure_with(&EngineState::default(), || {
                starts += 1;
                Ok(())
            }),
            Ok(true)
        );
        assert_eq!(starts, 1);
        assert_eq!(
            ensure_with(&EngineState::default(), || Err("no device".into())),
            Err("no device".into())
        );
        let state = running(&Arc::new(Shared::default()));
        assert_eq!(
            ensure_with(&state, || panic!("already running: must not start again")),
            Ok(false)
        );
    }

    #[test]
    fn status_reports_idle_running_and_defaults_empty_state_to_stopped() {
        let idle = status_of(&EngineState::default());
        assert!(!idle.running);
        assert!(idle.state.is_empty());

        let shared = Arc::new(Shared::default());
        let state = running(&shared);
        let s = status_of(&state);
        assert!(s.running);
        assert_eq!(s.state, "stopped");

        *shared.open_device_id.lock().unwrap() = "{dev-1}".into();
        *shared.device_name.lock().unwrap() = "DAC".into();
        *shared.last_state.lock().unwrap() = "playing".into();
        shared.last_position_ms.store(1234, Ordering::Relaxed);
        let s = status_of(&state);
        assert_eq!(
            (
                s.open_device_id.as_str(),
                s.open_device_name.as_str(),
                s.state.as_str(),
                s.position_ms
            ),
            ("{dev-1}", "DAC", "playing", 1234)
        );
    }

    #[test]
    fn apply_replaygain_records_source_and_refreshes_only_when_running() {
        let mut refreshed = 0;
        apply_replaygain_with(&EngineState::default(), "digital", -6.0, -6.0, |_| {
            refreshed += 1
        });
        assert_eq!(refreshed, 0);

        let shared = Arc::new(Shared::default());
        let state = running(&shared);
        apply_replaygain_with(&state, "deviceVolume", -3.5, 0.0, |s| {
            refreshed += 1;
            assert_eq!(s.rg_source.lock().unwrap().as_str(), "deviceVolume");
        });
        assert_eq!(refreshed, 1);
        assert_eq!(*shared.rg_db.lock().unwrap(), -3.5);
    }
}
