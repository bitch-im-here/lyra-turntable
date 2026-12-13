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

use serde::Serialize;

/// A device-state change reduced to what the policy cares about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceEvent {
    /// The endpoint with this id became active / available.
    Active(String),
    /// The endpoint with this id was removed, disabled, unplugged or not-present.
    Gone(String),
}

/// What the webview should be told (never contains a raw endpoint id).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoticeKind {
    /// The saved device went away while playing → pause + message.
    Lost,
    /// The saved device returned → switch back to it.
    Returned,
}

/// The friendly notice the policy decides to raise.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WatchNotice {
    /// `"lost"` or `"returned"` (serialized lower-case for the webview).
    pub kind: &'static str,
    /// User-facing message, no endpoint id.
    pub message: String,
}

/// Pure policy: decide the notice for a device change, given the saved device and
/// whether the engine is currently running. No I/O — unit-tested with simulated
/// events. Returns `None` for the system-default device (empty id), when nothing is
/// playing, or for a change to some other device.
#[must_use]
pub fn decide(saved_id: &str, saved_name: &str, running: bool, ev: &DeviceEvent) -> Option<WatchNotice> {
    if saved_id.is_empty() || !running {
        return None;
    }
    let name = if saved_name.is_empty() { "The selected audio device".to_string() } else { saved_name.to_string() };
    match ev {
        DeviceEvent::Gone(id) if id == saved_id => Some(WatchNotice { kind: "lost", message: format!("{name} was disconnected — playback paused.") }),
        DeviceEvent::Active(id) if id == saved_id => Some(WatchNotice { kind: "returned", message: format!("{name} is back — switching to it.") }),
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
    use windows::core::{implement, PCWSTR, Result as WinResult};
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::Media::Audio::{
        EDataFlow, ERole, IMMDeviceEnumerator, IMMNotificationClient, IMMNotificationClient_Impl,
        MMDeviceEnumerator, DEVICE_STATE, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};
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
        fn OnDeviceStateChanged(&self, pwstrdeviceid: &PCWSTR, dwnewstate: DEVICE_STATE) -> WinResult<()> {
            if let Some(id) = NotificationClient::id_of(pwstrdeviceid) {
                let ev = if dwnewstate == DEVICE_STATE_ACTIVE { DeviceEvent::Active(id) } else { DeviceEvent::Gone(id) };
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
        fn OnDefaultDeviceChanged(&self, _flow: EDataFlow, _role: ERole, _id: &PCWSTR) -> WinResult<()> {
            Ok(())
        }
        fn OnPropertyValueChanged(&self, _pwstrdeviceid: &PCWSTR, _key: &PROPERTYKEY) -> WinResult<()> {
            Ok(())
        }
    }

    /// Start the watcher: register the COM client on a parked MTA thread and run a
    /// worker thread that turns each change into a webview notice via the policy.
    pub fn start(app: AppHandle) {
        let (tx, rx) = channel::<DeviceEvent>();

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
                    if let Some(notice) = decide(&s.device_id, &s.device_name, running, &ev) {
                        let payload = if notice.kind == "returned" {
                            EnginePayload::DeviceReturned { message: notice.message }
                        } else {
                            EnginePayload::DeviceFallback { message: notice.message }
                        };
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
                    eprintln!("devicewatch: CoInitializeEx failed: {hr:?}");
                    return;
                }
                // SAFETY: COM is initialised on this thread; objects live until the thread ends.
                let res: WinResult<(IMMDeviceEnumerator, IMMNotificationClient)> = (|| unsafe {
                    let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
                    let client: IMMNotificationClient = NotificationClient { tx }.into();
                    en.RegisterEndpointNotificationCallback(&client)?;
                    Ok((en, client))
                })();
                match res {
                    Ok((_en, _client)) => {
                        // Park forever; `_en`/`_client` stay alive so callbacks keep firing.
                        loop {
                            std::thread::sleep(std::time::Duration::from_secs(3600));
                        }
                    }
                    Err(e) => eprintln!("devicewatch: register failed: {e}"),
                }
            })
            .ok();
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
        assert!(!n.message.contains("0.0.0"), "no raw id in the message: {}", n.message);
    }

    #[test]
    fn saved_device_returns_switches_back() {
        let n = decide(SAVED, "Sony Audio", true, &DeviceEvent::Active(SAVED.into())).unwrap();
        assert_eq!(n.kind, "returned");
        assert!(n.message.contains("Sony Audio"));
        assert!(!n.message.contains("0.0.0"));
    }

    #[test]
    fn other_devices_are_ignored() {
        assert!(decide(SAVED, "Sony Audio", true, &DeviceEvent::Gone("{other}".into())).is_none());
        assert!(decide(SAVED, "Sony Audio", true, &DeviceEvent::Active("{other}".into())).is_none());
    }

    #[test]
    fn nothing_happens_when_not_playing_or_on_default() {
        // Not running → no notice (e.g. the device changed while stopped).
        assert!(decide(SAVED, "Sony Audio", false, &DeviceEvent::Gone(SAVED.into())).is_none());
        // Default device (empty saved id) → never a device-specific notice.
        assert!(decide("", "", true, &DeviceEvent::Gone("{anything}".into())).is_none());
    }

    #[test]
    fn falls_back_to_generic_name_when_unknown() {
        let n = decide(SAVED, "", true, &DeviceEvent::Gone(SAVED.into())).unwrap();
        assert!(n.message.starts_with("The selected audio device"));
    }
}
