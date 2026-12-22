use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, MutexGuard, PoisonError};
use std::time::Duration;

use lyra_soulseek::{OsSpawner, SlskdClient, SlskdConfig, SoulseekSecrets, Supervisor};
use tauri::AppHandle;

use super::{pollers::spawn_transfer_monitor, SoulseekState};

const READY_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub(super) enum Lifecycle {
    #[default]
    Initial,
    // A queued autostart must yield to an explicit enable or disable.
    Manual,
    Exiting,
}

// The commands that change the lifecycle run off the UI thread (see `mod.rs`), so
// waiting for this lock never freezes the window. A user action also asks a running
// autostart to give way (`autostart_yield`), so it waits a few seconds at most, not
// for slskd to become ready.
impl SoulseekState {
    /// A user action takes over the lifecycle: a start that autostart is running is
    /// asked to stop first, and autostart will not start later.
    fn begin_manual(&self) -> Result<MutexGuard<'_, Lifecycle>, String> {
        self.autostart_yield.store(true, Ordering::SeqCst);
        let mut lifecycle = self.begin_change()?;
        *lifecycle = Lifecycle::Manual;
        Ok(lifecycle)
    }

    /// Keep the transition serialized through startup and saving the ON choice.
    pub(super) fn enable_manually<T>(
        &self,
        start: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let _lifecycle = self.begin_manual()?;
        self.stop_runtime()?;
        start()
    }

    /// Save the OFF choice at once, before waiting for anything, then stop. OFF is
    /// saved again at the end: an Enable that held the lock saves ON when it finishes,
    /// and the later user action must win.
    pub(super) fn disable_manually(&self, persist_off: impl Fn()) -> Result<(), String> {
        persist_off();
        let _lifecycle = self.begin_manual()?;
        let stopped = self.stop_runtime();
        persist_off();
        stopped
    }

    /// Run the launch autostart unless a user action came first. `start` gets a
    /// check that turns true when a user action asks it to give way.
    pub(super) fn autostart_with(
        &self,
        start: impl FnOnce(&dyn Fn() -> bool) -> Result<(), String>,
    ) {
        let Ok(lifecycle) = self.begin_change() else {
            return;
        };
        let yielded = || self.autostart_yield.load(Ordering::SeqCst);
        if !matches!(*lifecycle, Lifecycle::Initial)
            || yielded()
            || self.inner().supervisor.is_some()
        {
            return;
        }
        if let Err(e) = start(&yielded) {
            applog::applog!(
                warn,
                APP_SLSK,
                15,
                "Soulseek autostart did not finish",
                P2("error", e)
            );
        }
    }

    /// Lock the lifecycle. A panic elsewhere must not leave Soulseek impossible to
    /// disable for the rest of the session, so a poisoned lock is recovered.
    pub(super) fn begin_change(&self) -> Result<MutexGuard<'_, Lifecycle>, String> {
        let guard = self
            .lifecycle
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if matches!(*guard, Lifecycle::Exiting) {
            return Err("Soulseek is shutting down".into());
        }
        Ok(guard)
    }

    fn inner(&self) -> MutexGuard<'_, super::Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Stop slskd, then everything that talks to it. If slskd cannot be stopped,
    /// nothing changes, so the plugin is never left half running.
    pub(super) fn stop_runtime(&self) -> Result<(), String> {
        let mut inner = self.inner();
        if let Some(sup) = inner.supervisor.as_mut() {
            sup.stop().map_err(|e| e.to_string())?;
        }
        for (_, handle) in inner.searches.drain() {
            handle.cancel.store(true, Ordering::SeqCst);
        }
        if let Some(flag) = inner.transfer_monitor.take() {
            flag.store(false, Ordering::SeqCst);
        }
        inner.client = None;
        inner.supervisor = None;
        inner.exe = None;
        inner.api_key = None;
        Ok(())
    }

    /// Start slskd and wait until it answers (one retry on a new listen port if it
    /// exits while starting). `cancel` lets a user action stop an autostart early;
    /// the child is then stopped when `sup` is dropped.
    pub(super) fn start_runtime(
        &self,
        app: &AppHandle,
        config: SlskdConfig,
        exe: PathBuf,
        api_key: String,
        cancel: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        let creds = self.store.credentials().map_err(|e| e.to_string())?;
        let mut sup = Supervisor::new(
            config,
            exe.clone(),
            api_key.clone(),
            creds.map(|c| (c.username, c.password)),
            Arc::new(OsSpawner),
        );
        sup.start_ready(READY_TIMEOUT, cancel)
            .map_err(|e| e.to_string())?;
        // The ports slskd really uses, so a restart (new credentials) reuses them.
        let config = sup.config().clone();
        let client = SlskdClient::new(sup.origin(), api_key.clone()).map_err(|e| e.to_string())?;

        let mut inner = self.inner();
        let flag = Arc::new(AtomicBool::new(true));
        inner.supervisor = Some(sup);
        inner.client = Some(client.clone());
        inner.config = Some(config.clone());
        inner.exe = Some(exe);
        inner.api_key = Some(api_key);
        inner.transfer_monitor = Some(Arc::clone(&flag));
        spawn_transfer_monitor(
            app.clone(),
            client,
            config.downloads_dir,
            Arc::clone(&inner.imports),
            flag,
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::soulseek::{shutdown_on_exit, SearchHandle};
    use lyra_soulseek::supervisor::{ChildHandle, SpawnSpec, Spawner};

    #[derive(Clone, Default)]
    struct Fixture {
        running: Arc<AtomicBool>,
        refuse_stop: Arc<AtomicBool>,
    }

    impl Spawner for Fixture {
        fn spawn(&self, _: &SpawnSpec) -> lyra_soulseek::Result<Box<dyn ChildHandle>> {
            assert!(!self.running.swap(true, Ordering::SeqCst));
            Ok(Box::new(self.clone()))
        }
    }

    impl ChildHandle for Fixture {
        fn pid(&self) -> u32 {
            0
        }

        fn is_alive(&mut self) -> bool {
            self.running.load(Ordering::SeqCst)
        }

        fn kill(&mut self) -> lyra_soulseek::Result<()> {
            if self.refuse_stop.load(Ordering::SeqCst) {
                return Err(lyra_soulseek::Error::Io("stop failed".into()));
            }
            self.running.store(false, Ordering::SeqCst);
            Ok(())
        }
    }

    fn fixture_supervisor(dir: &std::path::Path, fixture: &Arc<Fixture>) -> Supervisor {
        Supervisor::new(
            SlskdConfig::with_data_dir(dir),
            "fixture".into(),
            "fixture".into(),
            None,
            fixture.clone(),
        )
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lyra-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir(&dir).unwrap();
        dir
    }

    /// I-3: Disable that arrives while autostart is starting slskd saves OFF before
    /// it waits, and the autostart gives way instead of finishing its start.
    #[test]
    fn disable_during_autostart_saves_off_first_and_cancels_the_start() {
        let state = Arc::new(SoulseekState::default());
        let saved = Arc::new(AtomicBool::new(false));
        let (holding, held) = std::sync::mpsc::channel();
        let (auto_state, auto_saved) = (Arc::clone(&state), Arc::clone(&saved));
        let autostart = std::thread::spawn(move || {
            let mut saw_off_saved = None;
            auto_state.autostart_with(|cancelled| {
                holding.send(()).unwrap();
                let since = std::time::Instant::now();
                while !cancelled() && since.elapsed() < Duration::from_secs(8) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                saw_off_saved = Some(auto_saved.load(Ordering::SeqCst));
                Err("cancelled".into())
            });
            saw_off_saved
        });
        held.recv_timeout(Duration::from_secs(5)).unwrap();

        let started = std::time::Instant::now();
        state
            .disable_manually(|| saved.store(true, Ordering::SeqCst))
            .unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "waited {:?}",
            started.elapsed()
        );
        assert_eq!(
            autostart.join().unwrap(),
            Some(true),
            "OFF was saved while autostart held the lock"
        );
        assert!(matches!(
            *state.lifecycle.lock().unwrap(),
            Lifecycle::Manual
        ));
    }

    /// I-3: Enable that arrives while autostart is starting slskd replaces that
    /// start; there is never a second helper running.
    #[test]
    fn enable_during_autostart_replaces_the_start() {
        let state = Arc::new(SoulseekState::default());
        let dir = temp_dir("enable-during-autostart");
        let fixture = Arc::new(Fixture::default());
        let (holding, held) = std::sync::mpsc::channel();
        let (auto_state, auto_fixture, auto_dir) =
            (Arc::clone(&state), fixture.clone(), dir.clone());
        let autostart = std::thread::spawn(move || {
            auto_state.autostart_with(|cancelled| {
                let mut sup = fixture_supervisor(&auto_dir, &auto_fixture);
                sup.start().unwrap();
                holding.send(()).unwrap();
                let since = std::time::Instant::now();
                while !cancelled() && since.elapsed() < Duration::from_secs(8) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err("cancelled".into()) // `sup` drops here and stops its child
            });
        });
        held.recv_timeout(Duration::from_secs(5)).unwrap();

        let started = std::time::Instant::now();
        state
            .enable_manually(|| {
                let mut sup = fixture_supervisor(&dir, &fixture);
                sup.start().unwrap(); // the fixture refuses a second live child
                state.inner.lock().unwrap().supervisor = Some(sup);
                Ok(())
            })
            .unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "waited {:?}",
            started.elapsed()
        );
        autostart.join().unwrap();
        assert!(fixture.running.load(Ordering::SeqCst));
        assert!(state.inner.lock().unwrap().supervisor.is_some());
        shutdown_on_exit(&state);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Review follow-up: Disable waiting behind a manual Enable must win, although
    /// that Enable saves ON when it finishes.
    #[test]
    fn disable_after_a_running_enable_keeps_off_saved() {
        let state = Arc::new(SoulseekState::default());
        let on_saved = Arc::new(AtomicBool::new(false));
        let (holding, held) = std::sync::mpsc::channel();
        let (enable_state, enable_saved) = (Arc::clone(&state), Arc::clone(&on_saved));
        let enable = std::thread::spawn(move || {
            enable_state
                .enable_manually(|| {
                    holding.send(()).unwrap();
                    std::thread::sleep(Duration::from_millis(200));
                    enable_saved.store(true, Ordering::SeqCst);
                    Ok(())
                })
                .unwrap();
        });
        held.recv_timeout(Duration::from_secs(5)).unwrap();
        state
            .disable_manually(|| on_saved.store(false, Ordering::SeqCst))
            .unwrap();
        enable.join().unwrap();
        assert!(
            !on_saved.load(Ordering::SeqCst),
            "the last user action, Disable, is what stays saved"
        );
    }

    #[test]
    fn autostart_does_nothing_after_a_user_action() {
        let state = SoulseekState::default();
        state.disable_manually(|| {}).unwrap();
        let mut ran = false;
        state.autostart_with(|_| {
            ran = true;
            Ok(())
        });
        assert!(!ran);
    }

    #[test]
    fn a_poisoned_lifecycle_lock_does_not_block_disable() {
        let state = Arc::new(SoulseekState::default());
        let poisoner = Arc::clone(&state);
        let _ = std::thread::spawn(move || {
            let _guard = poisoner.lifecycle.lock().unwrap();
            panic!("poison the lifecycle lock");
        })
        .join();
        assert!(state.lifecycle.is_poisoned());
        state.disable_manually(|| {}).unwrap();
    }

    /// M-1: when slskd cannot be stopped, searches, the transfer monitor and the
    /// client stay as they were, so the plugin is either fully on or fully off.
    #[test]
    fn a_failed_stop_leaves_the_running_plugin_whole() {
        let state = SoulseekState::default();
        let dir = temp_dir("failed-stop");
        let fixture = Arc::new(Fixture::default());
        let mut sup = fixture_supervisor(&dir, &fixture);
        sup.start().unwrap();
        let monitor = Arc::new(AtomicBool::new(true));
        let search = SearchHandle::default();
        {
            let mut inner = state.inner.lock().unwrap();
            inner.supervisor = Some(sup);
            inner.transfer_monitor = Some(monitor.clone());
            inner.searches.insert("query".into(), search.clone());
        }
        fixture.refuse_stop.store(true, Ordering::SeqCst);
        assert!(state.stop_runtime().is_err());
        assert!(
            monitor.load(Ordering::SeqCst),
            "the transfer monitor keeps running"
        );
        assert!(
            !search.cancel.load(Ordering::SeqCst),
            "searches keep running"
        );
        {
            let inner = state.inner.lock().unwrap();
            assert!(inner.supervisor.is_some() && inner.transfer_monitor.is_some());
            assert!(inner.searches.contains_key("query"));
        }
        fixture.refuse_stop.store(false, Ordering::SeqCst);
        state.stop_runtime().unwrap();
        assert!(!monitor.load(Ordering::SeqCst) && search.cancel.load(Ordering::SeqCst));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn exit_does_not_wait_for_a_startup_in_progress() {
        let state = Arc::new(SoulseekState::default());
        let startup = state.begin_change().unwrap();
        let (done, finished) = std::sync::mpsc::channel();
        let exiting = Arc::clone(&state);
        std::thread::spawn(move || {
            shutdown_on_exit(&exiting);
            let _ = done.send(());
        });
        assert!(finished.recv_timeout(Duration::from_secs(5)).is_ok());
        drop(startup);
    }

    #[test]
    fn apply_stops_previous_runtime_before_starting_again() {
        let state = SoulseekState::default();
        let dir = std::env::temp_dir().join(format!("lyra-apply-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let fixture = Arc::new(Fixture::default());
        let start = || {
            assert!(state.lifecycle.try_lock().is_err());
            let mut sup = Supervisor::new(
                SlskdConfig::with_data_dir(&dir),
                "fixture".into(),
                "fixture".into(),
                None,
                fixture.clone(),
            );
            sup.start().unwrap();
            state.inner.lock().unwrap().supervisor = Some(sup);
            Ok(())
        };
        state.enable_manually(start).unwrap();
        let monitor = Arc::new(AtomicBool::new(true));
        let search = SearchHandle::default();
        {
            let mut inner = state.inner.lock().unwrap();
            inner.transfer_monitor = Some(monitor.clone());
            inner.searches.insert("query".into(), search.clone());
        }
        fixture.refuse_stop.store(true, Ordering::SeqCst);
        assert!(state.enable_manually(start).is_err());
        assert!(state.inner.lock().unwrap().supervisor.is_some());
        fixture.refuse_stop.store(false, Ordering::SeqCst);
        state.enable_manually(start).unwrap();
        assert!(fixture.running.load(Ordering::SeqCst));
        assert!(!monitor.load(Ordering::SeqCst));
        assert!(search.cancel.load(Ordering::SeqCst));
        assert!(matches!(
            *state.lifecycle.lock().unwrap(),
            Lifecycle::Manual
        ));

        shutdown_on_exit(&state);
        assert!(!fixture.running.load(Ordering::SeqCst));
        assert!(state.enable_manually(start).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
