use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, MutexGuard};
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

impl SoulseekState {
    /// Keep the transition serialized through startup and saving the ON choice.
    pub(super) fn enable_manually<T>(
        &self,
        start: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let mut lifecycle = self.begin_change()?;
        *lifecycle = Lifecycle::Manual;
        self.stop_runtime()?;
        start()
    }

    pub(super) fn begin_change(&self) -> Result<MutexGuard<'_, Lifecycle>, String> {
        let guard = self.lifecycle.lock().map_err(|e| e.to_string())?;
        if matches!(*guard, Lifecycle::Exiting) {
            return Err("Soulseek is shutting down".into());
        }
        Ok(guard)
    }

    pub(super) fn stop_runtime(&self) -> Result<(), String> {
        let mut inner = self.inner.lock().map_err(|e| e.to_string())?;
        for (_, handle) in inner.searches.drain() {
            handle.cancel.store(true, Ordering::SeqCst);
        }
        if let Some(flag) = inner.transfer_monitor.take() {
            flag.store(false, Ordering::SeqCst);
        }
        if let Some(sup) = inner.supervisor.as_mut() {
            sup.stop().map_err(|e| e.to_string())?;
        }
        inner.client = None;
        inner.supervisor = None;
        inner.exe = None;
        inner.api_key = None;
        Ok(())
    }

    pub(super) fn start_runtime(
        &self,
        app: &AppHandle,
        mut config: SlskdConfig,
        exe: PathBuf,
        api_key: String,
    ) -> Result<(), String> {
        let creds = self.store.credentials().map_err(|e| e.to_string())?;
        let mut sup = Supervisor::new(
            config.clone(),
            exe.clone(),
            api_key.clone(),
            creds.map(|c| (c.username, c.password)),
            Arc::new(OsSpawner),
        );
        sup.start().map_err(|e| e.to_string())?;
        let origin = sup.origin();
        if let Some(port) = origin.rsplit(':').next().and_then(|p| p.parse().ok()) {
            config.web_port = port;
        }
        sup.wait_ready(READY_TIMEOUT, &|| false).map_err(|e| e.to_string())?;
        let client = SlskdClient::new(origin, api_key.clone()).map_err(|e| e.to_string())?;

        let mut inner = self.inner.lock().map_err(|e| e.to_string())?;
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
