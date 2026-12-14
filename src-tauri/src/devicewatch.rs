//! Device hot-plug watcher (controller Round 1 #5, ux-005 device loss/return).
//!
//! Registers an `IMMNotificationClient` so Lyra reacts to output devices being
//! unplugged or plugged in **without changing any Windows audio setting**. Hoai's
//! rules (docs/ROADMAP.md, 2026-12-14):
//!
//! 1. the device playing is unplugged → **pause** (never blast another device);
//! 2. Play pressed while it is still gone → play on what is available now (handled by
//!    the webview: it restarts the engine, which falls back to the Windows default);
//! 3. the chosen device (or, when following the default, newly plugged headphones)
//!    comes in → **switch to it immediately**, keep playing — also when playing on the
//!    speakers after rule 2;
//! 4. it comes back while paused *because of the unplug* → switch and **resume**.
//!
//! The policy ([`Policy`]) is pure and unit-tested with simulated notification
//! sequences (the "fake notifier"). The COM callbacks do the minimum (never call
//! MMDevice APIs from inside the callback — that can deadlock): they forward a cheap
//! [`DeviceEvent`] over a channel to a worker thread, which snapshots the engine,
//! consults the policy and emits the webview event.
//!
//! A test seam ([`simulate`], enabled only under the real-app harness `LYRA_E2E=1`)
//! feeds the same channel and marks endpoints as "absent" for device resolution, so
//! the real exe can be driven through unplug/replug on silent VB-CABLE endpoints
//! without ever disabling a real device or touching the Windows default.

use std::collections::HashSet;
use std::sync::mpsc::Sender;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// A device-state change reduced to what the policy cares about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceEvent {
    /// The endpoint with this id became active / available (plugged in).
    Active(String),
    /// The endpoint with this id was removed, disabled, unplugged or not-present.
    Gone(String),
    /// The Windows **default** render endpoint (console role) changed to this id
    /// (`None` when there is no default left).
    DefaultChanged(Option<String>),
}

/// What the engine looks like when an event arrives (a snapshot, so the policy is pure).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EngineView {
    /// An engine is up (it may be idle).
    pub running: bool,
    /// The transport is `playing` right now.
    pub playing: bool,
    /// The engine's own render loop reported the device lost while playing (it then
    /// goes to `stopped`, so `playing` alone would miss a loss that raced the watcher).
    pub lost_while_playing: bool,
    /// Endpoint id the engine actually has open (empty before the first open).
    pub open_id: String,
    /// Friendly name of that endpoint.
    pub open_name: String,
    /// Whether the open endpoint is still present (only computed for a default change;
    /// `true` otherwise).
    pub open_present: bool,
    /// Which engine start this is; changes on every (re)start.
    pub generation: u64,
}

/// What the webview must do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// Nothing to do.
    None,
    /// Rule 1: pause and remember the place; friendly, id-free message.
    Pause { message: String },
    /// Rules 3/4: re-open the output on the saved / new default endpoint. `resume`
    /// = start playing at the remembered place even though the UI is paused (rule 4);
    /// otherwise keep the current play/pause state.
    Switch { message: String, resume: bool },
}

/// How recently a device must have arrived for a default change to count as "it was
/// plugged in" rather than "Windows moved the default after a removal".
const ARRIVAL_WINDOW: Duration = Duration::from_secs(5);

/// The device-loss policy. Keeps the little state the rules need: which device was
/// lost while playing (so rule 4 knows to resume) and recent arrivals.
#[derive(Debug, Default)]
pub struct Policy {
    /// Endpoint lost while playing, and the engine start it was lost on; `Some` =
    /// "paused because of the unplug". Over as soon as the engine was restarted (the
    /// user pressed Play elsewhere, applied Settings, or we switched).
    lost: Option<(String, u64)>,
    /// Recently activated endpoints (id, when).
    arrivals: Vec<(String, Instant)>,
}

fn named(name: &str, fallback: &str) -> String {
    if name.is_empty() { fallback.to_string() } else { name.to_string() }
}

impl Policy {
    /// `true` while paused because the playing device was unplugged.
    #[cfg(test)]
    #[must_use]
    pub fn is_lost(&self) -> bool {
        self.lost.is_some()
    }

    fn arrived_recently(&self, id: &str, now: Instant) -> bool {
        self.arrivals.iter().any(|(a, t)| a == id && now.saturating_duration_since(*t) <= ARRIVAL_WINDOW)
    }

    /// Decide what to do for one event. `saved_id` empty = following the Windows default.
    pub fn on_event(&mut self, saved_id: &str, saved_name: &str, eng: &EngineView, ev: &DeviceEvent, now: Instant) -> Action {
        // Bookkeeping first, whatever the engine state.
        self.arrivals.retain(|(_, t)| now.saturating_duration_since(*t) <= ARRIVAL_WINDOW);
        match ev {
            DeviceEvent::Active(id) => {
                self.arrivals.retain(|(a, _)| a != id);
                self.arrivals.push((id.clone(), now));
            }
            DeviceEvent::Gone(id) => self.arrivals.retain(|(a, _)| a != id),
            DeviceEvent::DefaultChanged(_) => {}
        }
        if !eng.running {
            self.lost = None;
            return Action::None;
        }
        // The engine was restarted since the loss (rule 2: the user pressed Play on what
        // is available; or Settings Apply): no longer "paused because of the unplug", so a
        // later return is plain rule 3 and never overrides a pause the user made since.
        // (Not "is playing": right after the unplug the snapshot can still say playing
        // for a moment, and that must not cancel the loss — ux-005 review.)
        if self.lost.as_ref().is_some_and(|(_, g)| *g != eng.generation) {
            self.lost = None;
        }
        let active = eng.playing || eng.lost_while_playing;
        let pinned = !saved_id.is_empty();
        let lost_name = |id: &str| {
            if pinned && id == saved_id {
                named(saved_name, "The selected audio device")
            } else {
                named(&eng.open_name, "The audio device")
            }
        };

        match ev {
            DeviceEvent::Gone(id) => {
                // Rule 1: only the endpoint we are actually playing on matters.
                if self.lost.is_none() && active && !eng.open_id.is_empty() && *id == eng.open_id {
                    self.lost = Some((id.clone(), eng.generation));
                    return Action::Pause { message: format!("{} was disconnected — playback paused.", lost_name(id)) };
                }
                Action::None
            }
            DeviceEvent::Active(id) => {
                if !pinned || *id != saved_id {
                    // Following the default: arrivals act through DefaultChanged.
                    return Action::None;
                }
                let name = named(saved_name, "The selected audio device");
                if self.lost.take().is_some() {
                    // Rule 4: paused by the unplug → switch back and resume.
                    return Action::Switch { message: format!("{name} is back — resuming playback."), resume: true };
                }
                if eng.open_id == *saved_id {
                    return Action::None; // already playing on it
                }
                // Rule 3: e.g. playing on the speakers after rule 2 → move to it now.
                Action::Switch { message: format!("{name} is back — switching to it."), resume: false }
            }
            DeviceEvent::DefaultChanged(new) => {
                if pinned {
                    return Action::None; // a chosen device stays chosen
                }
                if self.lost.is_some() {
                    // Paused by an unplug. Resume only when a device was plugged in (it
                    // became the default); a default that merely moved to the speakers
                    // because of the removal must NOT start playback (rule 1).
                    let lost = self.lost.clone().map(|(id, _)| id).unwrap_or_default();
                    if let Some(n) = new {
                        if *n == lost || self.arrived_recently(n, now) {
                            self.lost = None;
                            return Action::Switch { message: "Audio device connected — resuming playback.".into(), resume: true };
                        }
                    }
                    return Action::None;
                }
                // The removal can reach us as a default change before (or instead of)
                // the Gone event: if the open device is gone, it is rule 1.
                if active && !eng.open_id.is_empty() && !eng.open_present {
                    let id = eng.open_id.clone();
                    self.lost = Some((id.clone(), eng.generation));
                    return Action::Pause { message: format!("{} was disconnected — playback paused.", lost_name(&id)) };
                }
                if new.as_deref() == Some(eng.open_id.as_str()) {
                    return Action::None;
                }
                Action::Switch { message: "Default audio device changed — switching to it.".into(), resume: false }
            }
        }
    }
}

// --- Test seam (real-app harness only) ------------------------------------------

#[derive(Default)]
struct Sim {
    absent: HashSet<String>,
    fallback: Option<String>,
}

fn sim() -> &'static Mutex<Sim> {
    static S: OnceLock<Mutex<Sim>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(Sim::default()))
}

fn sender() -> &'static Mutex<Option<Sender<DeviceEvent>>> {
    static T: OnceLock<Mutex<Option<Sender<DeviceEvent>>>> = OnceLock::new();
    T.get_or_init(|| Mutex::new(None))
}

/// The seam is only live under the real-app test harness.
fn sim_enabled() -> bool {
    std::env::var_os("LYRA_E2E").is_some()
}

/// Device resolution hook: `true` when the seam marked `id` as unplugged.
pub fn sim_is_absent(id: &str) -> bool {
    sim_enabled() && sim().lock().map(|s| s.absent.contains(id)).unwrap_or(false)
}

/// Device resolution hook: the endpoint a simulated fallback lands on (instead of the
/// real Windows default — so tests never play on Hoai's speakers).
pub fn sim_fallback() -> Option<String> {
    if !sim_enabled() {
        return None;
    }
    sim().lock().ok().and_then(|s| s.fallback.clone())
}

/// Real-app test seam: simulate an endpoint notification. `kind` = `"gone"`,
/// `"active"` or `"default"`; `fallback_id` sets where a fallback start lands.
/// Refused unless `LYRA_E2E` is set. Never touches a real device or the default.
#[tauri::command]
pub fn devicewatch_simulate(kind: String, id: String, fallback_id: Option<String>) -> Result<(), String> {
    if !sim_enabled() {
        return Err("device simulation is only available under the test harness".into());
    }
    let ev = {
        let mut s = sim().lock().map_err(|e| e.to_string())?;
        if fallback_id.is_some() {
            s.fallback = fallback_id;
        }
        match kind.as_str() {
            "gone" => {
                s.absent.insert(id.clone());
                DeviceEvent::Gone(id)
            }
            "active" => {
                s.absent.remove(&id);
                DeviceEvent::Active(id)
            }
            "default" => DeviceEvent::DefaultChanged(if id.is_empty() { None } else { Some(id) }),
            other => return Err(format!("unknown simulated event: {other}")),
        }
    };
    let tx = sender().lock().map_err(|e| e.to_string())?.clone();
    tx.ok_or_else(|| "device watcher not running".to_string())?.send(ev).map_err(|e| e.to_string())
}

#[cfg(windows)]
pub use win::start;

/// No-op on non-Windows (the app is Windows-only; keeps the module cross-compilable).
#[cfg(not(windows))]
pub fn start(_app: tauri::AppHandle) {}

#[cfg(windows)]
mod win {
    use super::{sender, sim_is_absent, Action, DeviceEvent, EngineView, Policy};
    use crate::engine::{EnginePayload, EngineState, EVENT_CHANNEL};
    use crate::settings;
    use std::sync::mpsc::{channel, Sender};
    use std::time::Instant;
    use tauri::{AppHandle, Emitter, Manager};
    use windows::core::{implement, PCWSTR, Result as WinResult};
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, EDataFlow, ERole, IMMDeviceEnumerator, IMMNotificationClient,
        IMMNotificationClient_Impl, MMDeviceEnumerator, DEVICE_STATE, DEVICE_STATE_ACTIVE,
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
        fn OnDefaultDeviceChanged(&self, flow: EDataFlow, role: ERole, id: &PCWSTR) -> WinResult<()> {
            // Windows fires this once per (flow, role). Keep ONE event per real change:
            // only the render endpoint for the console role (what media playback uses),
            // so a single plug/unplug does not restart the engine three times.
            if flow == eRender && role == eConsole {
                let _ = self.tx.send(DeviceEvent::DefaultChanged(NotificationClient::id_of(id)));
            }
            Ok(())
        }
        fn OnPropertyValueChanged(&self, _pwstrdeviceid: &PCWSTR, _key: &PROPERTYKEY) -> WinResult<()> {
            Ok(())
        }
    }

    /// Is `id` still an active render endpoint? (Worker thread only — never in a callback.)
    fn present(id: &str) -> bool {
        if sim_is_absent(id) {
            return false;
        }
        match lyra_output::devices() {
            Ok(list) => list.iter().any(|d| d.id == id),
            Err(_) => true, // can't tell — assume present (no spurious pause)
        }
    }

    /// Start the watcher: register the COM client on a parked MTA thread and run a
    /// worker thread that turns each change into a webview event via the policy.
    pub fn start(app: AppHandle) {
        let (tx, rx) = channel::<DeviceEvent>();
        if let Ok(mut s) = sender().lock() {
            *s = Some(tx.clone()); // the test seam feeds the same channel
        }

        let worker_app = app.clone();
        std::thread::Builder::new()
            .name("lyra-devicewatch".into())
            .spawn(move || {
                let mut policy = Policy::default();
                for ev in rx.iter() {
                    let s = settings::load(&worker_app);
                    let mut view: EngineView = worker_app
                        .try_state::<EngineState>()
                        .map(|st| st.watch_view())
                        .unwrap_or_default();
                    view.open_present = match ev {
                        DeviceEvent::DefaultChanged(_) if !view.open_id.is_empty() => present(&view.open_id),
                        _ => true,
                    };
                    let payload = match policy.on_event(&s.device_id, &s.device_name, &view, &ev, Instant::now()) {
                        Action::None => continue,
                        Action::Pause { message } => EnginePayload::DeviceLost { message },
                        Action::Switch { message, resume } => EnginePayload::DeviceReturned { message, resume },
                    };
                    let _ = worker_app.emit(EVENT_CHANNEL, payload);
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
    //! The "fake notifier": each test replays the notification sequence Windows sends
    //! for a real unplug / replug against the pure policy.
    use super::*;

    const SONY: &str = "{0.0.0.00000000}.{sony-dac}";
    const SPK: &str = "{0.0.0.00000000}.{speakers}";
    const HP: &str = "{0.0.0.00000000}.{headphones}";

    fn playing_on(id: &str, name: &str) -> EngineView {
        EngineView { running: true, playing: true, lost_while_playing: false, open_id: id.into(), open_name: name.into(), open_present: true, generation: 1 }
    }
    /// The same view after the engine was restarted (rule 2 Play, Settings Apply, a switch).
    fn restarted(v: EngineView) -> EngineView {
        EngineView { generation: v.generation + 1, ..v }
    }
    fn stopped_after_loss(id: &str, name: &str) -> EngineView {
        EngineView { playing: false, lost_while_playing: true, ..playing_on(id, name) }
    }
    fn paused_on(id: &str, name: &str) -> EngineView {
        EngineView { playing: false, ..playing_on(id, name) }
    }
    fn is_pause(a: &Action) -> bool {
        matches!(a, Action::Pause { .. })
    }
    fn msg(a: &Action) -> &str {
        match a {
            Action::Pause { message } | Action::Switch { message, .. } => message,
            Action::None => "",
        }
    }

    // --- Rule 1: unplugged while playing → pause ---------------------------------

    #[test]
    fn r1_pinned_device_unplugged_while_playing_pauses() {
        let mut p = Policy::default();
        let t = Instant::now();
        let a = p.on_event(SONY, "Sony Audio", &playing_on(SONY, "Sony Audio"), &DeviceEvent::Gone(SONY.into()), t);
        assert!(is_pause(&a), "{a:?}");
        assert!(msg(&a).contains("Sony Audio") && msg(&a).contains("paused"));
        assert!(!msg(&a).contains("0.0.0"), "no raw id: {}", msg(&a));
        assert!(p.is_lost());
    }

    #[test]
    fn r1_loss_detected_by_engine_first_still_pauses() {
        // The render loop noticed first and went to `stopped`; the watcher still pauses.
        let mut p = Policy::default();
        let a = p.on_event(SONY, "Sony Audio", &stopped_after_loss(SONY, "Sony Audio"), &DeviceEvent::Gone(SONY.into()), Instant::now());
        assert!(is_pause(&a));
        assert!(p.is_lost());
    }

    #[test]
    fn r1_default_follow_headphones_unplugged_pauses_and_does_not_move_to_speakers() {
        // Following the default, playing on headphones. Windows sends Gone(hp) then
        // DefaultChanged(speakers). Must pause and NOT switch to the speakers.
        let mut p = Policy::default();
        let t = Instant::now();
        let a = p.on_event("", "", &playing_on(HP, "Headphones"), &DeviceEvent::Gone(HP.into()), t);
        assert!(is_pause(&a));
        assert!(msg(&a).contains("Headphones"));
        let b = p.on_event("", "", &stopped_after_loss(HP, "Headphones"), &DeviceEvent::DefaultChanged(Some(SPK.into())), t);
        assert_eq!(b, Action::None, "must not start playing on the speakers");
    }

    #[test]
    fn r1_default_change_before_gone_is_still_a_loss() {
        // Reverse order: DefaultChanged arrives first while the open device is already gone.
        let mut p = Policy::default();
        let t = Instant::now();
        let view = EngineView { open_present: false, ..playing_on(HP, "Headphones") };
        let a = p.on_event("", "", &view, &DeviceEvent::DefaultChanged(Some(SPK.into())), t);
        assert!(is_pause(&a), "{a:?}");
        // …and the late Gone does not pause twice.
        assert_eq!(p.on_event("", "", &stopped_after_loss(HP, "Headphones"), &DeviceEvent::Gone(HP.into()), t), Action::None);
    }

    #[test]
    fn r1_other_device_unplugged_is_ignored() {
        let mut p = Policy::default();
        let a = p.on_event(SONY, "Sony Audio", &playing_on(SONY, "Sony Audio"), &DeviceEvent::Gone(SPK.into()), Instant::now());
        assert_eq!(a, Action::None);
    }

    #[test]
    fn r1_unplug_while_user_paused_does_not_arm_resume() {
        // Not playing → nothing to pause, and a later return must not auto-play.
        let mut p = Policy::default();
        let t = Instant::now();
        assert_eq!(p.on_event(SONY, "Sony Audio", &paused_on(SONY, "Sony Audio"), &DeviceEvent::Gone(SONY.into()), t), Action::None);
        let back = p.on_event(SONY, "Sony Audio", &paused_on(SONY, "Sony Audio"), &DeviceEvent::Active(SONY.into()), t);
        assert_eq!(back, Action::None, "already open on it, user-paused: stay paused");
    }

    #[test]
    fn nothing_happens_when_engine_not_running() {
        let mut p = Policy::default();
        let idle = EngineView::default();
        let t = Instant::now();
        assert_eq!(p.on_event(SONY, "Sony Audio", &idle, &DeviceEvent::Gone(SONY.into()), t), Action::None);
        assert_eq!(p.on_event(SONY, "Sony Audio", &idle, &DeviceEvent::Active(SONY.into()), t), Action::None);
        assert_eq!(p.on_event("", "", &idle, &DeviceEvent::DefaultChanged(Some(SPK.into())), t), Action::None);
    }

    // --- Rule 2: Play while still gone → (webview restarts on what is available) ---

    #[test]
    fn r2_playing_elsewhere_clears_the_paused_by_loss_state() {
        let mut p = Policy::default();
        let t = Instant::now();
        p.on_event(SONY, "Sony Audio", &playing_on(SONY, "Sony Audio"), &DeviceEvent::Gone(SONY.into()), t);
        assert!(p.is_lost());
        // User pressed Play → engine restarted on the speakers (new generation).
        let a = p.on_event(SONY, "Sony Audio", &restarted(playing_on(SPK, "Speakers")), &DeviceEvent::Gone("{unrelated}".into()), t);
        assert_eq!(a, Action::None);
        assert!(!p.is_lost());
    }

    // --- Rule 3: chosen device plugged in → switch now, keep playing ---------------

    #[test]
    fn r3_pinned_device_returns_while_playing_on_speakers_switches_keeping_state() {
        let mut p = Policy::default();
        let t = Instant::now();
        p.on_event(SONY, "Sony Audio", &playing_on(SONY, "Sony Audio"), &DeviceEvent::Gone(SONY.into()), t);
        // Rule 2 happened: the engine was restarted and is now playing on the speakers.
        let a = p.on_event(SONY, "Sony Audio", &restarted(playing_on(SPK, "Speakers")), &DeviceEvent::Active(SONY.into()), t);
        assert_eq!(a, Action::Switch { message: "Sony Audio is back — switching to it.".into(), resume: false });
    }

    #[test]
    fn r3_pinned_device_plugged_in_when_app_started_on_fallback() {
        let mut p = Policy::default();
        let a = p.on_event(SONY, "Sony Audio", &playing_on(SPK, "Speakers"), &DeviceEvent::Active(SONY.into()), Instant::now());
        assert!(matches!(a, Action::Switch { resume: false, .. }));
        assert!(msg(&a).contains("is back"));
    }

    #[test]
    fn r3_default_follow_headphones_plugged_in_while_playing_on_speakers() {
        // Windows: Active(hp) then DefaultChanged(hp). Switch live, keep playing.
        let mut p = Policy::default();
        let t = Instant::now();
        let view = playing_on(SPK, "Speakers");
        assert_eq!(p.on_event("", "", &view, &DeviceEvent::Active(HP.into()), t), Action::None);
        let a = p.on_event("", "", &view, &DeviceEvent::DefaultChanged(Some(HP.into())), t);
        assert!(matches!(a, Action::Switch { resume: false, .. }), "{a:?}");
    }

    #[test]
    fn r3_pinned_device_ignores_default_change() {
        let mut p = Policy::default();
        let a = p.on_event(SONY, "Sony Audio", &playing_on(SONY, "Sony Audio"), &DeviceEvent::DefaultChanged(Some(HP.into())), Instant::now());
        assert_eq!(a, Action::None);
    }

    #[test]
    fn r3_other_device_plugged_in_is_ignored_when_pinned() {
        let mut p = Policy::default();
        let a = p.on_event(SONY, "Sony Audio", &playing_on(SPK, "Speakers"), &DeviceEvent::Active(HP.into()), Instant::now());
        assert_eq!(a, Action::None);
    }

    // --- Rule 4: plugged back while paused because of the unplug → resume -----------

    #[test]
    fn r4_pinned_device_replugged_after_unplug_resumes() {
        let mut p = Policy::default();
        let t = Instant::now();
        p.on_event(SONY, "Sony Audio", &playing_on(SONY, "Sony Audio"), &DeviceEvent::Gone(SONY.into()), t);
        let a = p.on_event(SONY, "Sony Audio", &stopped_after_loss(SONY, "Sony Audio"), &DeviceEvent::Active(SONY.into()), t + Duration::from_secs(60));
        assert_eq!(a, Action::Switch { message: "Sony Audio is back — resuming playback.".into(), resume: true });
        assert!(!p.is_lost());
    }

    #[test]
    fn r4_default_follow_headphones_replugged_resumes() {
        let mut p = Policy::default();
        let t = Instant::now();
        p.on_event("", "", &playing_on(HP, "Headphones"), &DeviceEvent::Gone(HP.into()), t);
        p.on_event("", "", &stopped_after_loss(HP, "Headphones"), &DeviceEvent::DefaultChanged(Some(SPK.into())), t);
        // Later: plugged back → Active(hp) + DefaultChanged(hp).
        let later = t + Duration::from_secs(120);
        assert_eq!(p.on_event("", "", &stopped_after_loss(HP, "Headphones"), &DeviceEvent::Active(HP.into()), later), Action::None);
        let a = p.on_event("", "", &stopped_after_loss(HP, "Headphones"), &DeviceEvent::DefaultChanged(Some(HP.into())), later);
        assert!(matches!(a, Action::Switch { resume: true, .. }), "{a:?}");
    }

    #[test]
    fn r4_default_follow_different_headphones_plugged_resumes_on_them() {
        let mut p = Policy::default();
        let t = Instant::now();
        const HP2: &str = "{0.0.0.00000000}.{usb-headset}";
        p.on_event("", "", &playing_on(HP, "Headphones"), &DeviceEvent::Gone(HP.into()), t);
        let later = t + Duration::from_secs(30);
        p.on_event("", "", &stopped_after_loss(HP, "Headphones"), &DeviceEvent::Active(HP2.into()), later);
        let a = p.on_event("", "", &stopped_after_loss(HP, "Headphones"), &DeviceEvent::DefaultChanged(Some(HP2.into())), later);
        assert!(matches!(a, Action::Switch { resume: true, .. }));
    }

    #[test]
    fn r4_stale_arrival_does_not_count_as_a_plug_in() {
        // A device that arrived long ago and later becomes default (e.g. Windows moved
        // the default after a removal) must not resume playback.
        let mut p = Policy::default();
        let t = Instant::now();
        p.on_event("", "", &playing_on(HP, "Headphones"), &DeviceEvent::Active(SPK.into()), t);
        p.on_event("", "", &playing_on(HP, "Headphones"), &DeviceEvent::Gone(HP.into()), t + Duration::from_secs(60));
        let a = p.on_event("", "", &stopped_after_loss(HP, "Headphones"), &DeviceEvent::DefaultChanged(Some(SPK.into())), t + Duration::from_secs(61));
        assert_eq!(a, Action::None);
    }

    // --- ultrareview regressions ----------------------------------------------------

    #[test]
    fn review_follow_up_event_while_snapshot_still_playing_keeps_the_loss() {
        // Windows sends Gone + DefaultChanged back to back; the second can be handled
        // before the engine has left "playing". The loss must survive so the replug
        // still resumes (rule 4).
        let mut p = Policy::default();
        let t = Instant::now();
        let view = playing_on(SONY, "Sony Audio");
        assert!(is_pause(&p.on_event(SONY, "Sony Audio", &view, &DeviceEvent::Gone(SONY.into()), t)));
        assert_eq!(p.on_event(SONY, "Sony Audio", &view, &DeviceEvent::DefaultChanged(Some(SPK.into())), t), Action::None);
        assert!(p.is_lost(), "a stale 'playing' snapshot must not cancel the loss");
        let a = p.on_event(SONY, "Sony Audio", &paused_on(SONY, "Sony Audio"), &DeviceEvent::Active(SONY.into()), t);
        assert!(matches!(a, Action::Switch { resume: true, .. }), "{a:?}");
    }

    #[test]
    fn review_default_follow_follow_up_does_not_pause_twice() {
        let mut p = Policy::default();
        let t = Instant::now();
        let view = EngineView { open_present: false, ..playing_on(HP, "Headphones") };
        assert!(is_pause(&p.on_event("", "", &view, &DeviceEvent::Gone(HP.into()), t)));
        assert_eq!(p.on_event("", "", &view, &DeviceEvent::DefaultChanged(Some(SPK.into())), t), Action::None);
    }

    #[test]
    fn review_play_on_fallback_then_user_pause_is_not_overridden_on_replug() {
        // Rule 2 (engine restarted on the speakers), then the user pauses; no device
        // event in between. The replug must switch but NOT resume.
        let mut p = Policy::default();
        let t = Instant::now();
        p.on_event(SONY, "Sony Audio", &playing_on(SONY, "Sony Audio"), &DeviceEvent::Gone(SONY.into()), t);
        let user_paused_on_speakers = restarted(paused_on(SPK, "Speakers"));
        let a = p.on_event(SONY, "Sony Audio", &user_paused_on_speakers, &DeviceEvent::Active(SONY.into()), t);
        assert!(matches!(a, Action::Switch { resume: false, .. }), "{a:?}");
    }

    #[test]
    fn review_unplug_while_user_paused_is_not_an_active_loss() {
        // engine.rs only sets lost_while_playing for a loss while playing; a paused
        // engine's loss is therefore not "active" and arms nothing.
        let mut p = Policy::default();
        let t = Instant::now();
        let paused_lost = EngineView { lost_while_playing: false, ..paused_on(SONY, "Sony Audio") };
        assert_eq!(p.on_event(SONY, "Sony Audio", &paused_lost, &DeviceEvent::Gone(SONY.into()), t), Action::None);
        assert!(!p.is_lost());
    }

    #[test]
    fn falls_back_to_generic_name_when_unknown() {
        let mut p = Policy::default();
        let a = p.on_event(SONY, "", &playing_on(SONY, ""), &DeviceEvent::Gone(SONY.into()), Instant::now());
        assert!(msg(&a).starts_with("The selected audio device"));
    }

    #[test]
    fn default_follow_default_change_while_playing_switches() {
        let mut p = Policy::default();
        let a = p.on_event("", "", &playing_on(SPK, "Speakers"), &DeviceEvent::DefaultChanged(Some(HP.into())), Instant::now());
        assert!(matches!(a, Action::Switch { resume: false, .. }));
        assert!(msg(&a).to_lowercase().contains("default"));
    }
}
