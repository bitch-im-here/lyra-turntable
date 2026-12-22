//! Device hot-plug watcher (controller Round 1 #5).
//!
//! Registers an `IMMNotificationClient` so Lyra reacts to the saved output device
//! disappearing or coming back **without changing any Windows audio setting**:
//!
//! * saved device removed / disabled while playing  → friendly "paused" notice,
//! * saved device becomes active again              → auto-switch back to it.
//!
//! The policy ([`decide`]) is pure and unit-tested with simulated notifications. The
//! COM callbacks do the minimum (never call MMDevice APIs from inside the callback —
//! that can deadlock): they forward a cheap [`DeviceEvent`] over a channel to a worker
//! thread, which loads settings, consults the policy and emits the webview event.

use std::sync::mpsc::Sender;
use std::sync::Mutex;

use serde::Serialize;

/// Test seam (ux-005 #4): holds the hot-plug worker's event sender so the
/// `devicewatch_inject` command can feed SYNTHETIC device add/remove/default-change
/// events down the exact same path the real COM callbacks use — WITHOUT touching any
/// real device (it never disables an endpoint or changes the Windows default). Real-app
/// tests drive the four loss/return cases through this seam. `None` until the watcher
/// starts (and always `None` on non-Windows, where the watcher is a no-op).
#[derive(Default)]
pub struct DeviceWatchSeam {
    tx: Mutex<Option<Sender<DeviceEvent>>>,
}

impl DeviceWatchSeam {
    /// Record the worker's sender once the watcher starts.
    fn set(&self, tx: Sender<DeviceEvent>) {
        if let Ok(mut g) = self.tx.lock() {
            *g = Some(tx);
        }
    }

    /// Inject a synthetic device event. `action` is `"active" | "gone" | "default"`.
    /// Returns `true` if it was delivered (the watcher is running). Never changes any
    /// Windows audio setting — it only exercises the in-process notify path.
    #[must_use]
    pub fn inject(&self, action: &str, id: &str) -> bool {
        let ev = match action {
            "active" => DeviceEvent::Active(id.to_string()),
            "gone" => DeviceEvent::Gone(id.to_string()),
            "default" => DeviceEvent::DefaultChanged,
            _ => return false,
        };
        self.tx
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|tx| tx.send(ev).is_ok()))
            .unwrap_or(false)
    }
}

/// Tauri command behind the test seam: inject a synthetic device event so real-app
/// tests can simulate unplug / replug / default-change without any real device change.
#[tauri::command]
pub fn devicewatch_inject(
    state: tauri::State<'_, DeviceWatchSeam>,
    action: String,
    id: String,
) -> bool {
    state.inject(&action, &id)
}

/// A device-state change reduced to what the policy cares about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceEvent {
    /// The endpoint with this id became active / available.
    Active(String),
    /// The endpoint with this id was removed, disabled, unplugged or not-present.
    Gone(String),
    /// The Windows **default** render endpoint changed (role = console/multimedia).
    /// Only relevant when the user is following the default (empty saved id): the
    /// running stream must re-open on the new default so playback moves to it live,
    /// exactly like foobar2000's "Primary Sound Driver" follows the default (A1).
    DefaultChanged,
}

/// The friendly notice the policy decides to raise.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WatchNotice {
    /// `"lost"`, `"returned"` or `"defaultchanged"` (serialized lower-case for the
    /// webview). `"lost"` → a friendly "paused" notice; `"returned"` and
    /// `"defaultchanged"` → re-open the stream on the right endpoint.
    pub kind: &'static str,
    /// User-facing message, no endpoint id.
    pub message: String,
}

/// Pure policy: decide the notice for a device change, given the saved device and
/// whether the engine is currently running. No I/O — unit-tested with simulated
/// events. Returns `None` when nothing is playing, or for a change that does not
/// affect the endpoint the user is listening on.
///
/// Two modes:
/// * **A fixed endpoint is chosen** (`saved_id` non-empty): react when THAT endpoint
///   disappears (`"lost"`) or comes back (`"returned"`). A default-device change is
///   irrelevant — the chosen endpoint is pinned.
/// * **Following the Windows default** (`saved_id` empty): react only to
///   [`DeviceEvent::DefaultChanged`] (`"defaultchanged"`), so the stream moves to the
///   new default live. Individual endpoint add/remove events are the OS's job to
///   reflect in "the default", so they are ignored here.
#[must_use]
pub fn decide(
    saved_id: &str,
    saved_name: &str,
    running: bool,
    ev: &DeviceEvent,
) -> Option<WatchNotice> {
    if !running {
        return None;
    }
    if saved_id.is_empty() {
        // Following the Windows default: only a default change matters.
        return match ev {
            DeviceEvent::DefaultChanged => Some(WatchNotice {
                kind: "defaultchanged",
                message: "Default audio device changed — switching to it.".to_string(),
            }),
            _ => None,
        };
    }
    let name = if saved_name.is_empty() {
        "The selected audio device".to_string()
    } else {
        saved_name.to_string()
    };
    match ev {
        DeviceEvent::Gone(id) if id == saved_id => Some(WatchNotice {
            kind: "lost",
            message: format!("{name} was disconnected — playback paused."),
        }),
        DeviceEvent::Active(id) if id == saved_id => Some(WatchNotice {
            kind: "returned",
            message: format!("{name} is back — switching to it."),
        }),
        _ => None,
    }
}

#[cfg(windows)]
pub use win::start;

/// No-op on non-Windows (the app is Windows-only; keeps the module cross-compilable).
#[cfg(not(windows))]
pub fn start(_app: tauri::AppHandle) {}

#[cfg(windows)]
mod win {
    use super::{decide, DeviceEvent};
    use crate::engine::{EnginePayload, EngineState, EVENT_CHANNEL};
    use crate::settings;
    use std::sync::mpsc::{channel, Sender};
    use tauri::{AppHandle, Emitter, Manager};
    use windows::core::{implement, Result as WinResult, PCWSTR};
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, EDataFlow, ERole, IMMDeviceEnumerator, IMMNotificationClient,
        IMMNotificationClient_Impl, MMDeviceEnumerator, DEVICE_STATE, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

    /// COM sink: forwards each endpoint change as a cheap [`DeviceEvent`] to the worker
    /// thread. Does NO MMDevice work inside the callback (deadlock-safe).
    #[implement(IMMNotificationClient)]
    struct NotificationClient {
        tx: Sender<DeviceEvent>,
    }

    impl NotificationClient {
        fn id_of(id: &PCWSTR) -> Option<String> {
            if id.is_null() {
                return None;
            }
            // SAFETY: the OS passes a valid, null-terminated device-id string.
            unsafe { id.to_string().ok() }
        }
    }

    impl IMMNotificationClient_Impl for NotificationClient {
        fn OnDeviceStateChanged(
            &self,
            pwstrdeviceid: &PCWSTR,
            dwnewstate: DEVICE_STATE,
        ) -> WinResult<()> {
            if let Some(id) = NotificationClient::id_of(pwstrdeviceid) {
                let ev = if dwnewstate == DEVICE_STATE_ACTIVE {
                    DeviceEvent::Active(id)
                } else {
                    DeviceEvent::Gone(id)
                };
                let _ = self.tx.send(ev);
            }
            Ok(())
        }
        fn OnDeviceAdded(&self, pwstrdeviceid: &PCWSTR) -> WinResult<()> {
            if let Some(id) = NotificationClient::id_of(pwstrdeviceid) {
                let _ = self.tx.send(DeviceEvent::Active(id));
            }
            Ok(())
        }
        fn OnDeviceRemoved(&self, pwstrdeviceid: &PCWSTR) -> WinResult<()> {
            if let Some(id) = NotificationClient::id_of(pwstrdeviceid) {
                let _ = self.tx.send(DeviceEvent::Gone(id));
            }
            Ok(())
        }
        fn OnDefaultDeviceChanged(
            &self,
            flow: EDataFlow,
            role: ERole,
            _id: &PCWSTR,
        ) -> WinResult<()> {
            // Windows fires this once per (flow, role). Keep ONE event per real change:
            // only the render endpoint for the console role (what media playback uses),
            // so a single plug/unplug does not restart the engine three times.
            if flow == eRender && role == eConsole {
                let _ = self.tx.send(DeviceEvent::DefaultChanged);
            }
            Ok(())
        }
        fn OnPropertyValueChanged(
            &self,
            _pwstrdeviceid: &PCWSTR,
            _key: &PROPERTYKEY,
        ) -> WinResult<()> {
            Ok(())
        }
    }

    /// Worker step for one event: log it, consult the policy and build the webview
    /// payload (`None` when the event is ignored). Takes the saved device and the
    /// engine's running flag as plain values so it runs without an `AppHandle`.
    fn payload_for(
        ev: &DeviceEvent,
        saved_id: &str,
        saved_name: &str,
        running: bool,
    ) -> Option<EnginePayload> {
        applog::applog!(
            info,
            APP_DEV,
            1,
            "device event",
            P2("event", format!("{ev:?}")),
            P2("saved_device_id", saved_id),
            P2("engine_running", running)
        );
        let decided = decide(saved_id, saved_name, running, ev);
        match &decided {
            Some(n) => applog::applog!(
                info,
                APP_DEV,
                2,
                "device event acted on",
                P2("kind", n.kind)
            ),
            None => applog::applog!(debug, APP_DEV, 3, "device event ignored"),
        }
        let notice = decided?;
        // "returned" (a chosen endpoint is back) and "defaultchanged"
        // (the followed default moved) both re-open the stream on the
        // right endpoint; "lost" PAUSES keeping position (ux-005 #4 case 1,
        // a distinct DeviceLost so the UI knows to pause, not keep playing).
        Some(
            if notice.kind == "returned" || notice.kind == "defaultchanged" {
                EnginePayload::DeviceReturned {
                    message: notice.message,
                }
            } else {
                EnginePayload::DeviceLost {
                    message: notice.message,
                }
            },
        )
    }

    /// Start the watcher: register the COM client on a parked MTA thread and run a
    /// worker thread that turns each change into a webview notice via the policy.
    pub fn start(app: AppHandle) {
        let (tx, rx) = channel::<DeviceEvent>();

        // Expose the sender via the test seam so `devicewatch_inject` can feed synthetic
        // events down the same path as the real COM callbacks (ux-005 #4 real-app tests).
        if let Some(seam) = app.try_state::<super::DeviceWatchSeam>() {
            seam.set(tx.clone());
        }

        // Worker: policy + emit. Runs off the COM callback thread so it may safely
        // load settings / touch the engine.
        let worker_app = app.clone();
        std::thread::Builder::new()
            .name("lyra-devicewatch".into())
            .spawn(move || {
                for ev in rx.iter() {
                    let s = settings::load(&worker_app);
                    let running = worker_app
                        .try_state::<EngineState>()
                        .map(|st| st.is_running())
                        .unwrap_or(false);
                    if let Some(payload) = payload_for(&ev, &s.device_id, &s.device_name, running) {
                        let _ = worker_app.emit(EVENT_CHANNEL, payload);
                    }
                }
            })
            .ok();

        // COM registration lives on its own parked thread that keeps the enumerator +
        // client alive for the app's lifetime.
        std::thread::Builder::new()
            .name("lyra-devicewatch-com".into())
            .spawn(move || {
                // SAFETY: standard MTA init on this dedicated thread.
                let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
                if hr.is_err() && hr != RPC_E_CHANGED_MODE {
                    applog::applog!(
                        error,
                        APP_DEV,
                        4,
                        "devicewatch CoInitializeEx failed",
                        P2("hr", format!("{hr:?}"))
                    );
                    return;
                }
                // SAFETY: COM is initialised on this thread; objects live until the thread ends.
                let res: WinResult<(IMMDeviceEnumerator, IMMNotificationClient)> = (|| unsafe {
                    let en: IMMDeviceEnumerator =
                        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
                    let client: IMMNotificationClient = NotificationClient { tx }.into();
                    en.RegisterEndpointNotificationCallback(&client)?;
                    Ok((en, client))
                })(
                );
                match res {
                    Ok((_en, _client)) => {
                        // Park forever; `_en`/`_client` stay alive so callbacks keep firing.
                        loop {
                            std::thread::sleep(std::time::Duration::from_secs(3600));
                        }
                    }
                    Err(e) => applog::applog!(
                        error,
                        APP_DEV,
                        5,
                        "devicewatch register failed",
                        P2("error", e.to_string())
                    ),
                }
            })
            .ok();
    }

    #[cfg(test)]
    mod win_tests {
        use super::*;
        use windows::Win32::Media::Audio::{eCapture, eMultimedia, DEVICE_STATE_UNPLUGGED};

        fn wide(s: &str) -> Vec<u16> {
            s.encode_utf16().chain(std::iter::once(0)).collect()
        }

        #[test]
        fn com_callbacks_forward_endpoint_changes_and_skip_null_ids_and_other_roles() {
            let (tx, rx) = channel();
            let client = NotificationClient { tx };
            let id = wide("{0.0.0.00000000}.{fake-dac}");
            let pid = PCWSTR(id.as_ptr());

            client.OnDeviceAdded(&pid).unwrap();
            client
                .OnDeviceStateChanged(&pid, DEVICE_STATE_ACTIVE)
                .unwrap();
            client
                .OnDeviceStateChanged(&pid, DEVICE_STATE_UNPLUGGED)
                .unwrap();
            client.OnDeviceRemoved(&pid).unwrap();
            // Only render/console default changes count (one event per real change).
            client
                .OnDefaultDeviceChanged(eCapture, eConsole, &pid)
                .unwrap();
            client
                .OnDefaultDeviceChanged(eRender, eMultimedia, &pid)
                .unwrap();
            client
                .OnDefaultDeviceChanged(eRender, eConsole, &pid)
                .unwrap();
            // A null id and property changes send nothing.
            client.OnDeviceAdded(&PCWSTR::null()).unwrap();
            client
                .OnDeviceStateChanged(&PCWSTR::null(), DEVICE_STATE_ACTIVE)
                .unwrap();
            client.OnDeviceRemoved(&PCWSTR::null()).unwrap();
            client
                .OnPropertyValueChanged(&pid, &PROPERTYKEY::default())
                .unwrap();
            drop(client);

            let got: Vec<DeviceEvent> = rx.iter().collect();
            let fake = "{0.0.0.00000000}.{fake-dac}".to_string();
            assert_eq!(
                got,
                vec![
                    DeviceEvent::Active(fake.clone()),
                    DeviceEvent::Active(fake.clone()),
                    DeviceEvent::Gone(fake.clone()),
                    DeviceEvent::Gone(fake),
                    DeviceEvent::DefaultChanged,
                ]
            );
        }

        #[test]
        fn worker_step_maps_notices_to_lost_or_returned_payloads() {
            const ID: &str = "{0.0.0.00000000}.{fake-dac}";
            let lost = payload_for(&DeviceEvent::Gone(ID.into()), ID, "Fake DAC", true);
            match lost {
                Some(EnginePayload::DeviceLost { message }) => {
                    assert!(message.contains("Fake DAC"), "{message}")
                }
                other => panic!("expected DeviceLost, got {other:?}"),
            }
            let back = payload_for(&DeviceEvent::Active(ID.into()), ID, "Fake DAC", true);
            assert!(
                matches!(back, Some(EnginePayload::DeviceReturned { ref message }) if message.contains("back")),
                "{back:?}"
            );
            let moved = payload_for(&DeviceEvent::DefaultChanged, "", "", true);
            assert!(
                matches!(moved, Some(EnginePayload::DeviceReturned { .. })),
                "{moved:?}"
            );
            // Ignored: engine stopped, or another endpoint.
            assert!(payload_for(&DeviceEvent::Gone(ID.into()), ID, "Fake DAC", false).is_none());
            assert!(payload_for(&DeviceEvent::Gone("other".into()), ID, "", true).is_none());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAVED: &str = "{0.0.0.00000000}.{sony-dac}";

    #[test]
    fn saved_device_gone_while_playing_pauses_with_friendly_message() {
        let n = decide(SAVED, "Sony Audio", true, &DeviceEvent::Gone(SAVED.into())).unwrap();
        assert_eq!(n.kind, "lost");
        assert!(n.message.contains("Sony Audio"));
        assert!(n.message.to_lowercase().contains("paused"));
        assert!(
            !n.message.contains("0.0.0"),
            "no raw id in the message: {}",
            n.message
        );
    }

    #[test]
    fn saved_device_returns_switches_back() {
        let n = decide(
            SAVED,
            "Sony Audio",
            true,
            &DeviceEvent::Active(SAVED.into()),
        )
        .unwrap();
        assert_eq!(n.kind, "returned");
        assert!(n.message.contains("Sony Audio"));
        assert!(!n.message.contains("0.0.0"));
    }

    #[test]
    fn chosen_device_plugged_in_while_playing_switches_to_it() {
        // Hoai's CASE 3: already playing (on the speakers / a fallback), and the chosen
        // headphones/device is plugged in → switch to it and keep playing. The policy is the
        // same "returned" as case 4 regardless of WHICH device is currently open — the
        // frontend's `deviceReturned` handler re-opens on the saved device either way.
        let n = decide(
            SAVED,
            "Headphones",
            true,
            &DeviceEvent::Active(SAVED.into()),
        )
        .unwrap();
        assert_eq!(
            n.kind, "returned",
            "the chosen device appearing always says 'returned'"
        );
        assert!(
            n.message.to_lowercase().contains("switching")
                || n.message.to_lowercase().contains("back")
        );
        assert!(n.message.contains("Headphones"));
    }

    #[test]
    fn other_devices_are_ignored() {
        assert!(decide(
            SAVED,
            "Sony Audio",
            true,
            &DeviceEvent::Gone("{other}".into())
        )
        .is_none());
        assert!(decide(
            SAVED,
            "Sony Audio",
            true,
            &DeviceEvent::Active("{other}".into())
        )
        .is_none());
    }

    #[test]
    fn nothing_happens_when_not_playing() {
        // Not running → no notice (e.g. the device changed while stopped).
        assert!(decide(SAVED, "Sony Audio", false, &DeviceEvent::Gone(SAVED.into())).is_none());
        assert!(decide("", "", false, &DeviceEvent::DefaultChanged).is_none());
    }

    #[test]
    fn default_follow_switches_on_default_change() {
        // Empty saved id = "follow the Windows default". A default change re-opens.
        let n = decide("", "", true, &DeviceEvent::DefaultChanged).unwrap();
        assert_eq!(n.kind, "defaultchanged");
        assert!(n.message.to_lowercase().contains("default"));
        assert!(!n.message.contains("0.0.0"), "no raw id: {}", n.message);
    }

    #[test]
    fn default_follow_ignores_endpoint_add_remove() {
        // In default-follow mode, individual endpoint add/remove is the OS's business;
        // only the resulting default change matters. (Prevents double restarts.)
        assert!(decide("", "", true, &DeviceEvent::Gone("{anything}".into())).is_none());
        assert!(decide("", "", true, &DeviceEvent::Active("{anything}".into())).is_none());
    }

    #[test]
    fn fixed_device_ignores_default_change() {
        // A pinned endpoint must NOT follow default changes (A1: a chosen device stays).
        assert!(decide(SAVED, "Sony Audio", true, &DeviceEvent::DefaultChanged).is_none());
    }

    #[test]
    fn falls_back_to_generic_name_when_unknown() {
        let n = decide(SAVED, "", true, &DeviceEvent::Gone(SAVED.into())).unwrap();
        assert!(n.message.starts_with("The selected audio device"));
    }

    #[test]
    fn seam_delivers_valid_events_and_rejects_unknown_actions() {
        let seam = DeviceWatchSeam::default();
        assert!(!seam.inject("active", "dev-1"));

        let (tx, rx) = std::sync::mpsc::channel();
        seam.set(tx);
        assert!(seam.inject("active", "dev-1"));
        assert!(seam.inject("gone", "dev-1"));
        assert!(seam.inject("default", ""));
        assert!(!seam.inject("unknown", "dev-1"));
        assert_eq!(rx.recv().unwrap(), DeviceEvent::Active("dev-1".into()));
        assert_eq!(rx.recv().unwrap(), DeviceEvent::Gone("dev-1".into()));
        assert_eq!(rx.recv().unwrap(), DeviceEvent::DefaultChanged);
    }
}
