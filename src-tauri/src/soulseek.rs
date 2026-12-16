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

use lyra_soulseek::models::{
    filter_result_groups, group_results, QueueDownloadRequest, ResultGroup, SearchFilters, Transfer,
};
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

/// Upper bound on the number of files shipped to the UI in one `soulseek://search`
/// event (mem-001). slskd can return tens of thousands of files for a broad query
/// (Hoai saw 15.6k), but the list only renders a ~120-row window + "Show more", and
/// the Rust poller re-emits the WHOLE grouped set every second. Shipping a 5 MB
/// payload every poll ballooned the WebView2 renderer to ~1 GB (the IPC string
/// buffers / JSON re-parsing are native WebView2 memory, not the small JS heap).
/// Capping the emitted set to this many files cuts each emit to well under 1 MB
/// while `response_count` / `file_count` still report slskd's true totals. Overridable
/// with `LYRA_SLSK_EMIT_CAP` (0 or huge = effectively uncapped — used by the
/// before/after memory benchmark; never set in normal use).
const EMIT_FILE_CAP: usize = 2000;

/// Resolve the per-emit file cap: `LYRA_SLSK_EMIT_CAP` if set (0 ⇒ usize::MAX),
/// else [`EMIT_FILE_CAP`].
fn emit_file_cap() -> usize {
    match std::env::var("LYRA_SLSK_EMIT_CAP") {
        Ok(v) => match v.trim().parse::<usize>() {
            Ok(0) => usize::MAX,
            Ok(n) => n,
            Err(_) => EMIT_FILE_CAP,
        },
        Err(_) => EMIT_FILE_CAP,
    }
}

/// Truncate `groups` so at most `cap` files are kept (folders/groups emptied by the
/// cap are dropped). Returns the capped groups, the number of files kept, and whether
/// anything was dropped. Group order and within-group order are preserved, so the
/// kept prefix is stable across polls (slskd appends responses) — which lets the
/// poller skip re-emitting an unchanged capped set.
fn cap_groups(groups: Vec<ResultGroup>, cap: usize) -> (Vec<ResultGroup>, usize, bool) {
    if cap == usize::MAX {
        let kept: usize = groups.iter().map(|g| g.file_count).sum();
        return (groups, kept, false);
    }
    let mut out: Vec<ResultGroup> = Vec::new();
    let mut total = 0usize;
    let mut truncated = false;
    for mut g in groups {
        if total >= cap {
            truncated = true;
            break;
        }
        let mut folders: Vec<lyra_soulseek::models::ResultFolder> = Vec::new();
        let mut kept_in_group = 0usize;
        for mut fol in g.folders {
            if total >= cap {
                truncated = true;
                break;
            }
            let room = cap - total;
            if fol.files.len() > room {
                fol.files.truncate(room);
                truncated = true;
            }
            total += fol.files.len();
            kept_in_group += fol.files.len();
            folders.push(fol);
        }
        if kept_in_group > 0 {
            g.folders = folders;
            g.file_count = kept_in_group;
            out.push(g);
        }
    }
    (out, total, truncated)
}

/// Build the `soulseek://search/{id}` payload for a full (unfiltered) grouped result:
/// apply `filters` to the WHOLE set first (so the chips decide what's kept), count the
/// matches, THEN cap at `cap` so the emit stays small (mem-001). Returns the payload
/// plus a coalesce signature keyed on the EMITTED content `(kept, group_count)` — the
/// poller skips re-emitting when that is unchanged, while the terminal emit always
/// fires with the true `match_count`.
fn build_update(
    id: &str,
    meta: &SearchMeta,
    full_groups: &[ResultGroup],
    filters: &SearchFilters,
    cap: usize,
) -> (SearchUpdate, (usize, usize)) {
    let (filtered, match_count) = filter_result_groups(full_groups, filters);
    let (groups, kept, truncated) = cap_groups(filtered, cap);
    let sig = (kept, groups.len());
    let update = SearchUpdate {
        id: id.to_string(),
        state: meta.state.clone(),
        is_complete: meta.is_complete,
        response_count: meta.response_count,
        file_count: meta.file_count,
        groups,
        finished: meta.finished,
        truncated,
        match_count: match_count as i32,
    };
    (update, sig)
}

// ---------------------------------------------------------------------------
// Tauri-managed state
// ---------------------------------------------------------------------------

/// Per-search live state, shared between the poll thread and
/// [`soulseek_set_search_filters`] (mem-002). Holds the cancel flag, the current
/// quality filters, and the latest FULL (unfiltered) grouped result so toggling a
/// chip can re-filter + re-emit from it with no new network search.
#[derive(Clone, Default)]
struct SearchHandle {
    /// Set true to stop the poll thread.
    cancel: Arc<AtomicBool>,
    /// Current quality filters (applied before the emit cap). The UI updates these
    /// via `soulseek_set_search_filters`.
    filters: Arc<Mutex<SearchFilters>>,
    /// The latest FULL unfiltered grouped result the poller has seen, so a filter
    /// toggle re-emits from it without re-querying slskd. `None` until the first poll.
    latest: Arc<Mutex<Option<Vec<ResultGroup>>>>,
    /// The latest raw `(state, is_complete, response_count, file_count)` so a
    /// re-emit on a filter change carries honest counts and the right `finished` flag.
    meta: Arc<Mutex<SearchMeta>>,
}

/// The slskd-side counters for the latest poll (so a filter-change re-emit matches
/// what the live stream last reported).
#[derive(Clone, Default)]
struct SearchMeta {
    state: String,
    is_complete: bool,
    response_count: i32,
    file_count: i32,
    finished: bool,
}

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
    /// Per-search live state (id → handle), so disable stops poll threads and chip
    /// toggles can re-filter the latest full result.
    searches: HashMap<String, SearchHandle>,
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
    /// True when `groups` is a capped subset of the full result set (more files
    /// matched than were shipped to the UI — see [`EMIT_FILE_CAP`]). `file_count`
    /// still reports the true total so the counter stays honest.
    pub truncated: bool,
    /// Files matching the active quality filters across the WHOLE result set, BEFORE
    /// the emit cap (mem-002). When filters are active and this exceeds the shipped
    /// file count the UI shows "showing N of `match_count` matching files". With no
    /// filter active it equals `file_count`.
    pub match_count: i32,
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
    // TEST-ONLY (mem-001): in the renderer-memory benchmark report a "running, logged
    // in" status so the UI shows the (enabled) search box without a real slskd/login.
    if std::env::var("LYRA_E2E").is_ok() && std::env::var("LYRA_SLSK_MEMTEST_FILES").is_ok() {
        return SoulseekStatus {
            enabled: true,
            running: true,
            slskd_version: SLSKD_VERSION.to_string(),
            server_state: Some("Connected, LoggedIn".into()),
            has_credentials: true,
            username: Some("mem_test".into()),
            downloads_dir: None,
            pid: None,
        };
    }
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
    // Resolve the completed-downloads folder (slsk-polish task 3): default to
    // `<Music>\Lyra Soulseek`, keep an existing user choice, and migrate an empty old
    // AppData default. The resolved path is persisted so it survives a quit/relaunch
    // (autostart used to reset it to the AppData default every launch).
    {
        let old_default = data_dir.join("downloads"); // the pre-task-3 default
        let music_default = music_base(app)
            .map(|m| m.join("Lyra Soulseek"))
            .unwrap_or_else(|| old_default.clone());
        let stored = crate::settings::load(app).soulseek_downloads_dir;
        let has_files = dir_has_files(&old_default);
        let resolved = decide_downloads_dir(
            cfg.downloads_dir.as_deref(),
            stored.as_deref(),
            &old_default,
            &music_default,
            has_files,
        );
        crate::settings::set_soulseek_downloads_dir(app, &resolved.to_string_lossy());
        config.downloads_dir = resolved;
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
    for (_, handle) in inner.searches.drain() {
        handle.cancel.store(true, Ordering::SeqCst);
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
    // TEST-ONLY (mem-001): with LYRA_E2E=1 and LYRA_SLSK_MEMTEST_FILES=<n>, a search
    // returns a synthetic id and streams n fake files over the real IPC path — so the
    // REAL UI (which subscribes to the returned id) renders a huge result with no
    // network / slskd / credentials, for the renderer-memory benchmark.
    if std::env::var("LYRA_E2E").is_ok() {
        if let Ok(files) = std::env::var("LYRA_SLSK_MEMTEST_FILES").map(|v| v.trim().parse::<usize>()) {
            if let Ok(files) = files {
                let ticks = std::env::var("LYRA_SLSK_MEMTEST_TICKS").ok()
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .unwrap_or(20);
                use std::sync::atomic::AtomicU64;
                static MEMTEST_SEQ: AtomicU64 = AtomicU64::new(0);
                let id = format!("mem-test-{}", MEMTEST_SEQ.fetch_add(1, Ordering::SeqCst));
                // Register a handle so the memory benchmark can toggle filters via
                // `soulseek_set_search_filters` on this synthetic search too (mem-002).
                let handle = SearchHandle::default();
                state.inner.lock().unwrap().searches.insert(id.clone(), handle.clone());
                spawn_fake_emitter(app, handle, id.clone(), files, ticks);
                return Ok(id);
            }
        }
    }
    let filters = filters.unwrap_or_default();
    let client = client_of(&state)?;

    let created = client
        .create_search(&lyra_soulseek::SearchRequest { search_text: query, ..Default::default() })
        .map_err(|e| e.to_string())?;
    let id = created.id.clone();

    // Seed the handle with the initial filters (usually none — the UI filters by
    // toggling chips, which call `soulseek_set_search_filters`).
    let handle = SearchHandle::default();
    *handle.filters.lock().unwrap() = filters;
    state.inner.lock().unwrap().searches.insert(id.clone(), handle.clone());
    spawn_search_poller(app, client, id.clone(), handle);
    Ok(id)
}

/// Update the quality filters for an in-flight (or just-finished) search and re-emit
/// its latest FULL result through the normal `soulseek://search/{id}` path, filtered
/// BEFORE the emit cap (mem-002). The chips call this so a broad query ("taylor":
/// mostly MP3) can turn FLAC on and get the FLAC files slskd holds even when they sit
/// past the first 2000 files — the whole result is filtered first, then capped.
///
/// No new network search runs: it re-filters the poller's cached full result. Safe to
/// call for a completed search (the handle and its latest result are kept until the
/// plugin is disabled), and a no-op if the id is unknown.
///
/// # Errors
/// Never returns `Err` today; the signature is `Result` for forward compatibility.
#[tauri::command]
pub fn soulseek_set_search_filters(
    app: AppHandle,
    state: State<'_, SoulseekState>,
    id: String,
    filters: Option<SearchFilters>,
) -> Result<(), String> {
    let filters = filters.unwrap_or_default();
    // Clone the Arc-backed handle out of the map so we don't hold the Inner lock while
    // filtering/emitting.
    let handle = state.inner.lock().unwrap().searches.get(&id).cloned();
    let Some(handle) = handle else { return Ok(()) };

    *handle.filters.lock().unwrap() = filters.clone();

    // Re-emit immediately from the latest full result, if we have one yet.
    let full = handle.latest.lock().unwrap().clone();
    if let Some(full) = full {
        let meta = handle.meta.lock().unwrap().clone();
        let cap = emit_file_cap();
        let (update, _sig) = build_update(&id, &meta, &full, &filters, cap);
        let _ = app.emit(&format!("soulseek://search/{id}"), &update);
    }
    Ok(())
}

/// TEST-ONLY (mem-001): synthesise a `files`-file grouped result and stream it over
/// the REAL `soulseek://search/{id}` IPC path in `ticks` growing emits — exactly what
/// the live poller does, but with no network / slskd / credentials — so the renderer's
/// memory under a huge search can be measured. Guarded by `LYRA_E2E=1`; refuses
/// otherwise so it is never a backdoor in a shipped build.
///
/// # Errors
/// If `LYRA_E2E` is not set.
#[tauri::command]
pub fn soulseek_test_emit_search(
    app: AppHandle,
    state: State<'_, SoulseekState>,
    files: usize,
    ticks: usize,
) -> Result<String, String> {
    if std::env::var("LYRA_E2E").is_err() {
        return Err("soulseek_test_emit_search is test-only (set LYRA_E2E=1)".into());
    }
    let id = "mem-test".to_string();
    let handle = SearchHandle::default();
    state.inner.lock().unwrap().searches.insert(id.clone(), handle.clone());
    spawn_fake_emitter(app, handle, id.clone(), files, ticks);
    Ok(id)
}

/// Stream a synthetic `files`-file result over `soulseek://search/{id}` in `ticks`
/// growing emits (the real IPC path, cap applied). Shared by the test command and the
/// `LYRA_SLSK_MEMTEST_FILES` hook in [`soulseek_search`], so the REAL UI (which
/// subscribes to that id) renders it exactly as a live search.
fn spawn_fake_emitter(app: AppHandle, handle: SearchHandle, id: String, files: usize, ticks: usize) {
    let channel = format!("soulseek://search/{id}");
    let cap = emit_file_cap();
    let ticks = ticks.max(1);
    std::thread::Builder::new()
        .name("lyra-slsk-memtest".into())
        .spawn(move || {
            let all = gen_fake_groups(files);
            let total_files = files as i32;
            // Mirror the real poller's coalesce so the benchmark reflects shipped behaviour.
            let mut last_sig: Option<(usize, usize)> = None;
            for t in 1..=ticks {
                let frac = t as f64 / ticks as f64;
                let n = (((all.len() as f64) * frac).ceil() as usize).clamp(1, all.len());
                let slice: Vec<ResultGroup> = all[..n].to_vec();
                let finished = t == ticks;
                let fc = if finished { total_files } else { ((total_files as f64) * frac) as i32 };
                let meta = SearchMeta {
                    state: if finished { "Completed" } else { "InProgress" }.into(),
                    is_complete: finished,
                    response_count: n as i32,
                    file_count: fc,
                    finished,
                };
                // Publish the latest full result + meta so a filter toggle re-emits
                // from it (mem-002), then apply the current filters before the cap.
                *handle.latest.lock().unwrap() = Some(slice.clone());
                *handle.meta.lock().unwrap() = meta.clone();
                let filters = handle.filters.lock().unwrap().clone();
                let (update, sig) = build_update(&id, &meta, &slice, &filters, cap);
                if !finished && last_sig == Some(sig) {
                    std::thread::sleep(Duration::from_millis(800));
                    continue;
                }
                last_sig = Some(sig);
                let _ = app.emit(&channel, &update);
                std::thread::sleep(Duration::from_millis(800));
            }
        })
        .ok();
}

/// Build a realistic grouped result of ~`target` files (users → folders → files with
/// full remote backslash paths), mirroring what `group_results` produces from slskd.
fn gen_fake_groups(target: usize) -> Vec<ResultGroup> {
    use lyra_soulseek::models::{ResultFile, ResultFolder};
    let mut groups = Vec::new();
    let mut files = 0usize;
    let mut u = 0usize;
    while files < target {
        let username = format!("soulseek_user_{u}_{}", (u * 7919) % 100000);
        let n_folders = 1 + (u % 3);
        let mut folders: Vec<ResultFolder> = Vec::new();
        let mut group_files = 0usize;
        for f in 0..n_folders {
            if files >= target {
                break;
            }
            let album = format!("Artist Name {u}-{f} - Some Fairly Long Album Title [FLAC 24-96]");
            let folder = format!("@@user\\Music\\Lossless\\{username}\\{album}");
            let n_files = 6 + ((u + f) % 18);
            let mut ff: Vec<ResultFile> = Vec::new();
            for i in 0..n_files {
                if files >= target {
                    break;
                }
                let name = format!("{:02} - A Reasonably Long Track Title That People Use {u}.{i}.flac", i + 1);
                ff.push(ResultFile {
                    filename: format!("{folder}\\{name}"),
                    name,
                    format: "FLAC".into(),
                    size: 40_000_000 + ((u * 131 + i) % 60) as i64 * 1_000_000,
                    bit_rate: None,
                    bit_depth: Some(24),
                    sample_rate: Some(96000),
                    length: Some(180 + ((u + i) % 240) as i32),
                    is_variable_bit_rate: None,
                });
                files += 1;
                group_files += 1;
            }
            folders.push(ResultFolder { folder, files: ff });
        }
        groups.push(ResultGroup {
            username,
            has_free_upload_slot: u % 2 == 0,
            queue_length: (u % 5) as i64,
            upload_speed: 1_000_000 + (u % 9) as i64 * 500_000,
            folders,
            file_count: group_files,
        });
        u += 1;
    }
    groups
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

/// Library roots the Soulseek share picker offers as read-only share candidates
/// (slsk-polish task 1). The list is the union of (a) folders the user has pointed
/// Lyra's Library scan at (persisted in `settings.library_roots`) and (b) the parent
/// folders of files in the user's playlists, de-duplicated and collapsed so a folder
/// never appears alongside one of its own subfolders. Only existing directories are
/// returned. Default stays no shares — the picker shows these unchecked; this command
/// never touches a shared folder, it only reports candidate paths.
#[tauri::command]
pub fn soulseek_library_roots(
    app: AppHandle,
    library: State<'_, crate::library::LibraryState>,
) -> Vec<String> {
    let settings = crate::settings::load(&app);
    // Scan roots first (they are the truest "library roots"), then playlist file dirs.
    let mut candidates: Vec<String> = settings.library_roots.clone();
    for p in crate::library::all_playlist_paths(&app, &library) {
        if let Some(dir) = parent_dir_of(&p) {
            candidates.push(dir);
        }
    }
    collapse_roots(candidates)
        .into_iter()
        .filter(|d| std::path::Path::new(d).is_dir())
        .collect()
}

/// The parent directory of a local file path, or `None` for a URL/stream (anything
/// with a `://` scheme) or a path with no parent. Used to turn playlist file paths
/// into candidate share roots.
fn parent_dir_of(path: &str) -> Option<String> {
    if path.contains("://") {
        return None; // radio / network stream, not a local folder
    }
    std::path::Path::new(path)
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
}

/// Lowercased, separator-normalized path segments for case-insensitive ancestor
/// comparison (Windows paths are case-insensitive and mix `\`/`/`).
fn norm_segments(p: &str) -> Vec<String> {
    p.split(['\\', '/'])
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect()
}

/// De-duplicate `dirs` (case-insensitively, preserving first-seen order) and drop any
/// entry that is a descendant of another entry, so `D:\Music` subsumes `D:\Music\Album`
/// but a sibling like `D:\MusicVideos` is kept. Pure (no filesystem access) so it is
/// unit-tested directly; the command filters the result to existing directories.
fn collapse_roots(dirs: Vec<String>) -> Vec<String> {
    // 1. Normalize + de-duplicate, preserving order and the original display string.
    let mut seen: Vec<(Vec<String>, String)> = Vec::new();
    for d in dirs {
        let disp = d.trim().trim_end_matches(['\\', '/']).to_string();
        if disp.is_empty() {
            continue;
        }
        let segs = norm_segments(&disp);
        if segs.is_empty() {
            continue;
        }
        if seen.iter().any(|(s, _)| *s == segs) {
            continue;
        }
        seen.push((segs, disp));
    }
    // 2. Keep an entry only if no strictly-shorter entry is its ancestor.
    let mut out: Vec<String> = Vec::new();
    for (i, (segs, disp)) in seen.iter().enumerate() {
        let covered = seen.iter().enumerate().any(|(j, (other, _))| {
            i != j && other.len() < segs.len() && segs[..other.len()] == other[..]
        });
        if !covered {
            out.push(disp.clone());
        }
    }
    out
}

/// Decide the Soulseek completed-downloads folder (slsk-polish task 3). Pure so the
/// migration rules are unit-tested without touching the filesystem:
/// * an explicit user choice (a Settings "Browse…" apply) always wins;
/// * otherwise a previously stored value is kept — EXCEPT an empty old AppData default,
///   which migrates to the new `<Music>\Lyra Soulseek` default;
/// * on first enable (nothing stored) use the Music default, unless the old AppData
///   default already holds downloaded files (then keep those in place).
fn decide_downloads_dir(
    explicit: Option<&str>,
    stored: Option<&str>,
    old_default: &std::path::Path,
    music_default: &std::path::Path,
    old_default_has_files: bool,
) -> PathBuf {
    let same = |a: &std::path::Path, b: &std::path::Path| norm_segments(&a.to_string_lossy()) == norm_segments(&b.to_string_lossy());
    if let Some(e) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(e);
    }
    if let Some(s) = stored.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(s);
        if same(&p, old_default) && !old_default_has_files {
            return music_default.to_path_buf();
        }
        return p;
    }
    if old_default_has_files {
        old_default.to_path_buf()
    } else {
        music_default.to_path_buf()
    }
}

/// The user's Music (audio) base folder for the default downloads dir (slsk-polish
/// task 3). Overridable with `LYRA_SLSK_MUSIC_DIR` so automated runs never resolve to
/// the real Music folder; `None` if neither the override nor the OS known folder is
/// available (the caller then keeps the AppData default).
fn music_base(app: &AppHandle) -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("LYRA_SLSK_MUSIC_DIR") {
        if !d.is_empty() {
            return Some(PathBuf::from(d));
        }
    }
    app.path().audio_dir().ok()
}

/// True if `dir` exists and contains at least one entry (file or subfolder).
fn dir_has_files(dir: &std::path::Path) -> bool {
    std::fs::read_dir(dir).map(|mut it| it.next().is_some()).unwrap_or(false)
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
fn spawn_search_poller(app: AppHandle, client: SlskdClient, id: String, handle: SearchHandle) {
    let channel = format!("soulseek://search/{id}");
    let cap = emit_file_cap();
    std::thread::Builder::new()
        .name("lyra-slsk-search".into())
        .spawn(move || {
            let start = Instant::now();
            let mut errors = 0u32;
            // Signature of the last capped set we emitted, keyed on the EMITTED
            // content (kept files + group count), NOT the true file_count: once the
            // capped prefix is full the shipped payload is identical even as slskd's
            // total keeps climbing, so this lets the poller stop re-shipping the same
            // multi-thousand-file payload every second (mem-001 coalesce). The counter
            // freezes at the capped count until the terminal emit carries the true total.
            let mut last_sig: Option<(usize, usize)> = None;
            loop {
                if handle.cancel.load(Ordering::SeqCst) {
                    break;
                }
                match poll_and_emit_once(&app, &channel, &client, &id, &handle, cap, false, &mut last_sig) {
                    Ok(true) => break,         // completed
                    Ok(false) => errors = 0,   // still running
                    Err(()) => {
                        errors += 1;
                        if errors >= 5 {
                            break;
                        }
                    }
                }
                if start.elapsed() > SEARCH_POLL_BUDGET {
                    // Emit a final snapshot marked finished so the UI stops spinning.
                    let _ = poll_and_emit_once(&app, &channel, &client, &id, &handle, cap, true, &mut last_sig);
                    break;
                }
                std::thread::sleep(POLL_INTERVAL);
            }
        })
        .ok();
}

/// Poll slskd once, cache the FULL unfiltered grouped result + meta on `handle` (so a
/// chip toggle can re-emit from them — mem-002), then emit the filtered+capped payload
/// unless the coalesce signature is unchanged. Returns `Ok(finished)` on success or
/// `Err(())` if the slskd request failed. `force_finished` marks the emit terminal
/// (used when the poll budget elapses) so the UI stops spinning.
#[allow(clippy::too_many_arguments)]
fn poll_and_emit_once(
    app: &AppHandle,
    channel: &str,
    client: &SlskdClient,
    id: &str,
    handle: &SearchHandle,
    cap: usize,
    force_finished: bool,
    last_sig: &mut Option<(usize, usize)>,
) -> Result<bool, ()> {
    match client.get_search(id, true) {
        Ok(search) => {
            let finished = force_finished || search.completed();
            // Group with NO filters: the handle stores the full set; the active
            // filters are applied per-emit in `build_update` (so a toggle re-filters
            // this same cached set, no new network search).
            let full = group_results(&search, &SearchFilters::default());
            let meta = SearchMeta {
                state: search.state.clone(),
                is_complete: search.is_complete,
                response_count: search.response_count,
                file_count: search.file_count,
                finished,
            };
            *handle.latest.lock().unwrap() = Some(full.clone());
            *handle.meta.lock().unwrap() = meta.clone();
            let filters = handle.filters.lock().unwrap().clone();
            let (update, sig) = build_update(id, &meta, &full, &filters, cap);
            if finished || *last_sig != Some(sig) {
                *last_sig = Some(sig);
                let _ = app.emit(channel, &update);
            }
            Ok(finished)
        }
        Err(_) => Err(()),
    }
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

    #[test]
    fn cap_groups_limits_files_and_reports_truncation() {
        // 50 groups × ~up to 24 files each ≈ far more than the cap.
        let all = gen_fake_groups(5000);
        let total: usize = all.iter().map(|g| g.file_count).sum();
        assert!(total >= 5000);

        let (capped, kept, truncated) = cap_groups(all.clone(), 2000);
        assert!(truncated, "a 5000-file set capped at 2000 must report truncated");
        assert!(kept <= 2000, "kept {kept} must not exceed the cap");
        assert!(kept >= 2000 - 24, "kept {kept} should be close to the cap");
        let emitted: usize = capped.iter().map(|g| g.folders.iter().map(|f| f.files.len()).sum::<usize>()).sum();
        assert_eq!(emitted, kept, "per-group file_count sum must match the kept count");
        for g in &capped {
            let g_files: usize = g.folders.iter().map(|f| f.files.len()).sum();
            assert_eq!(g.file_count, g_files, "group.file_count must equal its emitted files");
            assert!(g_files > 0, "empty groups must be dropped");
        }

        // Under the cap: nothing dropped, truncated=false.
        let small = gen_fake_groups(100);
        let small_total: usize = small.iter().map(|g| g.file_count).sum();
        let (c2, kept2, trunc2) = cap_groups(small.clone(), 2000);
        assert!(!trunc2);
        assert_eq!(kept2, small_total);
        assert_eq!(c2.len(), small.len());

        // usize::MAX cap (the uncapped benchmark path) is a pass-through.
        let (c3, kept3, trunc3) = cap_groups(small.clone(), usize::MAX);
        assert!(!trunc3);
        assert_eq!(kept3, small_total);
        assert_eq!(c3.len(), small.len());
    }

    #[test]
    fn collapse_roots_dedups_and_drops_subfolders() {
        // De-dup (case-insensitive) + drop descendants; keep siblings.
        let got = collapse_roots(vec![
            "D:\\Music".into(),
            "D:\\music\\Album A".into(), // descendant of D:\Music → dropped
            "D:/Music/Album B".into(),   // descendant (slash form) → dropped
            "D:\\MusicVideos".into(),    // sibling, NOT a descendant → kept
            "C:\\Hi-Res\\".into(),       // trailing sep normalized
            "C:\\Hi-Res".into(),         // duplicate of the above → dropped
        ]);
        assert_eq!(got, vec!["D:\\Music".to_string(), "D:\\MusicVideos".to_string(), "C:\\Hi-Res".to_string()]);
    }

    #[test]
    fn collapse_roots_keeps_scan_root_order_first() {
        // A deeper path listed before its ancestor is still collapsed into the ancestor,
        // and the ancestor's display/position is kept.
        let got = collapse_roots(vec![
            "C:\\Music".into(),
            "C:\\Music\\Jazz\\Evans".into(),
            "E:\\Lossless".into(),
        ]);
        assert_eq!(got, vec!["C:\\Music".to_string(), "E:\\Lossless".to_string()]);
    }

    #[test]
    fn parent_dir_of_skips_urls_and_returns_folder() {
        assert_eq!(parent_dir_of("C:\\Music\\Album\\01.flac").as_deref(), Some("C:\\Music\\Album"));
        assert_eq!(parent_dir_of("https://radio.example/stream"), None);
        assert_eq!(parent_dir_of("http://host/x.mp3"), None);
    }

    #[test]
    fn decide_downloads_dir_rules() {
        let old = std::path::Path::new("C:\\AppData\\soulseek\\downloads");
        let music = std::path::Path::new("C:\\Users\\u\\Music\\Lyra Soulseek");

        // Explicit user choice always wins.
        assert_eq!(
            decide_downloads_dir(Some("E:\\MyDownloads"), Some("C:\\x"), old, music, true),
            PathBuf::from("E:\\MyDownloads"),
        );
        // First enable, old default empty/missing → Music default.
        assert_eq!(decide_downloads_dir(None, None, old, music, false), music.to_path_buf());
        // First enable, old default already has files → keep them in place.
        assert_eq!(decide_downloads_dir(None, None, old, music, true), old.to_path_buf());
        // Stored = empty old default → migrate to Music.
        assert_eq!(
            decide_downloads_dir(None, Some("C:\\AppData\\soulseek\\downloads"), old, music, false),
            music.to_path_buf(),
        );
        // Stored = old default WITH files → keep it (don't abandon downloads).
        assert_eq!(
            decide_downloads_dir(None, Some("C:\\AppData\\soulseek\\downloads"), old, music, true),
            old.to_path_buf(),
        );
        // Stored = a real user choice → keep it.
        assert_eq!(
            decide_downloads_dir(None, Some("F:\\Soulseek"), old, music, false),
            PathBuf::from("F:\\Soulseek"),
        );
    }

    #[test]
    fn capped_prefix_is_stable_so_coalesce_is_sound() {
        // The capped prefix of a growing result must be identical to the capped set of
        // the final result (slskd appends responses) — the poller relies on this to
        // skip re-emitting an unchanged capped payload.
        let full = gen_fake_groups(5000);
        let prefix: Vec<ResultGroup> = full[..full.len() / 2].to_vec();
        let (cap_prefix, _, _) = cap_groups(prefix, 2000);
        let (cap_full, _, _) = cap_groups(full, 2000);
        let files_of = |gs: &[ResultGroup]| -> Vec<String> {
            gs.iter().flat_map(|g| g.folders.iter().flat_map(|f| f.files.iter().map(|x| x.filename.clone()))).collect()
        };
        // Both halves contain >2000 files, so both capped sets are the same first 2000.
        assert_eq!(files_of(&cap_prefix), files_of(&cap_full));
    }
}

/// Called from the app's exit handler so a leftover slskd child never outlives
/// Lyra (CLAUDE.md §3: kill only processes we started).
pub fn shutdown_on_exit(state: &SoulseekState) {
    let mut inner = state.inner.lock().unwrap();
    for (_, handle) in inner.searches.drain() {
        handle.cancel.store(true, Ordering::SeqCst);
    }
    if let Some(flag) = inner.transfer_monitor.take() {
        flag.store(false, Ordering::SeqCst);
    }
    if let Some(mut sup) = inner.supervisor.take() {
        let _ = sup.stop();
    }
}
