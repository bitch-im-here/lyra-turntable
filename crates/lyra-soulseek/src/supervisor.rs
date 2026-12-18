//! Process supervisor for the slskd sidecar.
//!
//! Responsibilities (S10):
//! * generate slskd's config (loopback-only, secrets via env — see [`crate::config`]),
//! * start / stop / restart slskd, with **crash → restart with backoff**,
//! * a health check (via the REST client),
//! * capture slskd's stdout/stderr to a log file with the **API key and password
//!   redacted**,
//! * **port-in-use handling** (claim a free loopback port before launch).
//!
//! The actual child process is created through a [`Spawner`] trait so the restart
//! and lifecycle logic can be tested against a fake child with no real slskd.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::config::{api_key_env_value, SlskdConfig};
use crate::error::{Error, Result};
use crate::redact::redact_secrets;

/// What Lyra needs to launch one slskd child.
#[derive(Clone)]
pub struct SpawnSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Environment overlay (includes the secrets: API key, Soulseek user/pass).
    pub envs: Vec<(String, String)>,
    /// Working directory for the child.
    pub cwd: PathBuf,
    /// Where to append the (redacted) child log.
    pub log_path: PathBuf,
    /// Secrets to scrub from every captured log line.
    pub secrets: Vec<String>,
}

/// A running child process Lyra can poll and kill.
pub trait ChildHandle: Send {
    /// True while the process is still running.
    fn is_alive(&mut self) -> bool;
    /// Terminate the process.
    fn kill(&mut self) -> Result<()>;
    /// OS process id (0 if unknown, e.g. a fake).
    fn pid(&self) -> u32;
}

/// Creates [`ChildHandle`]s from a [`SpawnSpec`].
pub trait Spawner: Send + Sync {
    /// Launch the process described by `spec`.
    fn spawn(&self, spec: &SpawnSpec) -> Result<Box<dyn ChildHandle>>;
}

// --- Backoff ----------------------------------------------------------------

/// Exponential-backoff policy for crash restarts.
#[derive(Debug, Clone)]
pub struct BackoffPolicy {
    pub base: Duration,
    pub max: Duration,
    /// Give up after this many consecutive restarts.
    pub max_restarts: u32,
}

impl Default for BackoffPolicy {
    fn default() -> Self {
        Self { base: Duration::from_millis(500), max: Duration::from_secs(30), max_restarts: 5 }
    }
}

impl BackoffPolicy {
    /// Delay before restart attempt number `attempt` (0-based): `base * 2^attempt`,
    /// capped at `max`.
    #[must_use]
    pub fn delay(&self, attempt: u32) -> Duration {
        let factor = 1u64.checked_shl(attempt.min(32)).unwrap_or(u64::MAX);
        let ms = self.base.as_millis().saturating_mul(u128::from(factor));
        Duration::from_millis(u64::try_from(ms.min(self.max.as_millis())).unwrap_or(u64::MAX))
    }
}

/// Outcome of one supervision tick.
#[derive(Debug, PartialEq, Eq)]
pub enum Supervise {
    /// Child is alive; nothing to do.
    Running,
    /// Child had died; a new one was spawned.
    Restarted,
    /// Child is dead but we are still within the backoff window.
    Waiting,
    /// Child is dead and the restart budget is exhausted.
    GaveUp,
}

// --- Supervisor -------------------------------------------------------------

/// Supervises a single slskd child.
pub struct Supervisor {
    config: SlskdConfig,
    exe: PathBuf,
    api_key: String,
    /// Soulseek (username, password), when the user has set credentials.
    credentials: Option<(String, String)>,
    spawner: Arc<dyn Spawner>,
    policy: BackoffPolicy,

    child: Option<Box<dyn ChildHandle>>,
    restarts: u32,
    died_at: Option<Instant>,
    config_path: PathBuf,
    log_path: PathBuf,
}

impl Supervisor {
    /// Build a supervisor. `exe` is the verified slskd binary, `api_key` the
    /// generated key, `credentials` the optional Soulseek login.
    #[must_use]
    pub fn new(
        config: SlskdConfig,
        exe: PathBuf,
        api_key: String,
        credentials: Option<(String, String)>,
        spawner: Arc<dyn Spawner>,
    ) -> Self {
        let config_path = config.app_dir.join("lyra-slskd.yml");
        let log_path = config.app_dir.join("slskd.log");
        Self {
            config,
            exe,
            api_key,
            credentials,
            spawner,
            policy: BackoffPolicy::default(),
            child: None,
            restarts: 0,
            died_at: None,
            config_path,
            log_path,
        }
    }

    /// Override the default backoff policy (tests use a tiny one).
    #[must_use]
    pub fn with_policy(mut self, policy: BackoffPolicy) -> Self {
        self.policy = policy;
        self
    }

    /// The loopback origin the REST client should use.
    #[must_use]
    pub fn origin(&self) -> String {
        self.config.origin()
    }

    /// The API key.
    #[must_use]
    pub fn api_key(&self) -> &str {
        &self.api_key
    }

    /// Path to the (redacted) slskd log file.
    #[must_use]
    pub fn log_path(&self) -> &Path {
        &self.log_path
    }

    /// Build the spawn spec: config file written, dirs created, env overlay with
    /// secrets, args, and the secret list for log redaction.
    fn build_spec(&self) -> Result<SpawnSpec> {
        self.config.ensure_dirs()?;
        // Write the (secret-free) YAML config.
        std::fs::write(&self.config_path, self.config.to_yaml())?;

        let mut envs = vec![
            ("SLSKD_API_KEY".to_string(), api_key_env_value(&self.api_key)),
            ("SLSKD_SLSK_LISTEN_PORT".to_string(), self.config.listen_port.to_string()),
            // Belt-and-suspenders: force the loopback bind via env too.
            ("SLSKD_HTTP_IP_ADDRESS".to_string(), "127.0.0.1".to_string()),
        ];
        let mut secrets = vec![self.api_key.clone()];
        if let Some((user, pass)) = &self.credentials {
            envs.push(("SLSKD_SLSK_USERNAME".to_string(), user.clone()));
            envs.push(("SLSKD_SLSK_PASSWORD".to_string(), pass.clone()));
            secrets.push(pass.clone());
        }

        let args = vec![
            "--config".to_string(),
            self.config_path.to_string_lossy().into_owned(),
            "--app-dir".to_string(),
            self.config.app_dir.to_string_lossy().into_owned(),
            "--no-logo".to_string(),
            "--no-version-check".to_string(),
        ];

        Ok(SpawnSpec {
            program: self.exe.clone(),
            args,
            envs,
            cwd: self.config.app_dir.clone(),
            log_path: self.log_path.clone(),
            secrets,
        })
    }

    /// Start slskd. Claims a free loopback web port first (port-in-use handling),
    /// then spawns the child. Does **not** wait for readiness — call
    /// [`Supervisor::wait_ready`] for that.
    ///
    /// # Errors
    /// [`Error::PortInUse`] if no free port can be claimed, plus spawn/I-O errors.
    pub fn start(&mut self) -> Result<()> {
        if self.child.as_mut().map(|c| c.is_alive()).unwrap_or(false) {
            return Ok(());
        }
        // Port-in-use handling: prefer the configured port, else the next free one.
        let port = claim_port(self.config.web_port).ok_or_else(|| {
            applog::applog!(error, CRT_SLSK, 5, "no free port for slskd", P2("preferred", self.config.web_port));
            Error::PortInUse(self.config.web_port)
        })?;
        self.config.web_port = port;

        let spec = self.build_spec()?;
        let child = self.spawner.spawn(&spec).inspect_err(|e| {
            applog::applog!(error, CRT_SLSK, 6, "slskd failed to spawn", P2("error", e.to_string()));
        })?;
        applog::applog!(info, CRT_SLSK, 4, "slskd started", P2("pid", child.pid()), P2("port", port));
        self.child = Some(child);
        self.died_at = None;
        Ok(())
    }

    /// True if the child is currently running.
    pub fn is_running(&mut self) -> bool {
        self.child.as_mut().map(|c| c.is_alive()).unwrap_or(false)
    }

    /// The child's pid, if running.
    pub fn pid(&self) -> Option<u32> {
        self.child.as_ref().map(|c| c.pid())
    }

    /// Stop slskd (kill the child we started). Idempotent.
    ///
    /// # Errors
    /// [`Error::Io`] if the kill call fails.
    pub fn stop(&mut self) -> Result<()> {
        if let Some(mut child) = self.child.take() {
            if child.is_alive() {
                applog::applog!(info, CRT_SLSK, 7, "slskd stopping", P2("pid", child.pid()));
                child.kill()?;
            }
        }
        self.died_at = None;
        Ok(())
    }

    /// Restart slskd now (resets the backoff counter).
    ///
    /// # Errors
    /// See [`Supervisor::start`].
    pub fn restart(&mut self) -> Result<()> {
        self.stop()?;
        self.restarts = 0;
        self.start()
    }

    /// One supervision tick, using `now` as the clock (injected for tests).
    ///
    /// * child alive → [`Supervise::Running`]
    /// * child just died → record the time, return [`Supervise::Waiting`]
    /// * dead, backoff elapsed, budget left → respawn → [`Supervise::Restarted`]
    /// * dead, budget exhausted → [`Supervise::GaveUp`]
    ///
    /// # Errors
    /// Propagates a spawn failure from a restart attempt.
    pub fn supervise_once_at(&mut self, now: Instant) -> Result<Supervise> {
        if self.is_running() {
            // A healthy run resets the restart budget so a later, unrelated crash
            // gets a fresh set of attempts.
            if self.died_at.is_none() {
                self.restarts = 0;
            }
            return Ok(Supervise::Running);
        }

        // Child is dead (or never started).
        if self.child.is_some() {
            self.child = None;
        }
        let died = *self.died_at.get_or_insert(now);

        if self.restarts >= self.policy.max_restarts {
            return Ok(Supervise::GaveUp);
        }
        if now.duration_since(died) < self.policy.delay(self.restarts) {
            return Ok(Supervise::Waiting);
        }

        // Backoff elapsed: respawn.
        let port = claim_port(self.config.web_port).ok_or(Error::PortInUse(self.config.web_port))?;
        self.config.web_port = port;
        let spec = self.build_spec()?;
        let child = self.spawner.spawn(&spec)?;
        self.child = Some(child);
        self.restarts += 1;
        self.died_at = None;
        Ok(Supervise::Restarted)
    }

    /// Convenience: tick using the real clock.
    ///
    /// # Errors
    /// See [`Supervisor::supervise_once_at`].
    pub fn supervise_once(&mut self) -> Result<Supervise> {
        self.supervise_once_at(Instant::now())
    }

    /// Poll the REST API until slskd answers an authenticated request or `timeout`
    /// elapses. Used after [`Supervisor::start`] on the real path.
    ///
    /// # Errors
    /// [`Error::Transport`] if slskd never became ready in time.
    pub fn wait_ready(&self, timeout: Duration) -> Result<()> {
        let client = crate::client::SlskdClient::new(self.origin(), self.api_key.clone())?;
        let deadline = Instant::now() + timeout;
        let mut last = Error::Transport("slskd did not become ready".into());
        while Instant::now() < deadline {
            match client.application() {
                Ok(_) => return Ok(()),
                Err(e) => last = e,
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        Err(last)
    }
}

/// Return `preferred` if it is free on loopback, otherwise the next free port
/// scanning upward (up to +64), else `None`. "Free" = we can bind 127.0.0.1:port
/// right now (released immediately before slskd binds it — a small TOCTOU window
/// slskd's own bind closes by failing fast).
#[must_use]
pub fn claim_port(preferred: u16) -> Option<u16> {
    for candidate in preferred..=preferred.saturating_add(64) {
        if TcpListener::bind(("127.0.0.1", candidate)).is_ok() {
            return Some(candidate);
        }
    }
    // Fall back to an OS-assigned ephemeral port.
    TcpListener::bind(("127.0.0.1", 0)).ok().and_then(|l| l.local_addr().ok()).map(|a| a.port())
}

// --- Real OS spawner --------------------------------------------------------

/// Spawns slskd as a real OS process, capturing stdout/stderr to the log file
/// with secrets redacted. On Windows the child gets no console window.
pub struct OsSpawner;

/// A real child process plus its log-pump threads.
pub struct OsChild {
    child: std::process::Child,
}

impl ChildHandle for OsChild {
    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
    fn kill(&mut self) -> Result<()> {
        self.child.kill().map_err(|e| Error::Io(e.to_string()))?;
        let _ = self.child.wait();
        Ok(())
    }
    fn pid(&self) -> u32 {
        self.child.id()
    }
}

impl Spawner for OsSpawner {
    fn spawn(&self, spec: &SpawnSpec) -> Result<Box<dyn ChildHandle>> {
        use std::process::{Command, Stdio};

        if let Some(parent) = spec.log_path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .current_dir(&spec.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in &spec.envs {
            cmd.env(k, v);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            Error::Io(format!("failed to start slskd ({}): {e}", spec.program.display()))
        })?;

        // Shared, append-mode log sink guarded by a mutex so both pumps interleave
        // cleanly. A header records the start without any secret.
        let log = Arc::new(Mutex::new(open_log(&spec.log_path)?));
        {
            let mut g = log.lock().unwrap();
            let _ = writeln!(g, "--- slskd started (pid {}) ---", child.id());
        }

        let secrets = spec.secrets.clone();
        if let Some(out) = child.stdout.take() {
            pump(out, Arc::clone(&log), secrets.clone());
        }
        if let Some(err) = child.stderr.take() {
            pump(err, Arc::clone(&log), secrets);
        }

        Ok(Box::new(OsChild { child }))
    }
}

fn open_log(path: &Path) -> Result<std::fs::File> {
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| Error::Io(format!("open log {}: {e}", path.display())))
}

/// Spawn a thread that reads `reader` line by line, redacts secrets, and appends
/// to the shared log.
fn pump<R: std::io::Read + Send + 'static>(
    reader: R,
    log: Arc<Mutex<std::fs::File>>,
    secrets: Vec<String>,
) {
    std::thread::spawn(move || {
        let refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
        let buf = BufReader::new(reader);
        for line in buf.lines() {
            let Ok(line) = line else { break };
            let safe = redact_secrets(&line, &refs);
            if let Ok(mut g) = log.lock() {
                let _ = writeln!(g, "{safe}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

    /// A fake child whose liveness is driven by a shared flag, so a test can make
    /// it "crash" on demand.
    struct FakeChild {
        alive: Arc<AtomicBool>,
        pid: u32,
    }
    impl ChildHandle for FakeChild {
        fn is_alive(&mut self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }
        fn kill(&mut self) -> Result<()> {
            self.alive.store(false, Ordering::SeqCst);
            Ok(())
        }
        fn pid(&self) -> u32 {
            self.pid
        }
    }

    /// A spawner that hands out fake children and counts spawns. New children are
    /// born alive; the test flips `alive` to simulate a crash.
    struct FakeSpawner {
        spawns: AtomicU32,
        last_alive: Mutex<Option<Arc<AtomicBool>>>,
        fail_after: Option<u32>,
    }
    impl FakeSpawner {
        fn new() -> Arc<Self> {
            Arc::new(Self { spawns: AtomicU32::new(0), last_alive: Mutex::new(None), fail_after: None })
        }
    }
    impl Spawner for FakeSpawner {
        fn spawn(&self, _spec: &SpawnSpec) -> Result<Box<dyn ChildHandle>> {
            let n = self.spawns.fetch_add(1, Ordering::SeqCst);
            if let Some(limit) = self.fail_after {
                if n >= limit {
                    return Err(Error::Io("spawn refused".into()));
                }
            }
            let alive = Arc::new(AtomicBool::new(true));
            *self.last_alive.lock().unwrap() = Some(Arc::clone(&alive));
            Ok(Box::new(FakeChild { alive, pid: 1000 + n }))
        }
    }

    fn test_config() -> SlskdConfig {
        let dir = std::env::temp_dir().join(format!("lyra-sup-{}-{}", std::process::id(), rand_suffix()));
        SlskdConfig::with_data_dir(&dir)
    }

    fn rand_suffix() -> u32 {
        let mut b = [0u8; 4];
        let _ = getrandom::getrandom(&mut b);
        u32::from_le_bytes(b)
    }

    fn fast_policy() -> BackoffPolicy {
        BackoffPolicy { base: Duration::from_millis(10), max: Duration::from_millis(40), max_restarts: 3 }
    }

    #[test]
    fn start_and_stop() {
        let spawner = FakeSpawner::new();
        let mut sup = Supervisor::new(
            test_config(),
            PathBuf::from("slskd.exe"),
            "k".repeat(16),
            None,
            spawner.clone(),
        );
        sup.start().unwrap();
        assert!(sup.is_running());
        assert_eq!(spawner.spawns.load(Ordering::SeqCst), 1);
        sup.stop().unwrap();
        assert!(!sup.is_running());
    }

    #[test]
    fn crash_restart_with_backoff() {
        let spawner = FakeSpawner::new();
        let mut sup = Supervisor::new(
            test_config(),
            PathBuf::from("slskd.exe"),
            "k".repeat(16),
            None,
            spawner.clone(),
        )
        .with_policy(fast_policy());
        sup.start().unwrap();
        let t0 = Instant::now();
        // Running.
        assert_eq!(sup.supervise_once_at(t0).unwrap(), Supervise::Running);

        // Simulate a crash.
        spawner.last_alive.lock().unwrap().as_ref().unwrap().store(false, Ordering::SeqCst);
        // First tick after death: records died_at, within backoff → Waiting.
        assert_eq!(sup.supervise_once_at(t0).unwrap(), Supervise::Waiting);
        // Still within backoff.
        assert_eq!(sup.supervise_once_at(t0 + Duration::from_millis(5)).unwrap(), Supervise::Waiting);
        // After the backoff window: restart.
        assert_eq!(sup.supervise_once_at(t0 + Duration::from_millis(20)).unwrap(), Supervise::Restarted);
        assert_eq!(spawner.spawns.load(Ordering::SeqCst), 2);
        assert!(sup.is_running());
    }

    #[test]
    fn gives_up_after_budget() {
        let spawner = FakeSpawner::new();
        let mut sup = Supervisor::new(
            test_config(),
            PathBuf::from("slskd.exe"),
            "k".repeat(16),
            None,
            spawner.clone(),
        )
        .with_policy(BackoffPolicy { base: Duration::from_millis(1), max: Duration::from_millis(2), max_restarts: 2 });
        sup.start().unwrap();
        let mut now = Instant::now();
        // Repeatedly kill the newest child and advance time; expect 2 restarts then GaveUp.
        let mut restarts = 0;
        for _ in 0..20 {
            if let Some(a) = spawner.last_alive.lock().unwrap().as_ref() {
                a.store(false, Ordering::SeqCst);
            }
            now += Duration::from_millis(10);
            match sup.supervise_once_at(now).unwrap() {
                Supervise::Restarted => restarts += 1,
                Supervise::GaveUp => break,
                _ => {}
            }
        }
        assert_eq!(restarts, 2, "should restart exactly max_restarts times");
        now += Duration::from_millis(10);
        assert_eq!(sup.supervise_once_at(now).unwrap(), Supervise::GaveUp);
    }

    #[test]
    fn backoff_schedule_is_exponential_and_capped() {
        let p = BackoffPolicy { base: Duration::from_millis(100), max: Duration::from_millis(1000), max_restarts: 10 };
        assert_eq!(p.delay(0), Duration::from_millis(100));
        assert_eq!(p.delay(1), Duration::from_millis(200));
        assert_eq!(p.delay(2), Duration::from_millis(400));
        assert_eq!(p.delay(3), Duration::from_millis(800));
        assert_eq!(p.delay(4), Duration::from_millis(1000)); // capped
        assert_eq!(p.delay(20), Duration::from_millis(1000)); // capped, no overflow
    }

    #[test]
    fn claim_port_skips_busy_port() {
        // Occupy a port, then ensure claim_port returns a different, free one.
        let busy = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let busy_port = busy.local_addr().unwrap().port();
        let got = claim_port(busy_port).unwrap();
        assert_ne!(got, busy_port, "must not hand back the occupied port");
    }

    #[test]
    fn spawn_failure_propagates() {
        let spawner = Arc::new(FakeSpawner { spawns: AtomicU32::new(0), last_alive: Mutex::new(None), fail_after: Some(0) });
        let mut sup = Supervisor::new(
            test_config(),
            PathBuf::from("slskd.exe"),
            "k".repeat(16),
            None,
            spawner,
        );
        assert!(sup.start().is_err());
    }

    #[test]
    fn config_written_without_secrets() {
        let spawner = FakeSpawner::new();
        let cfg = test_config();
        let cfg_path = cfg.app_dir.join("lyra-slskd.yml");
        let mut sup = Supervisor::new(
            cfg,
            PathBuf::from("slskd.exe"),
            "supersecretapikey0000".to_string(),
            Some(("alice".into(), "hunter2password".into())),
            spawner,
        );
        sup.start().unwrap();
        let written = std::fs::read_to_string(&cfg_path).unwrap();
        assert!(!written.contains("supersecretapikey0000"), "api key must not be in the config file");
        assert!(!written.contains("hunter2password"), "password must not be in the config file");
        assert!(written.contains("ip_address: 127.0.0.1"));
        sup.stop().unwrap();
        let _ = std::fs::remove_dir_all(sup.config.app_dir.parent().unwrap());
    }
}
