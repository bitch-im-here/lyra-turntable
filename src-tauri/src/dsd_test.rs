//! Per-device "Test DoP" flow (feat-ui-002, design-003).
//!
//! Windows cannot tell whether a DAC accepts DoP (DSD-over-PCM). If it does not,
//! a DoP stream plays as loud digital noise, so Lyra never enables DoP for a
//! device until the user has run this test and confirmed the DAC showed "DSD".
//!
//! The flow, orchestrated by the webview:
//! 1. The webview lowers the endpoint volume (`endpoint_volume_set`) to a safe
//!    level and remembers the old value.
//! 2. [`dsd_test_play`] writes a near-silent DSD64 `.dsf` and (re)starts the
//!    engine with `force_dop` on the device under test, then plays it (~6 s).
//! 3. The webview calls [`dsd_test_stop`] before restoring the endpoint volume.
//!    A successful confirmation can then enable DoP for this device.

use lyra_core::{DsdRate, EngineCommand, OutputMode, TrackRef};
use lyra_engine::EngineConfig;
use lyra_output::DeviceId;
use tauri::{AppHandle, Manager, State};

use crate::engine::EngineState;

/// Duration of the test signal, in seconds (a little over the ~5 s the UI shows).
const TEST_SECONDS: f64 = 6.0;

/// Write the near-silent DSD64 test file and (re)start the engine with `force_dop`
/// on `device_id` (empty = system default), then play it. Returns the test file
/// path. The webview must have lowered the endpoint volume first.
#[tauri::command]
pub fn dsd_test_play(
    app: AppHandle,
    state: State<'_, EngineState>,
    device_id: String,
) -> Result<String, String> {
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("dop-test-dsd64.dsf");
    lyra_dsd::write_silent_dsf(&path, DsdRate::Dsd64, TEST_SECONDS).map_err(|e| e.to_string())?;

    applog::applog!(
        info,
        APP_DOP,
        2,
        "DoP test starting",
        P2("device_id", &device_id)
    );
    let device = if device_id.is_empty() {
        DeviceId::Default
    } else {
        DeviceId::Endpoint(device_id)
    };
    // Exclusive + force_dop is exactly the path the "DoP" delivery would use, so a
    // passing test proves the real playback path works.
    let cfg = EngineConfig {
        device,
        mode: OutputMode::WasapiExclusive,
        force_dop: true,
        ..EngineConfig::default()
    };
    crate::engine::start_config(&app, &state, cfg)?;

    let p = path.to_string_lossy().to_string();
    crate::engine::send_to_engine(
        &state,
        EngineCommand::SetQueue(vec![TrackRef::file(p.clone())]),
    );
    crate::engine::send_to_engine(&state, EngineCommand::PlayAt(0));
    Ok(p)
}

/// Stop the test engine and release the device. The webview calls this after the
/// user answers (or on cancel / device unplug). The main backend restarts the
/// engine from persisted settings on its next transport command.
#[tauri::command]
pub fn dsd_test_stop(state: State<'_, EngineState>) {
    applog::applog!(info, APP_DOP, 3, "DoP test stopping");
    crate::engine::engine_shutdown(state);
}
