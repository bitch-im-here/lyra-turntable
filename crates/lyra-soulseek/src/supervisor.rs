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

use crate::config::{api_key_env_value, random_hex, random_listen_port, SlskdConfig};
use crate::error::{Error, Result};
use crate::redact::redact_secrets;

/// What Lyra needs to launch one slskd child.
#[derive(Clone)]
pub struct SpawnSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Environment overlay including the API key, web credentials and optional Soulseek login.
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
        Self {
            base: Duration::from_millis(500),
            max: Duration::from_secs(30),
            max_restarts: 5,
        }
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

impl Drop for Supervisor {
    fn drop(&mut self) {
        let _ = self.stop();
    }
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

    /// The config of the current (or next) child, with the ports it really uses.
    #[must_use]
    pub fn config(&self) -> &SlskdConfig {
        &self.config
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
            (
                "SLSKD_API_KEY".to_string(),
                api_key_env_value(&self.api_key),
            ),
            ("SLSKD_NO_AUTH".to_string(), "false".to_string()),
            (
                "SLSKD_SLSK_LISTEN_PORT".to_string(),
                self.config.listen_port.to_string(),
            ),
            // Belt-and-suspenders: force the loopback bind via env too.
            ("SLSKD_HTTP_IP_ADDRESS".to_string(), "127.0.0.1".to_string()),
        ];
        let mut secrets = vec![self.api_key.clone()];
        // Lyra uses the API key, so web credentials need only live for one child.
        for (name, value) in [
            ("SLSKD_USERNAME", random_hex::<16>()?),
            ("SLSKD_PASSWORD", random_hex::<32>()?),
            ("SLSKD_JWT_KEY", random_hex::<32>()?),
        ] {
            secrets.push(value.clone());
            envs.push((name.to_string(), value));
        }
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
        // Port-in-use handling: prefer the configured ports, else free ones.
        let port = self.claim_ports()?;

        let spec = self.build_spec()?;
        let child = self.spawner.spawn(&spec).inspect_err(|e| {
            applog::applog!(
                error,
                CRT_SLSK,
                6,
                "slskd failed to spawn",
                P2("error", e.to_string())
            );
        })?;
        applog::applog!(
            info,
            CRT_SLSK,
            4,
            "slskd started",
            P2("pid", child.pid()),
            P2("port", port)
        );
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
        if let Some(child) = self.child.as_mut() {
            if child.is_alive() {
                applog::applog!(info, CRT_SLSK, 7, "slskd stopping", P2("pid", child.pid()));
                child.kill()?;
            }
        }
        self.child = None;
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
        self.claim_ports()?;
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

    /// Poll the REST API until slskd answers an authenticated request. Stops early
    /// when the child exits ([`Error::Exited`]) or `cancel` returns true
    /// ([`Error::Cancelled`]). Used after [`Supervisor::start`] on the real path.
    ///
    /// # Errors
    /// [`Error::Exited`], [`Error::Cancelled`], or the last probe error (usually
    /// [`Error::Transport`]) if slskd never became ready in time.
    pub fn wait_ready(&mut self, timeout: Duration, cancel: &dyn Fn() -> bool) -> Result<()> {
        let mut probe = self.http_probe()?;
        self.wait_until(timeout, cancel, &mut probe)
    }

    /// Readiness check with its own short timeout, so cancel and exit are noticed
    /// within seconds even if slskd accepts a connection but does not answer.
    fn http_probe(&self) -> Result<Box<dyn FnMut() -> Result<()>>> {
        let client = crate::client::SlskdClient::with_timeout(
            self.origin(),
            self.api_key.clone(),
            Duration::from_secs(2),
        )?;
        Ok(Box::new(move || client.application().map(|_| ())))
    }

    fn wait_until(
        &mut self,
        timeout: Duration,
        cancel: &dyn Fn() -> bool,
        probe: &mut dyn FnMut() -> Result<()>,
    ) -> Result<()> {
        let deadline = Instant::now() + timeout;
        loop {
            if cancel() {
                return Err(Error::Cancelled);
            }
            // Check before probing: a refused loopback connect can itself take ~1 s.
            if !self.is_running() {
                applog::applog!(
                    warn,
                    CRT_SLSK,
                    11,
                    "slskd exited while starting",
                    P2("listen_port", self.config.listen_port),
                    P2("log", self.log_path.display().to_string())
                );
                return Err(Error::Exited);
            }
            let last = match probe() {
                Ok(()) => return Ok(()),
                Err(e) => e,
            };
            if Instant::now() >= deadline {
                return Err(last);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Start slskd and wait until it answers. If the child exits during startup
    /// (for example another program took its listen port after Lyra checked it),
    /// start once more on a new listen port.
    ///
    /// # Errors
    /// See [`Supervisor::start`] and [`Supervisor::wait_ready`].
    pub fn start_ready(&mut self, timeout: Duration, cancel: &dyn Fn() -> bool) -> Result<()> {
        self.start_ready_with(timeout, cancel, Self::http_probe)
    }

    fn start_ready_with(
        &mut self,
        timeout: Duration,
        cancel: &dyn Fn() -> bool,
        make_probe: impl Fn(&Self) -> Result<Box<dyn FnMut() -> Result<()>>>,
    ) -> Result<()> {
        if cancel() {
            return Err(Error::Cancelled);
        }
        self.start()?;
        let mut probe = make_probe(self)?;
        match self.wait_until(timeout, cancel, &mut probe) {
            Err(Error::Exited) if !cancel() => {
                let old = self.config.listen_port;
                applog::applog!(
                    warn,
                    CRT_SLSK,
                    12,
                    "retrying the slskd start on a new listen port",
                    P2("listen_port", old)
                );
                self.config.listen_port = std::iter::repeat_with(random_listen_port)
                    .find(|&port| port != old)
                    .unwrap_or(old);
                self.start()?;
                let mut probe = make_probe(self)?;
                self.wait_until(timeout, cancel, &mut probe)
            }
            other => other,
        }
    }

    /// Pick the loopback web port and the Soulseek listen port for the next child.
    fn claim_ports(&mut self) -> Result<u16> {
        let port = claim_port(self.config.web_port).ok_or_else(|| {
            applog::applog!(
                error,
                CRT_SLSK,
                5,
                "no free port for slskd",
                P2("preferred", self.config.web_port)
            );
            Error::PortInUse(self.config.web_port)
        })?;
        self.config.web_port = port;
        let listen = claim_listen_port(self.config.listen_port).ok_or_else(|| {
            applog::applog!(
                error,
                CRT_SLSK,
                13,
                "no free listen port for slskd",
                P2("preferred", self.config.listen_port)
            );
            Error::PortInUse(self.config.listen_port)
        })?;
        if listen != self.config.listen_port {
            applog::applog!(
                info,
                CRT_SLSK,
                14,
                "slskd listen port was reserved or busy, using another",
                P2("preferred", self.config.listen_port),
                P2("used", listen)
            );
        }
        self.config.listen_port = listen;
        Ok(port)
    }
}

/// A Soulseek listen port slskd can bind on all interfaces now: `preferred` if
/// possible, else a random port from the dynamic range that is.
#[must_use]
pub fn claim_listen_port(preferred: u16) -> Option<u16> {
    claim_listen_port_with(preferred, listen_port_free, random_listen_port)
}

fn claim_listen_port_with(
    preferred: u16,
    free: impl Fn(u16) -> bool,
    mut pick: impl FnMut() -> u16,
) -> Option<u16> {
    if free(preferred) {
        return Some(preferred);
    }
    (0..32).map(|_| pick()).find(|&port| free(port))
}

/// Whether `0.0.0.0:port` can be bound right now. Windows refuses ports in its
/// reserved ranges (Hyper-V, WinNAT) and busy ports at bind time. The socket is
/// only bound, never listening, so the check raises no firewall prompt.
fn listen_port_free(port: u16) -> bool {
    use socket2::{Domain, Socket, Type};
    let Ok(socket) = Socket::new(Domain::IPV4, Type::STREAM, None) else {
        return false;
    };
    socket
        .bind(&std::net::SocketAddr::from(([0, 0, 0, 0], port)).into())
        .is_ok()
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
    TcpListener::bind(("127.0.0.1", 0))
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
}

// --- Real OS spawner --------------------------------------------------------

/// Spawns slskd as a real OS process, capturing stdout/stderr to the log file
/// with secrets redacted. On Windows the child gets no console window.
pub struct OsSpawner;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::OsChild;

/// A real child process plus its log-pump threads.
#[cfg(not(windows))]
pub struct OsChild {
    child: std::process::Child,
}

#[cfg(not(windows))]
impl ChildHandle for OsChild {
    fn is_alive(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(Some(_)))
    }
    fn kill(&mut self) -> Result<()> {
        self.child.kill().map_err(|e| Error::Io(e.to_string()))?;
        self.child.wait()?;
        Ok(())
    }
    fn pid(&self) -> u32 {
        self.child.id()
    }
}

#[cfg(not(windows))]
impl Drop for OsChild {
    fn drop(&mut self) {
        if self.is_alive() {
            let _ = self.kill();
        }
    }
}

impl Spawner for OsSpawner {
    fn spawn(&self, spec: &SpawnSpec) -> Result<Box<dyn ChildHandle>> {
        if let Some(parent) = spec.log_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let log = Arc::new(Mutex::new(open_log(&spec.log_path)?));
        let child = OsChild::spawn(spec, &log).map_err(|e| {
            Error::Io(format!(
                "failed to start slskd ({}): {e}",
                spec.program.display()
            ))
        })?;
        if let Ok(mut g) = log.lock() {
            let _ = writeln!(g, "--- slskd started (pid {}) ---", child.pid());
        }
        Ok(Box::new(child))
    }
}

#[cfg(not(windows))]
impl OsChild {
    fn spawn(spec: &SpawnSpec, log: &Arc<Mutex<std::fs::File>>) -> std::io::Result<Self> {
        use std::process::{Command, Stdio};

        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .current_dir(&spec.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in &spec.envs {
            cmd.env(k, v);
        }
        let mut owned = Self {
            child: cmd.spawn()?,
        };
        if let Some(out) = owned.child.stdout.take() {
            pump(out, Arc::clone(log), spec.secrets.clone());
        }
        if let Some(err) = owned.child.stderr.take() {
            pump(err, Arc::clone(log), spec.secrets.clone());
        }
        Ok(owned)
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
    /// born alive (unless `born_dead` says the next ones exit at once); the test
    /// flips `alive` to simulate a crash.
    #[derive(Default)]
    struct FakeSpawner {
        spawns: AtomicU32,
        last_alive: Mutex<Option<Arc<AtomicBool>>>,
        fail_after: Option<u32>,
        born_dead: AtomicU32,
        listen_ports: Mutex<Vec<String>>,
    }
    impl FakeSpawner {
        fn new() -> Arc<Self> {
            Arc::new(Self::default())
        }
        fn alive(&self) -> bool {
            self.last_alive
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|a| a.load(Ordering::SeqCst))
        }
    }
    impl Spawner for FakeSpawner {
        fn spawn(&self, spec: &SpawnSpec) -> Result<Box<dyn ChildHandle>> {
            let n = self.spawns.fetch_add(1, Ordering::SeqCst);
            if let Some(limit) = self.fail_after {
                if n >= limit {
                    return Err(Error::Io("spawn refused".into()));
                }
            }
            if let Some((_, port)) = spec
                .envs
                .iter()
                .find(|(k, _)| k == "SLSKD_SLSK_LISTEN_PORT")
            {
                self.listen_ports.lock().unwrap().push(port.clone());
            }
            let dead = self.born_dead.load(Ordering::SeqCst) > 0;
            if dead {
                self.born_dead.fetch_sub(1, Ordering::SeqCst);
            }
            let alive = Arc::new(AtomicBool::new(!dead));
            *self.last_alive.lock().unwrap() = Some(Arc::clone(&alive));
            Ok(Box::new(FakeChild {
                alive,
                pid: 1000 + n,
            }))
        }
    }

    fn test_config() -> SlskdConfig {
        let dir =
            std::env::temp_dir().join(format!("lyra-sup-{}-{}", std::process::id(), rand_suffix()));
        SlskdConfig::with_data_dir(&dir)
    }

    fn rand_suffix() -> u32 {
        let mut b = [0u8; 4];
        let _ = getrandom::getrandom(&mut b);
        u32::from_le_bytes(b)
    }

    fn fast_policy() -> BackoffPolicy {
        BackoffPolicy {
            base: Duration::from_millis(10),
            max: Duration::from_millis(40),
            max_restarts: 3,
        }
    }

    #[test]
    fn replacing_supervisor_keeps_only_current_shares() {
        let spawner = FakeSpawner::new();
        let mut cfg = test_config();
        let dir = cfg.app_dir.parent().unwrap().to_owned();
        std::fs::create_dir(&dir).unwrap();
        let path = cfg.app_dir.join("lyra-slskd.yml");
        let make = |config| {
            Supervisor::new(
                config,
                "slskd.exe".into(),
                "k".repeat(16),
                None,
                spawner.clone(),
            )
        };
        cfg.shares.push("first-folder".into());
        let mut current = make(cfg.clone());
        current.start().unwrap();
        let first = spawner.last_alive.lock().unwrap().clone().unwrap();
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("first-folder"));

        cfg.shares.clear();
        current = make(cfg);
        assert!(!first.load(Ordering::SeqCst));
        current.start().unwrap();
        assert!(current.is_running());
        let yaml = std::fs::read_to_string(path).unwrap();
        assert!(yaml.contains("directories: []"));
        assert!(!yaml.contains("first-folder"));
        current.stop().unwrap();
        std::fs::remove_dir_all(dir).unwrap();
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
        spawner
            .last_alive
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .store(false, Ordering::SeqCst);
        // First tick after death: records died_at, within backoff → Waiting.
        assert_eq!(sup.supervise_once_at(t0).unwrap(), Supervise::Waiting);
        // Still within backoff.
        assert_eq!(
            sup.supervise_once_at(t0 + Duration::from_millis(5))
                .unwrap(),
            Supervise::Waiting
        );
        // After the backoff window: restart.
        assert_eq!(
            sup.supervise_once_at(t0 + Duration::from_millis(20))
                .unwrap(),
            Supervise::Restarted
        );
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
        .with_policy(BackoffPolicy {
            base: Duration::from_millis(1),
            max: Duration::from_millis(2),
            max_restarts: 2,
        });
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
        let p = BackoffPolicy {
            base: Duration::from_millis(100),
            max: Duration::from_millis(1000),
            max_restarts: 10,
        };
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

    fn sup_with(spawner: &Arc<FakeSpawner>) -> Supervisor {
        Supervisor::new(
            test_config(),
            PathBuf::from("slskd.exe"),
            "k".repeat(16),
            None,
            spawner.clone(),
        )
    }

    fn never() -> bool {
        false
    }

    /// Answers like slskd's API only while the fake child is alive.
    fn probe_of(
        spawner: &Arc<FakeSpawner>,
    ) -> impl Fn(&Supervisor) -> Result<Box<dyn FnMut() -> Result<()>>> {
        let spawner = spawner.clone();
        move |_| {
            let spawner = spawner.clone();
            Ok(Box::new(move || {
                if spawner.alive() {
                    Ok(())
                } else {
                    Err(Error::Transport("refused".into()))
                }
            }))
        }
    }

    #[test]
    fn waiting_stops_as_soon_as_the_child_exits() {
        let spawner = FakeSpawner::new();
        let mut sup = sup_with(&spawner);
        sup.start().unwrap();
        spawner
            .last_alive
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .store(false, Ordering::SeqCst);
        let started = Instant::now();
        let mut probe = || Err(Error::Transport("refused".into()));
        let err = sup
            .wait_until(Duration::from_secs(10), &never, &mut probe)
            .unwrap_err();
        assert!(matches!(err, Error::Exited), "got {err:?}");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
        assert!(
            err.to_string().contains("slskd.log"),
            "the error says where to look: {err}"
        );
        cleanup(&sup);
    }

    #[test]
    fn waiting_can_be_cancelled() {
        let spawner = FakeSpawner::new();
        let mut sup = sup_with(&spawner);
        sup.start().unwrap();
        let mut probe = || Err(Error::Transport("refused".into()));
        let started = Instant::now();
        let err = sup
            .wait_until(Duration::from_secs(10), &|| true, &mut probe)
            .unwrap_err();
        assert!(matches!(err, Error::Cancelled), "got {err:?}");
        assert!(started.elapsed() < Duration::from_secs(2));
        cleanup(&sup);
    }

    #[test]
    fn a_first_start_that_exits_is_retried_once_on_a_new_listen_port() {
        let spawner = FakeSpawner::new();
        spawner.born_dead.store(1, Ordering::SeqCst);
        let mut sup = sup_with(&spawner);
        sup.start_ready_with(Duration::from_secs(10), &never, probe_of(&spawner))
            .unwrap();
        assert_eq!(spawner.spawns.load(Ordering::SeqCst), 2);
        let ports = spawner.listen_ports.lock().unwrap().clone();
        assert_eq!(ports.len(), 2);
        assert_ne!(ports[0], ports[1], "the retry uses another listen port");
        assert!(sup.is_running());
        cleanup(&sup);
    }

    #[test]
    fn a_cancelled_start_does_not_spawn_slskd() {
        let spawner = FakeSpawner::new();
        let mut sup = sup_with(&spawner);
        let err = sup
            .start_ready_with(Duration::from_secs(10), &|| true, probe_of(&spawner))
            .unwrap_err();
        assert!(matches!(err, Error::Cancelled), "got {err:?}");
        assert_eq!(spawner.spawns.load(Ordering::SeqCst), 0);
        cleanup(&sup);
    }

    /// The readiness probe must not inherit the API client's 30 s timeout: a helper
    /// that accepts but never answers would hold up cancel and exit detection.
    #[test]
    fn readiness_probe_gives_up_quickly_on_a_silent_api() {
        let silent = TcpListener::bind(("127.0.0.1", 0)).unwrap(); // loopback: no firewall prompt
        let mut cfg = test_config();
        cfg.web_port = silent.local_addr().unwrap().port();
        let sup = Supervisor::new(
            cfg,
            "slskd.exe".into(),
            "k".repeat(16),
            None,
            FakeSpawner::new(),
        );
        let mut probe = sup.http_probe().unwrap();
        let started = Instant::now();
        assert!(probe().is_err());
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );
        drop(silent);
    }

    fn cleanup(sup: &Supervisor) {
        let _ = std::fs::remove_dir_all(sup.config.app_dir.parent().unwrap());
    }

    #[test]
    fn a_start_that_keeps_exiting_reports_it_after_one_retry() {
        let spawner = FakeSpawner::new();
        spawner.born_dead.store(5, Ordering::SeqCst);
        let mut sup = sup_with(&spawner);
        let started = Instant::now();
        let err = sup
            .start_ready_with(Duration::from_secs(10), &never, probe_of(&spawner))
            .unwrap_err();
        assert!(matches!(err, Error::Exited), "got {err:?}");
        assert_eq!(spawner.spawns.load(Ordering::SeqCst), 2);
        assert!(started.elapsed() < Duration::from_secs(4));
        cleanup(&sup);
    }

    #[test]
    fn listen_port_skips_ports_that_cannot_be_bound() {
        let blocked = [50_100, 50_200];
        let mut picks = [50_200, 50_300].into_iter();
        let port =
            claim_listen_port_with(50_100, |p| !blocked.contains(&p), || picks.next().unwrap());
        assert_eq!(port, Some(50_300));
        assert_eq!(
            claim_listen_port_with(50_400, |_| true, || unreachable!()),
            Some(50_400)
        );
        assert_eq!(claim_listen_port_with(50_400, |_| false, || 50_500), None);
    }

    /// Holds 0.0.0.0:port with a bound, not listening, socket (no firewall prompt).
    fn hold_any_port() -> (socket2::Socket, u16) {
        let socket =
            socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::STREAM, None).unwrap();
        socket
            .bind(&std::net::SocketAddr::from(([0, 0, 0, 0], 0)).into())
            .unwrap();
        let port = socket.local_addr().unwrap().as_socket().unwrap().port();
        (socket, port)
    }

    #[test]
    fn listen_port_check_refuses_a_busy_port() {
        let (_held, port) = hold_any_port();
        assert!(!listen_port_free(port));
    }

    #[test]
    fn start_moves_slskd_off_a_busy_listen_port() {
        let (_held, port) = hold_any_port();
        let spawner = FakeSpawner::new();
        let mut cfg = test_config();
        cfg.listen_port = port;
        let mut sup = Supervisor::new(
            cfg,
            "slskd.exe".into(),
            "k".repeat(16),
            None,
            spawner.clone(),
        );
        sup.start().unwrap();
        let used = spawner.listen_ports.lock().unwrap()[0].clone();
        assert_ne!(used, port.to_string());
        assert!(std::fs::read_to_string(&sup.config_path)
            .unwrap()
            .contains(&format!("listen_port: {used}")));
        sup.stop().unwrap();
        let _ = std::fs::remove_dir_all(sup.config.app_dir.parent().unwrap());
    }

    /// The P-1 case: Windows reserves port ranges (Hyper-V / WinNAT) that cannot be
    /// bound at all. Reads the ranges with `netsh`; skipped when there are none.
    #[cfg(windows)]
    #[test]
    fn listen_port_check_refuses_a_port_windows_reserved() {
        let out = std::process::Command::new("netsh")
            .args(["int", "ipv4", "show", "excludedportrange", "protocol=tcp"])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        // "Administered" ranges (marked `*`) do not block a bind; skip them.
        let reserved = text
            .lines()
            .filter(|line| !line.contains('*'))
            .find_map(|line| {
                let nums: Vec<u16> = line
                    .split_whitespace()
                    .filter_map(|w| w.parse().ok())
                    .collect();
                (nums.len() == 2 && nums[0] >= 49_152).then(|| nums[0])
            });
        let Some(port) = reserved else {
            eprintln!("skipped: no reserved TCP port range in the dynamic range");
            return;
        };
        assert!(!listen_port_free(port), "port {port} is reserved");
    }

    #[test]
    fn spawn_failure_propagates() {
        let spawner = Arc::new(FakeSpawner {
            fail_after: Some(0),
            ..FakeSpawner::default()
        });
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
    fn web_credentials_are_private_and_fresh_per_launch() {
        fn env<'a>(spec: &'a SpawnSpec, name: &str) -> &'a str {
            spec.envs
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.as_str())
                .unwrap_or_else(|| panic!("missing {name}"))
        }

        let cfg = test_config();
        let dir = cfg.app_dir.parent().unwrap().to_owned();
        std::fs::create_dir(&dir).unwrap();
        let mut sup = Supervisor::new(
            cfg,
            "slskd.exe".into(),
            "k".repeat(48),
            None,
            FakeSpawner::new(),
        );
        let first = sup.build_spec().unwrap();
        let second = sup.build_spec().unwrap();
        sup.credentials = Some(("alice".into(), "account-password".into()));
        let signed_in = sup.build_spec().unwrap();
        let yaml = std::fs::read_to_string(&sup.config_path).unwrap();
        std::fs::remove_dir_all(dir).unwrap();

        assert!(yaml.contains("authentication:\n    disabled: false"));
        let mut seen = std::collections::HashSet::from([sup.api_key()]);
        for spec in [&first, &second, &signed_in] {
            let secrets: Vec<_> = spec.secrets.iter().map(String::as_str).collect();
            for key in ["SLSKD_USERNAME", "SLSKD_PASSWORD", "SLSKD_JWT_KEY"] {
                let value = env(spec, key);
                assert!(value.len() >= 32 && value.bytes().all(|b| b.is_ascii_hexdigit()));
                assert!(seen.insert(value), "reused {key}");
                assert!(!yaml.contains(value));
                assert!(!spec.args.iter().any(|arg| arg.contains(value)));
                assert!(redact_secrets(value, &secrets) == crate::redact::PLACEHOLDER);
            }
            assert_eq!(env(spec, "SLSKD_NO_AUTH"), "false");
            assert_eq!(env(spec, "SLSKD_API_KEY"), api_key_env_value(sup.api_key()));
        }
        assert_eq!(env(&signed_in, "SLSKD_SLSK_USERNAME"), "alice");
        assert_eq!(env(&signed_in, "SLSKD_SLSK_PASSWORD"), "account-password");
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
        assert!(
            !written.contains("supersecretapikey0000"),
            "api key must not be in the config file"
        );
        assert!(
            !written.contains("hunter2password"),
            "password must not be in the config file"
        );
        assert!(written.contains("ip_address: 127.0.0.1"));
        sup.stop().unwrap();
        let _ = std::fs::remove_dir_all(sup.config.app_dir.parent().unwrap());
    }
}
