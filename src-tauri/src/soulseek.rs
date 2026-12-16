//! Soulseek plugin commands & events for the webview (S10 / ADR-014).
//!
//! Lyra supervises an **unmodified slskd** binary as a loopback-only sidecar and
//! talks to its REST API; it never links slskd's code. The plugin is **off by
//! default** and does nothing until [`soulseek_enable`] is called. The heavy
//! lifting (REST client, process supervisor, install/verify, credential storage,
//! path safety) lives in the `lyra-soulseek` crate; this file is the thin Tauri
//! seam that wires those to commands + events and runs the polling threads that
//! stream incremental search results and transfer progress to the UI.
//!
//! ## Commands
//! `soulseek_status`, `soulseek_enable`, `soulseek_disable`,
//! `soulseek_set_credentials`, `soulseek_search`, `soulseek_download`,
//! `soulseek_cancel`.
//!
//! ## Events
//! * `soulseek://search/{id}` — incremental grouped results ([`SearchUpdate`]).
//! * `soulseek://transfer` — download progress snapshots ([`TransferSnapshot`]).
//! * `soulseek://import` — a completed file's local path ([`ImportItem`]) for the
//!   S06 library scan.
//!
//! Secrets (Soulseek login, slskd API key) live only in the Windows Credential
//! Manager and the slskd child's environment — never in logs, settings, or the
//! repo (CLAUDE.md §2/§3).

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use lyra_soulseek::models::{group_results, QueueDownloadRequest, ResultGroup, SearchFilters, Transfer};
use lyra_soulseek::{
    config::SLSKD_VERSION, install, Credentials, SlskdClient, SlskdConfig, SoulseekSecrets,
    Supervisor,
};

#[cfg(windows)]
type Store = lyra_soulseek::WindowsCredentialStore;
#[cfg(not(windows))]
type Store = lyra_soulseek::MemoryCredentialStore;

/// How long a search poll thread runs before giving up (slskd stops collecting
/// after ~15 s; we allow a margin).
const SEARCH_POLL_BUDGET: Duration = Duration::from_secs(25);
/// Poll cadence for search results and transfer progress.
const POLL_INTERVAL: Duration = Duration::from_millis(1000);
/// How long to wait for slskd to answer after launch.
const READY_TIMEOUT: Duration = Duration::from_secs(20);

// ---------------------------------------------------------------------------
// Tauri-managed state
// ---------------------------------------------------------------------------

/// Everything the plugin needs while enabled; `None`-valued when disabled.
#[derive(Default)]
struct Inner {
    supervisor: Option<Supervisor>,
    client: Option<SlskdClient>,
    /// Resolved config (ports, dirs). Kept so we can rebuild the supervisor when
    /// credentials change.
    config: Option<SlskdConfig>,
    /// Verified slskd.exe path.
    exe: Option<PathBuf>,
    /// Generated slskd API key (from the credential store).
    api_key: Option<String>,
    /// Per-search cancel flags (id → flag), so disable stops poll threads.
    searches: HashMap<String, Arc<AtomicBool>>,
    /// Transfer-monitor run flag; set to false to stop the monitor thread.
    transfer_monitor: Option<Arc<AtomicBool>>,
}

/// Tauri-managed Soulseek state.
pub struct SoulseekState {
    inner: Mutex<Inner>,
    store: Arc<Store>,
}

impl Default for SoulseekState {
    fn default() -> Self {
        Self { inner: Mutex::new(Inner::default()), store: Arc::new(Store::default_store()) }
    }
}

/// Helper so both Windows and non-Windows stores construct the same way.
trait DefaultStore {
    fn default_store() -> Self;
}
#[cfg(windows)]
impl DefaultStore for lyra_soulseek::WindowsCredentialStore {
    fn default_store() -> Self {
        lyra_soulseek::WindowsCredentialStore
    }
}
#[cfg(not(windows))]
impl DefaultStore for lyra_soulseek::MemoryCredentialStore {
    fn default_store() -> Self {
        lyra_soulseek::MemoryCredentialStore::default()
    }
}

// ---------------------------------------------------------------------------
// Payload shapes (sent to the webview)
// ---------------------------------------------------------------------------

/// Status of the plugin (reply to [`soulseek_status`]).
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SoulseekStatus {
    /// The plugin is enabled (slskd supervised).
    pub enabled: bool,
    /// slskd answered an authenticated request.
    pub running: bool,
    /// slskd version Lyra targets.
    pub slskd_version: String,
    /// Soulseek server connection state (e.g. `"Connected, LoggedIn"`), if known.
    pub server_state: Option<String>,
    /// Whether Soulseek credentials are stored.
    pub has_credentials: bool,
    /// Stored Soulseek username (never the password), so the UI can show the account
    /// even while the plugin is off. `None` when no credentials are stored.
    pub username: Option<String>,
    /// Completed-downloads directory.
    pub downloads_dir: Option<String>,
    /// slskd child pid, if running.
    pub pid: Option<u32>,
}

/// Optional overrides for [`soulseek_enable`].
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EnableConfig {
    /// Loopback web/API port (default 5030; auto-bumped if busy).
    pub web_port: Option<u16>,
    /// Soulseek listen port (default random high port).
    pub listen_port: Option<u16>,
    /// Completed-downloads directory (default `<data>/downloads`).
    pub downloads_dir: Option<String>,
    /// Read-only share folders (default none).
    pub shares: Option<Vec<String>>,
}

/// Incremental search result (event `soulseek://search/{id}`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchUpdate {
    pub id: String,
    pub state: String,
    pub is_complete: bool,
    pub response_count: i32,
    pub file_count: i32,
    pub groups: Vec<ResultGroup>,
    /// True on the terminal emit (completed, stopped or errored).
    pub finished: bool,
}

/// Download progress snapshot (event `soulseek://transfer`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferSnapshot {
    pub transfers: Vec<Transfer>,
}

/// A completed download's local path (event `soulseek://import`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportItem {
    pub path: String,
    pub username: String,
    pub filename: String,
}

/// Progress of a one-time [`soulseek_enable`] (event `soulseek://enable`), so the
/// setup strip can show a real phase/percent instead of a frozen spinner. The
/// phases run in order: `downloading` (first enable only, with bytes when known) →
/// `verifying` → `starting` → `ready`; `error` on any failure, with a coarse
/// `kind` the UI maps to a message (wrong password / port busy / download / other).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnableProgress {
    /// One of `downloading` | `verifying` | `starting` | `ready` | `error`.
    pub phase: String,
    /// Bytes downloaded so far (only during `downloading`).
    pub bytes: Option<u64>,
    /// Total bytes to download, when the server reported a length.
    pub total: Option<u64>,
    /// Coarse failure kind for `error`: `download` | `port` | `auth` | `other`.
    pub kind: Option<String>,
    /// Human-readable detail for `error` (already secret-scrubbed by the backend).
    pub message: Option<String>,
}

impl EnableProgress {
    fn phase(phase: &str) -> Self {
        Self { phase: phase.into(), bytes: None, total: None, kind: None, message: None }
    }
    fn downloading(bytes: u64, total: Option<u64>) -> Self {
        Self { phase: "downloading".into(), bytes: Some(bytes), total, kind: None, message: None }
    }
    fn error(kind: &str, message: String) -> Self {
        Self { phase: "error".into(), bytes: None, total: None, kind: Some(kind.into()), message: Some(message) }
    }
}

/// Classify an enable failure message into a coarse kind the UI maps to copy.
fn classify_enable_error(msg: &str) -> &'static str {
    let m = msg.to_ascii_lowercase();
    if m.contains("download") || m.contains("hash") || m.contains("transport") || m.contains("http") {
        "download"
    } else if m.contains("port") || m.contains("address") || m.contains("bind") {
        "port"
    } else if m.contains("unauthor") || m.contains("password") || m.contains("credential") || m.contains("login") {
        "auth"
    } else {
        "other"
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Current plugin status. Safe to call whether enabled or not.
#[tauri::command]
pub fn soulseek_status(state: State<'_, SoulseekState>) -> SoulseekStatus {
    status_of(&state)
}

/// Shared status builder, callable from the command and from internal callers (the
/// enable path and the launch autostart) that hold a `&SoulseekState`.
fn status_of(state: &SoulseekState) -> SoulseekStatus {
    let mut inner = state.inner.lock().unwrap();
    let creds = state.store.credentials().ok().flatten();
    let has_credentials = creds.is_some();
    // The username is safe to surface (never the password); empty = treat as unset.
    let username = creds.map(|c| c.username).filter(|s| !s.is_empty());
    let enabled = inner.supervisor.is_some();
    let downloads_dir = inner.config.as_ref().map(|c| c.downloads_dir.to_string_lossy().into_owned());
    let pid = inner.supervisor.as_ref().and_then(|s| s.pid());

    // Readiness + server state via the client (best-effort; never blocks long).
    let (running, server_state) = match &inner.client {
        Some(c) => match c.application() {
            Ok(v) => (true, v.get("server").and_then(|s| s.get("state")).and_then(|s| s.as_str()).map(ToString::to_string)),
            Err(_) => (false, None),
        },
        None => (false, None),
    };
    // Reap a dead supervisor's running flag.
    if let Some(sup) = inner.supervisor.as_mut() {
        if !sup.is_running() {
            // leave enabled=true; the monitor/backoff may restart it.
        }
    }

    SoulseekStatus {
        enabled,
        running,
        slskd_version: SLSKD_VERSION.to_string(),
        server_state,
        has_credentials,
        username,
        downloads_dir,
        pid,
    }
}

/// Enable the plugin: download+verify slskd on first use, generate the config,
/// start the sidecar, wait for it to answer, and begin monitoring transfers.
///
/// # Errors
/// Any install / spawn / readiness failure, as a string (rejected promise).
#[tauri::command]
pub fn soulseek_enable(
    app: AppHandle,
    state: State<'_, SoulseekState>,
    cfg: Option<EnableConfig>,
) -> Result<SoulseekStatus, String> {
    // Run the enable steps, emitting `soulseek://enable` phase events as we go, and
    // turning any failure into a classified `error` event before it rejects the
    // promise (so the setup strip can swap to the right message without re-polling).
    match enable_inner(&app, &state, cfg.unwrap_or_default()) {
        Ok(status) => {
            // Persist the user's ON choice so a quit/relaunch auto-starts the sidecar
            // instead of showing first-run setup again (fix-slsk R61).
            let _ = crate::settings::set_soulseek_enabled(&app, true);
            let _ = app.emit("soulseek://enable", &EnableProgress::phase("ready"));
            Ok(status)
        }
        Err(e) => {
            let _ = app.emit("soulseek://enable", &EnableProgress::error(classify_enable_error(&e), e.clone()));
            Err(e)
        }
    }
}

fn enable_inner(
    app: &AppHandle,
    state: &SoulseekState,
    cfg: EnableConfig,
) -> Result<SoulseekStatus, String> {
    let data_dir = data_dir(app)?;
    let install_dir = data_dir.join("bin");

    // 1. Ensure the pinned, verified slskd.exe exists (download on first enable).
    //    Stream byte progress + the post-download phases to `soulseek://enable`.
    let app_dl = app.clone();
    let downloader = move |url: &str, dest: &std::path::Path| {
        install::http_download_with_progress(url, dest, &|bytes, total| {
            let _ = app_dl.emit("soulseek://enable", &EnableProgress::downloading(bytes, total));
        })
    };
    let app_phase = app.clone();
    let exe = install::ensure_slskd_reporting(&install_dir, downloader, &move |ph| {
        let name = match ph {
            install::InstallPhase::Verifying => "verifying",
            install::InstallPhase::Extracting => "verifying",
        };
        let _ = app_phase.emit("soulseek://enable", &EnableProgress::phase(name));
    })
    .map_err(|e| e.to_string())?;

    // 2. Build the config.
    let mut config = SlskdConfig::with_data_dir(&data_dir);
    if let Some(p) = cfg.web_port {
        config.web_port = p;
    }
    if let Some(p) = cfg.listen_port {
        config.listen_port = p;
    }
    if let Some(d) = &cfg.downloads_dir {
        config.downloads_dir = PathBuf::from(d);
    }
    if let Some(shares) = &cfg.shares {
        config.shares = shares.iter().map(PathBuf::from).collect();
    }

    // 3. Generate/reuse the API key, read optional Soulseek credentials.
    let api_key = state.store.api_key_or_create().map_err(|e| e.to_string())?;
    let creds = state.store.credentials().map_err(|e| e.to_string())?;
    let creds_pair = creds.as_ref().map(|c| (c.username.clone(), c.password.clone()));

    // 4. Build + start the supervisor.
    let _ = app.emit("soulseek://enable", &EnableProgress::phase("starting"));
    let mut sup = Supervisor::new(
        config.clone(),
        exe.clone(),
        api_key.clone(),
        creds_pair,
        Arc::new(lyra_soulseek::OsSpawner),
    );
    sup.start().map_err(|e| e.to_string())?;
    // The supervisor may have bumped the web port if the preferred one was busy.
    let origin = sup.origin();
    config.web_port = port_from_origin(&origin).unwrap_or(config.web_port);
    sup.wait_ready(READY_TIMEOUT).map_err(|e| e.to_string())?;

    let client = SlskdClient::new(origin, api_key.clone()).map_err(|e| e.to_string())?;

    // 5. Store runtime + start the transfer monitor.
    {
        let mut inner = state.inner.lock().unwrap();
        // Stop any previous monitor before replacing it.
        if let Some(flag) = inner.transfer_monitor.take() {
            flag.store(false, Ordering::SeqCst);
        }
        inner.supervisor = Some(sup);
        inner.client = Some(client.clone());
        inner.config = Some(config.clone());
        inner.exe = Some(exe);
        inner.api_key = Some(api_key);

        let flag = Arc::new(AtomicBool::new(true));
        inner.transfer_monitor = Some(Arc::clone(&flag));
        spawn_transfer_monitor(app.clone(), client, config.downloads_dir.clone(), flag);
    }

    Ok(status_of(state))
}

/// Disable the plugin: stop poll threads, the transfer monitor, and the sidecar.
///
/// # Errors
/// If stopping the child fails.
#[tauri::command]
pub fn soulseek_disable(app: AppHandle, state: State<'_, SoulseekState>) -> Result<(), String> {
    // Persist the OFF choice first so a crash right after this still relaunches off
    // (fix-slsk R61). Credentials are kept, so the tabs (not setup) show next time.
    let _ = crate::settings::set_soulseek_enabled(&app, false);
    let mut inner = state.inner.lock().unwrap();
    // Cancel all search poll threads.
    for (_, flag) in inner.searches.drain() {
        flag.store(true, Ordering::SeqCst);
    }
    // Stop the transfer monitor.
    if let Some(flag) = inner.transfer_monitor.take() {
        flag.store(false, Ordering::SeqCst);
    }
    // Stop the sidecar.
    if let Some(mut sup) = inner.supervisor.take() {
        sup.stop().map_err(|e| e.to_string())?;
    }
    inner.client = None;
    Ok(())
}

/// Auto-start the slskd sidecar at app launch when the user left the plugin ON and
/// credentials are stored (fix-slsk R61). Runs on a background thread so opening
/// Lyra is never blocked (slskd readiness can take a few seconds); if slskd is not
/// yet installed this would download it once, otherwise it just starts it. Does
/// nothing when the plugin was off or no credentials exist.
pub fn autostart(app: &AppHandle) {
    if !crate::settings::load(app).soulseek_enabled {
        return;
    }
    let app = app.clone();
    std::thread::Builder::new()
        .name("lyra-slsk-autostart".into())
        .spawn(move || {
            let state = app.state::<SoulseekState>();
            // No credentials → nothing to log in with; leave it off (setup will show).
            if state.store.credentials().ok().flatten().is_none() {
                return;
            }
            // Already running (shouldn't happen at launch) → skip.
            if state.inner.lock().unwrap().supervisor.is_some() {
                return;
            }
            let _ = enable_inner(&app, &state, EnableConfig::default());
        })
        .ok();
}

/// Store the Soulseek username+password (Windows Credential Manager) and, if the
/// sidecar is running, restart it so slskd logs in with the new credentials.
/// The values are never logged or written to the repo/config.
///
/// # Errors
/// On a credential-store or restart failure.
#[tauri::command]
pub fn soulseek_set_credentials(
    app: AppHandle,
    state: State<'_, SoulseekState>,
    username: String,
    password: String,
) -> Result<(), String> {
    if username.trim().is_empty() {
        return Err("username is required".into());
    }
    state
        .store
        .set_credentials(&Credentials { username, password })
        .map_err(|e| e.to_string())?;

    // If running, rebuild the supervisor with the new credentials.
    let needs_restart = {
        let inner = state.inner.lock().unwrap();
        inner.supervisor.is_some()
    };
    if needs_restart {
        restart_with_current_credentials(&app, &state)?;
    }
    Ok(())
}

/// Start a search. Returns the slskd-assigned search id; incremental grouped
/// results stream on `soulseek://search/{id}` until the search completes.
///
/// # Errors
/// If the plugin is disabled or slskd rejects the search.
#[tauri::command]
pub fn soulseek_search(
    app: AppHandle,
    state: State<'_, SoulseekState>,
    query: String,
    filters: Option<SearchFilters>,
) -> Result<String, String> {
    if query.trim().is_empty() {
        return Err("query is required".into());
    }
    let filters = filters.unwrap_or_default();
    let client = client_of(&state)?;

    let created = client
        .create_search(&lyra_soulseek::SearchRequest { search_text: query, ..Default::default() })
        .map_err(|e| e.to_string())?;
    let id = created.id.clone();

    let cancel = Arc::new(AtomicBool::new(false));
    state.inner.lock().unwrap().searches.insert(id.clone(), Arc::clone(&cancel));
    spawn_search_poller(app, client, id.clone(), filters, cancel);
    Ok(id)
}

/// Enqueue one or more files from `user` for download. Returns the slskd transfer
/// ids (one per file). Progress streams on `soulseek://transfer`; on completion
/// the local path arrives on `soulseek://import`.
///
/// # Errors
/// If the plugin is disabled or the enqueue fails.
#[tauri::command]
pub fn soulseek_download(
    state: State<'_, SoulseekState>,
    user: String,
    files: Vec<QueueDownloadRequest>,
) -> Result<Vec<String>, String> {
    if files.is_empty() {
        return Err("no files to download".into());
    }
    let client = client_of(&state)?;
    client.enqueue_downloads(&user, &files).map_err(|e| e.to_string())?;

    // Read back the created transfers' ids for the files we just queued.
    let wanted: HashSet<&str> = files.iter().map(|f| f.filename.as_str()).collect();
    let ids = match client.downloads_for(&user) {
        Ok(ud) => ud
            .directories
            .iter()
            .flat_map(|d| d.files.iter())
            .filter(|t| wanted.contains(t.filename.as_str()))
            .map(|t| t.id.clone())
            .collect(),
        // Enqueue succeeded; if the read-back momentarily fails, return empty and
        // let the transfer monitor surface the ids via events.
        Err(_) => Vec::new(),
    };
    Ok(ids)
}

/// Cancel a download by its slskd transfer id. The owning username is resolved
/// from the current downloads list, so the single-id signature is honoured.
///
/// # Errors
/// If the plugin is disabled, the id is unknown, or the cancel fails.
#[tauri::command]
pub fn soulseek_cancel(state: State<'_, SoulseekState>, id: String) -> Result<(), String> {
    let client = client_of(&state)?;
    let users = client.downloads().map_err(|e| e.to_string())?;
    let owner = users
        .iter()
        .flat_map(|u| u.directories.iter().flat_map(|d| d.files.iter()))
        .find(|t| t.id == id)
        .map(|t| t.username.clone());
    match owner {
        Some(user) => client.cancel_download(&user, &id, true).map_err(|e| e.to_string()),
        None => Err(format!("no active download with id {id}")),
    }
}

/// Remove every completed (succeeded / errored / cancelled) download from slskd so
/// "Clear finished" rows do not reappear on the next `soulseek://transfer` snapshot
/// (closes the backend gap flagged in design-007). In-progress and queued transfers
/// are left alone. Returns the number of rows removed.
///
/// # Errors
/// If the plugin is disabled or the remove request fails.
#[tauri::command]
pub fn soulseek_clear_finished(state: State<'_, SoulseekState>) -> Result<usize, String> {
    let client = client_of(&state)?;
    // Count what will be removed from the current snapshot (completed = not active/queued).
    let before = client.downloads().map_err(|e| e.to_string())?;
    let removed = lyra_soulseek::UserDownloads::flatten(&before)
        .iter()
        .filter(|t| t.is_complete())
        .count();
    client.remove_completed_downloads().map_err(|e| e.to_string())?;
    Ok(removed)
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/// The Soulseek data dir under the app config dir (isolated by `LYRA_CONFIG_DIR`
/// in tests via `crate::settings::config_dir`).
fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::settings::config_dir(app)?.join("soulseek");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn client_of(state: &State<'_, SoulseekState>) -> Result<SlskdClient, String> {
    state
        .inner
        .lock()
        .unwrap()
        .client
        .clone()
        .ok_or_else(|| "Soulseek plugin is not enabled".to_string())
}

fn port_from_origin(origin: &str) -> Option<u16> {
    origin.rsplit(':').next().and_then(|p| p.parse().ok())
}

/// Rebuild + restart the sidecar using the stored runtime and the current
/// credentials (used after `set_credentials`).
fn restart_with_current_credentials(
    app: &AppHandle,
    state: &State<'_, SoulseekState>,
) -> Result<(), String> {
    let (config, exe, api_key, creds_pair) = {
        let mut inner = state.inner.lock().unwrap();
        if let Some(mut sup) = inner.supervisor.take() {
            let _ = sup.stop();
        }
        if let Some(flag) = inner.transfer_monitor.take() {
            flag.store(false, Ordering::SeqCst);
        }
        let config = inner.config.clone().ok_or("no stored config")?;
        let exe = inner.exe.clone().ok_or("no stored exe")?;
        let api_key = inner.api_key.clone().ok_or("no stored api key")?;
        let creds = state.store.credentials().map_err(|e| e.to_string())?;
        (config, exe, api_key, creds.map(|c| (c.username, c.password)))
    };

    let mut sup = Supervisor::new(config.clone(), exe, api_key.clone(), creds_pair, Arc::new(lyra_soulseek::OsSpawner));
    sup.start().map_err(|e| e.to_string())?;
    let origin = sup.origin();
    sup.wait_ready(READY_TIMEOUT).map_err(|e| e.to_string())?;
    let client = SlskdClient::new(origin, api_key).map_err(|e| e.to_string())?;

    let mut inner = state.inner.lock().unwrap();
    inner.supervisor = Some(sup);
    inner.client = Some(client.clone());
    let flag = Arc::new(AtomicBool::new(true));
    inner.transfer_monitor = Some(Arc::clone(&flag));
    spawn_transfer_monitor(app.clone(), client, config.downloads_dir.clone(), flag);
    Ok(())
}

/// Poll a search and emit grouped, filtered results until it completes, the
/// budget elapses, or it is cancelled.
fn spawn_search_poller(
    app: AppHandle,
    client: SlskdClient,
    id: String,
    filters: SearchFilters,
    cancel: Arc<AtomicBool>,
) {
    let channel = format!("soulseek://search/{id}");
    std::thread::Builder::new()
        .name("lyra-slsk-search".into())
        .spawn(move || {
            let start = Instant::now();
            let mut errors = 0u32;
            loop {
                if cancel.load(Ordering::SeqCst) {
                    break;
                }
                match client.get_search(&id, true) {
                    Ok(search) => {
                        errors = 0;
                        let finished = search.completed();
                        let update = SearchUpdate {
                            id: id.clone(),
                            state: search.state.clone(),
                            is_complete: search.is_complete,
                            response_count: search.response_count,
                            file_count: search.file_count,
                            groups: group_results(&search, &filters),
                            finished,
                        };
                        let _ = app.emit(&channel, &update);
                        if finished {
                            break;
                        }
                    }
                    Err(_) => {
                        errors += 1;
                        if errors >= 5 {
                            break;
                        }
                    }
                }
                if start.elapsed() > SEARCH_POLL_BUDGET {
                    // Emit a final snapshot marked finished so the UI stops spinning.
                    if let Ok(search) = client.get_search(&id, true) {
                        let _ = app.emit(
                            &channel,
                            &SearchUpdate {
                                id: id.clone(),
                                state: search.state.clone(),
                                is_complete: search.is_complete,
                                response_count: search.response_count,
                                file_count: search.file_count,
                                groups: group_results(&search, &filters),
                                finished: true,
                            },
                        );
                    }
                    break;
                }
                std::thread::sleep(POLL_INTERVAL);
            }
        })
        .ok();
}

/// Poll all downloads, emit snapshots, and fire an import event the first time a
/// transfer completes successfully.
fn spawn_transfer_monitor(
    app: AppHandle,
    client: SlskdClient,
    downloads_dir: PathBuf,
    run: Arc<AtomicBool>,
) {
    std::thread::Builder::new()
        .name("lyra-slsk-transfers".into())
        .spawn(move || {
            let mut imported: HashSet<String> = HashSet::new();
            while run.load(Ordering::SeqCst) {
                if let Ok(users) = client.downloads() {
                    let transfers = lyra_soulseek::UserDownloads::flatten(&users);
                    let _ = app.emit("soulseek://transfer", &TransferSnapshot { transfers: transfers.clone() });

                    for t in &transfers {
                        if t.succeeded() && imported.insert(t.id.clone()) {
                            let path = lyra_soulseek::import::resolve_completed_path(
                                &downloads_dir,
                                &t.filename,
                                t.size,
                            );
                            if let Some(p) = path {
                                let _ = app.emit(
                                    "soulseek://import",
                                    &ImportItem {
                                        path: p.to_string_lossy().into_owned(),
                                        username: t.username.clone(),
                                        filename: t.filename.clone(),
                                    },
                                );
                            }
                        }
                    }
                }
                std::thread::sleep(POLL_INTERVAL);
            }
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_enable_error_buckets_messages() {
        assert_eq!(classify_enable_error("download failed for https://…"), "download");
        assert_eq!(classify_enable_error("HashMismatch: expected .. actual .."), "download");
        assert_eq!(classify_enable_error("address already in use (port 5030)"), "port");
        assert_eq!(classify_enable_error("could not bind listen port"), "port");
        assert_eq!(classify_enable_error("Unauthorized"), "auth");
        assert_eq!(classify_enable_error("bad password / login refused"), "auth");
        assert_eq!(classify_enable_error("something else entirely"), "other");
    }

    #[test]
    fn enable_progress_serializes_camel_case() {
        let v = serde_json::to_value(EnableProgress::downloading(100, Some(200))).unwrap();
        assert_eq!(v["phase"], "downloading");
        assert_eq!(v["bytes"], 100);
        assert_eq!(v["total"], 200);
        let e = serde_json::to_value(EnableProgress::error("port", "busy".into())).unwrap();
        assert_eq!(e["phase"], "error");
        assert_eq!(e["kind"], "port");
        assert_eq!(e["message"], "busy");
        let r = serde_json::to_value(EnableProgress::phase("ready")).unwrap();
        assert_eq!(r["phase"], "ready");
        assert!(r["bytes"].is_null());
    }
}

/// Called from the app's exit handler so a leftover slskd child never outlives
/// Lyra (CLAUDE.md §3: kill only processes we started).
pub fn shutdown_on_exit(state: &SoulseekState) {
    let mut inner = state.inner.lock().unwrap();
    for (_, flag) in inner.searches.drain() {
        flag.store(true, Ordering::SeqCst);
    }
    if let Some(flag) = inner.transfer_monitor.take() {
        flag.store(false, Ordering::SeqCst);
    }
    if let Some(mut sup) = inner.supervisor.take() {
        let _ = sup.stop();
    }
}
