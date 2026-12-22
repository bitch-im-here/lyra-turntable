//! Soulseek plugin commands & events for the webview (S10 / ADR-014).
//!
//! Lyra supervises an **unmodified slskd** binary as a loopback-only sidecar and
//! talks to its REST API; it never links slskd's code. The plugin is **off by
//! default** and does nothing until [`soulseek_enable`] is called. The heavy
//! lifting (REST client, process supervisor, install/verify, credential storage,
//! path safety) lives in the `lyra-soulseek` crate; this module is the thin Tauri
//! seam that wires those to commands + events and spawns the polling threads in
//! [`pollers`] that stream incremental search results and transfer progress.
//!
//! ## Commands
//! `soulseek_status`, `soulseek_enable`, `soulseek_disable`,
//! `soulseek_set_credentials`, `soulseek_search`, `soulseek_set_search_filters`,
//! `soulseek_download`, `soulseek_cancel`, `soulseek_clear_finished`,
//! `soulseek_library_roots`, `soulseek_test_emit_search`.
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

mod lifecycle;
mod models;
mod path_rules;
mod pollers;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use lyra_soulseek::models::{QueueDownloadRequest, SearchFilters};
use lyra_soulseek::{
    config::SLSKD_VERSION, install, Credentials, SlskdClient, SlskdConfig, SoulseekSecrets,
    Supervisor,
};
use tauri::{AppHandle, Emitter, Manager, State};

use lifecycle::Lifecycle;
use models::{
    build_update, classify_enable_error, collapse_roots, decide_downloads_dir, describe_filters,
    dir_has_files, emit_file_cap, music_base, parent_dir_of, ImportItem, SearchHandle,
    TransferSnapshot,
};
use pollers::{import_key, resolve_and_cache_import, spawn_fake_emitter, spawn_search_poller};

pub use models::{EnableConfig, EnableProgress, SoulseekStatus};

#[cfg(windows)]
type Store = lyra_soulseek::WindowsCredentialStore;
#[cfg(not(windows))]
type Store = lyra_soulseek::MemoryCredentialStore;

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
    /// Resolved local paths for completed downloads (keyed by username\0filename).
    /// Survives SoulseekPanel close/reopen and app-level missed one-shot events.
    imports: Arc<Mutex<HashMap<String, ImportItem>>>,
}

/// Tauri-managed Soulseek state.
pub struct SoulseekState {
    // Acquire before inner. Keep status reads independent of install/readiness.
    lifecycle: Mutex<Lifecycle>,
    inner: Mutex<Inner>,
    store: Arc<Store>,
    /// Set by a user action (enable, disable) and on exit: a running autostart stops
    /// waiting for slskd and gives way, and autostart never starts afterwards.
    autostart_yield: AtomicBool,
}

impl Default for SoulseekState {
    fn default() -> Self {
        Self {
            lifecycle: Mutex::new(Lifecycle::default()),
            inner: Mutex::new(Inner::default()),
            store: Arc::new(Store::default_store()),
            autostart_yield: AtomicBool::new(false),
        }
    }
}

/// Run a lifecycle command body on a blocking worker thread. Plain (non-async)
/// Tauri commands run on the main thread, where waiting for the lifecycle lock or
/// for slskd would freeze the whole window.
async fn off_main_thread<T: Send + 'static>(
    app: AppHandle,
    work: impl FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || work(&app))
        .await
        .map_err(|e| e.to_string())?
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
    status_from(&mut inner, creds)
}

/// Body of [`status_of`] with the stored credentials passed in as a value.
fn status_from(inner: &mut Inner, creds: Option<Credentials>) -> SoulseekStatus {
    let has_credentials = creds.is_some();
    // The username is safe to surface (never the password); empty = treat as unset.
    let username = creds.map(|c| c.username).filter(|s| !s.is_empty());
    let enabled = inner.supervisor.is_some();
    let downloads_dir = inner
        .config
        .as_ref()
        .map(|c| c.downloads_dir.to_string_lossy().into_owned());
    let pid = inner.supervisor.as_ref().and_then(|s| s.pid());

    // Readiness + server state via the client (best-effort; never blocks long).
    let (running, server_state) = match &inner.client {
        Some(c) => match c.application() {
            Ok(v) => (
                true,
                v.get("server")
                    .and_then(|s| s.get("state"))
                    .and_then(|s| s.as_str())
                    .map(ToString::to_string),
            ),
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
pub async fn soulseek_enable(
    app: AppHandle,
    cfg: Option<EnableConfig>,
) -> Result<SoulseekStatus, String> {
    off_main_thread(app, move |app| {
        let state = app.state::<SoulseekState>();
        // Run the enable steps, emitting `soulseek://enable` phase events as we go, and
        // turning any failure into a classified `error` event before it rejects the
        // promise (so the setup strip can swap to the right message without re-polling).
        state
            .enable_manually(|| {
                let status = enable_inner(app, &state, cfg.unwrap_or_default(), &|| false)?;
                let _ = crate::settings::set_soulseek_enabled(app, true);
                let _ = app.emit("soulseek://enable", &EnableProgress::phase("ready"));
                Ok(status)
            })
            .inspect_err(|e| {
                let _ = app.emit(
                    "soulseek://enable",
                    &EnableProgress::error(classify_enable_error(e), e.clone()),
                );
            })
    })
    .await
}

fn enable_inner(
    app: &AppHandle,
    state: &SoulseekState,
    cfg: EnableConfig,
    cancel: &dyn Fn() -> bool,
) -> Result<SoulseekStatus, String> {
    let data_dir = data_dir(app)?;
    let install_dir = data_dir.join("bin");

    // 1. Ensure the pinned, verified slskd.exe exists (download on first enable).
    //    Stream byte progress + the post-download phases to `soulseek://enable`.
    let app_dl = app.clone();
    let downloader = move |url: &str, dest: &std::path::Path| {
        install::http_download_with_progress(url, dest, &|bytes, total| {
            let _ = app_dl.emit(
                "soulseek://enable",
                &EnableProgress::downloading(bytes, total),
            );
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
    if let Some(explicit) = cfg
        .downloads_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        path_rules::validate_downloads_dir(explicit)?;
    }
    if let Some(shares) = &cfg.shares {
        config.shares = path_rules::validate_share_folders(shares)?;
    }

    // 3. Generate/reuse the API key, read optional Soulseek credentials.
    let api_key = state.store.api_key_or_create().map_err(|e| e.to_string())?;

    let _ = app.emit("soulseek://enable", &EnableProgress::phase("starting"));
    state.start_runtime(app, config, exe, api_key, cancel)?;
    Ok(status_of(state))
}

/// Disable the plugin: stop poll threads, the transfer monitor, and the sidecar.
///
/// # Errors
/// If stopping the child fails.
#[tauri::command]
pub async fn soulseek_disable(app: AppHandle) -> Result<(), String> {
    off_main_thread(app, |app| {
        // Persist the OFF choice first, before waiting for a start in progress, so a
        // crash right after this still relaunches off (fix-slsk R61). Credentials are
        // kept, so the tabs (not setup) show next time.
        app.state::<SoulseekState>().disable_manually(|| {
            let _ = crate::settings::set_soulseek_enabled(app, false);
        })
    })
    .await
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
            // A user action (enable/disable) makes this give way: see `autostart_with`.
            state.autostart_with(|cancelled| {
                // No credentials → nothing to log in with; leave it off (setup will show).
                if state.store.credentials().ok().flatten().is_none() {
                    return Ok(());
                }
                enable_inner(&app, &state, EnableConfig::default(), cancelled).map(|_| ())
            });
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
pub async fn soulseek_set_credentials(
    app: AppHandle,
    username: String,
    password: String,
) -> Result<(), String> {
    if username.trim().is_empty() {
        return Err("username is required".into());
    }
    off_main_thread(app, move |app| {
        let state = app.state::<SoulseekState>();
        // Waits (off the UI thread) for an autostart in progress, then restarts it
        // with the new login if it is running.
        let _lifecycle = state.begin_change()?;
        state
            .store
            .set_credentials(&Credentials { username, password })
            .map_err(|e| e.to_string())?;

        // If running, rebuild the supervisor with the new credentials.
        let (config, exe, api_key) = {
            let inner = state.inner.lock().unwrap();
            if inner.supervisor.is_none() {
                return Ok(());
            }
            (
                inner.config.clone().ok_or("no stored config")?,
                inner.exe.clone().ok_or("no stored exe")?,
                inner.api_key.clone().ok_or("no stored api key")?,
            )
        };
        state.stop_runtime()?;
        state.start_runtime(app, config, exe, api_key, &|| false)
    })
    .await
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
        if let Ok(Ok(files)) =
            std::env::var("LYRA_SLSK_MEMTEST_FILES").map(|v| v.trim().parse::<usize>())
        {
            let ticks = std::env::var("LYRA_SLSK_MEMTEST_TICKS")
                .ok()
                .and_then(|v| v.trim().parse::<usize>().ok())
                .unwrap_or(20);
            use std::sync::atomic::AtomicU64;
            static MEMTEST_SEQ: AtomicU64 = AtomicU64::new(0);
            let id = format!("mem-test-{}", MEMTEST_SEQ.fetch_add(1, Ordering::SeqCst));
            // Register a handle so the memory benchmark can toggle filters via
            // `soulseek_set_search_filters` on this synthetic search too (mem-002).
            let handle = SearchHandle::default();
            state
                .inner
                .lock()
                .unwrap()
                .searches
                .insert(id.clone(), handle.clone());
            spawn_fake_emitter(app, handle, id.clone(), files, ticks);
            return Ok(id);
        }
    }
    let filters = filters.unwrap_or_default();
    let client = client_of(&state)?;

    let query_len = query.chars().count();
    let created = client
        .create_search(&lyra_soulseek::SearchRequest {
            search_text: query,
            ..Default::default()
        })
        .map_err(|e| {
            applog::applog!(
                error,
                APP_SLSK,
                4,
                "search request failed",
                P2("query_len", query_len),
                P2("error", e.to_string())
            );
            e.to_string()
        })?;
    let id = created.id.clone();
    applog::applog!(
        info,
        APP_SLSK,
        3,
        "search started",
        P2("search", &id),
        P2("query_len", query_len),
        P2("filters", describe_filters(&filters))
    );

    // Seed the handle with the initial filters (usually none — the UI filters by
    // toggling chips, which call `soulseek_set_search_filters`).
    let handle = SearchHandle::default();
    *handle.filters.lock().unwrap() = filters;
    state
        .inner
        .lock()
        .unwrap()
        .searches
        .insert(id.clone(), handle.clone());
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
    set_filters_in(&state, &id, filters, |channel, update| {
        app.emit(channel, update).map_err(|e| e.to_string())
    })
}

/// Body of [`soulseek_set_search_filters`] with the event emit passed in.
fn set_filters_in(
    state: &SoulseekState,
    id: &str,
    filters: Option<SearchFilters>,
    emit: impl FnOnce(&str, &models::SearchUpdate) -> Result<(), String>,
) -> Result<(), String> {
    let filters = filters.unwrap_or_default();
    // Clone the Arc-backed handle out of the map so we don't hold the Inner lock while
    // filtering/emitting.
    let handle = state.inner.lock().unwrap().searches.get(id).cloned();
    let Some(handle) = handle else {
        // Returns Ok today, so the webview sees nothing: this is the only trace.
        applog::applog!(
            warn,
            APP_SLSK,
            5,
            "set filters for an unknown search",
            P2("search", id)
        );
        return Ok(());
    };

    *handle.filters.lock().unwrap() = filters.clone();
    applog::applog!(
        info,
        APP_SLSK,
        6,
        "search filters changed",
        P2("search", id),
        P2("filters", describe_filters(&filters)),
        P2("has_results", handle.latest.lock().unwrap().is_some())
    );

    // Re-emit immediately from the latest full result, if we have one yet.
    let full = handle.latest.lock().unwrap().clone();
    if let Some(full) = full {
        let meta = handle.meta.lock().unwrap().clone();
        let cap = emit_file_cap();
        let (update, _sig) = build_update(id, &meta, &full, &filters, cap);
        if let Err(e) = emit(&format!("soulseek://search/{id}"), &update) {
            applog::applog!(
                error,
                APP_SLSK,
                7,
                "emit after filter change failed",
                P2("search", id),
                P2("error", e)
            );
        }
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
    state
        .inner
        .lock()
        .unwrap()
        .searches
        .insert(id.clone(), handle.clone());
    spawn_fake_emitter(app, handle, id.clone(), files, ticks);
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
    download_in(&state, user, files)
}

/// Body of [`soulseek_download`].
fn download_in(
    state: &SoulseekState,
    user: String,
    files: Vec<QueueDownloadRequest>,
) -> Result<Vec<String>, String> {
    if user.trim().is_empty() {
        return Err("username is required".into());
    }
    if files.is_empty() {
        return Err("no files to download".into());
    }
    let client = client_of(state)?;
    client
        .enqueue_downloads(&user, &files)
        .map_err(|e| e.to_string())?;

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
    cancel_in(&state, id)
}

/// Body of [`soulseek_cancel`].
fn cancel_in(state: &SoulseekState, id: String) -> Result<(), String> {
    let client = client_of(state)?;
    let users = client.downloads().map_err(|e| e.to_string())?;
    let owner = users
        .iter()
        .flat_map(|u| u.directories.iter().flat_map(|d| d.files.iter()))
        .find(|t| t.id == id)
        .map(|t| t.username.clone());
    match owner {
        Some(user) => client
            .cancel_download(&user, &id, true)
            .map_err(|e| e.to_string()),
        None => Err(format!("no active download with id {id}")),
    }
}

/// Snapshot of all current slskd downloads (hydrates Downloads on panel mount).
///
/// # Errors
/// If the plugin is disabled or slskd rejects the request.
#[tauri::command]
pub fn soulseek_transfers(state: State<'_, SoulseekState>) -> Result<TransferSnapshot, String> {
    transfers_in(&state)
}

/// Body of [`soulseek_transfers`].
fn transfers_in(state: &SoulseekState) -> Result<TransferSnapshot, String> {
    let client = client_of(state)?;
    let users = client.downloads().map_err(|e| e.to_string())?;
    Ok(TransferSnapshot {
        transfers: lyra_soulseek::UserDownloads::flatten(&users),
    })
}

/// All resolved local paths for completed Soulseek downloads, actively
/// resolving any succeeded downloads in `slskd` that aren't cached yet.
#[tauri::command]
pub fn soulseek_imports(state: State<'_, SoulseekState>) -> Vec<ImportItem> {
    imports_of(&state)
}

/// Body of [`soulseek_imports`].
fn imports_of(state: &SoulseekState) -> Vec<ImportItem> {
    let (client, downloads_dir, imports) = {
        let inner = state.inner.lock().unwrap();
        (
            inner.client.clone(),
            inner.config.as_ref().map(|c| c.downloads_dir.clone()),
            Arc::clone(&inner.imports),
        )
    };
    if let (Some(client), Some(dir)) = (client, downloads_dir) {
        if let Ok(users) = client.downloads() {
            for t in lyra_soulseek::UserDownloads::flatten(&users) {
                if t.succeeded() {
                    let _ = resolve_and_cache_import(&dir, &imports, &t);
                }
            }
        }
    }
    let out = imports.lock().unwrap().values().cloned().collect();
    out
}

/// Open a downloaded file's containing folder (selecting the file on Windows
/// when it exists) or open a folder path directly in the OS file manager.
///
/// # Errors
/// If neither `path` nor its parent directory exists, or launching the file manager fails.
#[tauri::command]
pub fn soulseek_open_folder(
    app: AppHandle,
    state: State<'_, SoulseekState>,
    library: State<'_, crate::library::LibraryState>,
    path: String,
) -> Result<(), String> {
    let (mut downloads_dirs, mut known_paths) = {
        let inner = state.inner.lock().unwrap();
        let dirs: Vec<PathBuf> = inner
            .config
            .as_ref()
            .map(|c| c.downloads_dir.clone())
            .into_iter()
            .collect();
        let imports: Vec<String> = inner
            .imports
            .lock()
            .unwrap()
            .values()
            .map(|i| i.path.clone())
            .collect();
        (dirs, imports)
    };
    if let Some(stored) = crate::settings::load(&app).soulseek_downloads_dir {
        let trimmed = stored.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if !downloads_dirs.contains(&p) {
                downloads_dirs.push(p);
            }
        }
    }
    known_paths.extend(crate::library::all_playlist_paths(&app, &library));
    let target = path_rules::check_open_folder_target(&path, &downloads_dirs, &known_paths)?;
    open_in_file_manager(&target)
}

#[cfg(windows)]
fn open_in_file_manager(target: &std::path::Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    if target.is_file() {
        let safe = target.to_string_lossy().replace('"', "");
        std::process::Command::new("explorer")
            .raw_arg(format!("/select,\"{safe}\""))
            .spawn()
            .map_err(|e| format!("Failed to open Explorer: {e}"))?;
        return Ok(());
    }
    let dir = if target.is_dir() {
        target.to_path_buf()
    } else if let Some(parent) = target.parent().filter(|p| p.is_dir()) {
        parent.to_path_buf()
    } else {
        return Err(format!("Folder does not exist: {}", target.display()));
    };
    std::process::Command::new("explorer")
        .arg(&dir)
        .spawn()
        .map_err(|e| format!("Failed to open Explorer: {e}"))?;
    Ok(())
}

#[cfg(not(windows))]
fn open_in_file_manager(target: &std::path::Path) -> Result<(), String> {
    let dir = if target.is_dir() {
        target.to_path_buf()
    } else if let Some(parent) = target.parent().filter(|p| p.is_dir()) {
        parent.to_path_buf()
    } else {
        return Err(format!("Folder does not exist: {}", target.display()));
    };
    let cmd = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    std::process::Command::new(cmd)
        .arg(&dir)
        .spawn()
        .map_err(|e| format!("Failed to open folder: {e}"))?;
    Ok(())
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
    clear_finished_in(&state)
}

/// Body of [`soulseek_clear_finished`].
fn clear_finished_in(state: &SoulseekState) -> Result<usize, String> {
    let client = client_of(state)?;
    // Count what will be removed from the current snapshot (completed = not active/queued).
    let before = client.downloads().map_err(|e| e.to_string())?;
    let flat = lyra_soulseek::UserDownloads::flatten(&before);
    let completed: Vec<&lyra_soulseek::models::Transfer> =
        flat.iter().filter(|t| t.is_complete()).collect();
    let removed = completed.len();
    client
        .remove_completed_downloads()
        .map_err(|e| e.to_string())?;
    let imports = Arc::clone(&state.inner.lock().unwrap().imports);
    let mut map = imports.lock().unwrap();
    for t in completed {
        map.remove(&import_key(&t.username, &t.filename));
    }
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

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/// The Soulseek data dir under the app config dir (isolated by `LYRA_CONFIG_DIR`
/// in tests via `crate::paths::config_dir`).
fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::paths::config_dir(app)?.join("soulseek");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn client_of(state: &SoulseekState) -> Result<SlskdClient, String> {
    state
        .inner
        .lock()
        .unwrap()
        .client
        .clone()
        .ok_or_else(|| "Soulseek plugin is not enabled".to_string())
}

/// Stop the sidecar on exit without waiting for an install or startup in progress.
/// The process ends right after this, which closes the sidecar's job handle and
/// so also stops a child that is still starting.
pub fn shutdown_on_exit(state: &SoulseekState) {
    state.autostart_yield.store(true, Ordering::SeqCst);
    let mut lifecycle = match state.lifecycle.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => return,
    };
    *lifecycle = Lifecycle::Exiting;
    let _ = state.stop_runtime();
}

#[cfg(test)]
mod tests {
    use super::*;
    use models::SearchHandle;

    // `SoulseekState::default()` only names the credential store; none of these
    // paths reads it, starts slskd or opens a connection.

    #[test]
    fn commands_need_valid_input_and_an_enabled_plugin() {
        let state = SoulseekState::default();
        let file = || {
            vec![QueueDownloadRequest {
                filename: "@@u\\a.flac".into(),
                size: 1,
            }]
        };
        assert_eq!(
            download_in(&state, " ".into(), file()).unwrap_err(),
            "username is required"
        );
        assert_eq!(
            download_in(&state, "u".into(), vec![]).unwrap_err(),
            "no files to download"
        );
        let off = "Soulseek plugin is not enabled";
        assert_eq!(download_in(&state, "u".into(), file()).unwrap_err(), off);
        assert_eq!(cancel_in(&state, "t1".into()).unwrap_err(), off);
        assert_eq!(transfers_in(&state).unwrap_err(), off);
        assert_eq!(clear_finished_in(&state).unwrap_err(), off);
    }

    #[test]
    fn imports_without_a_client_return_the_cache() {
        let state = SoulseekState::default();
        assert!(imports_of(&state).is_empty());
        let imports = Arc::clone(&state.inner.lock().unwrap().imports);
        imports.lock().unwrap().insert(
            import_key("u", "f.flac"),
            ImportItem {
                path: "C:\\dl\\f.flac".into(),
                username: "u".into(),
                filename: "f.flac".into(),
            },
        );
        let got = imports_of(&state);
        assert_eq!(got.len(), 1);
        assert_eq!(
            (got[0].path.as_str(), got[0].username.as_str()),
            ("C:\\dl\\f.flac", "u")
        );
    }

    #[test]
    fn filter_change_re_emits_from_the_cached_full_result() {
        // emit_file_cap() reads LYRA_SLSK_EMIT_CAP, which another test sets briefly.
        let _env = crate::paths::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let state = SoulseekState::default();
        set_filters_in(&state, "nope", None, |_, _| {
            panic!("an unknown id must not emit")
        })
        .unwrap();

        let handle = SearchHandle::default();
        state
            .inner
            .lock()
            .unwrap()
            .searches
            .insert("s1".into(), handle.clone());
        let flac = SearchFilters {
            formats: vec!["flac".into()],
            ..Default::default()
        };
        set_filters_in(&state, "s1", Some(flac.clone()), |_, _| {
            panic!("no results yet: nothing to emit")
        })
        .unwrap();
        assert_eq!(
            handle.filters.lock().unwrap().formats,
            vec!["flac".to_string()]
        );

        *handle.latest.lock().unwrap() = Some(pollers::gen_fake_groups(30));
        let mut seen = Vec::new();
        set_filters_in(&state, "s1", Some(flac), |ch, u| {
            seen.push((ch.to_string(), u.match_count));
            Ok(())
        })
        .unwrap();
        // A failed emit (webview gone) is logged, not returned.
        let dsf = SearchFilters {
            formats: vec!["dsf".into()],
            ..Default::default()
        };
        set_filters_in(&state, "s1", Some(dsf), |ch, u| {
            seen.push((ch.to_string(), u.match_count));
            Err("closed".into())
        })
        .unwrap();
        let ch = "soulseek://search/s1".to_string();
        assert_eq!(seen, vec![(ch.clone(), 30), (ch, 0)]);
    }

    #[test]
    fn shutdown_on_exit_blocks_later_changes_and_skips_a_busy_lifecycle() {
        let busy = SoulseekState::default();
        let guard = busy.lifecycle.lock().unwrap();
        shutdown_on_exit(&busy);
        drop(guard);
        assert!(busy.autostart_yield.load(Ordering::SeqCst));
        assert!(
            busy.begin_change().is_ok(),
            "a busy lifecycle is left alone"
        );

        let state = SoulseekState::default();
        let handle = SearchHandle::default();
        state
            .inner
            .lock()
            .unwrap()
            .searches
            .insert("s".into(), handle.clone());
        shutdown_on_exit(&state);
        assert!(
            handle.cancel.load(Ordering::SeqCst),
            "running searches are cancelled"
        );
        match state.begin_change() {
            Err(e) => assert_eq!(e, "Soulseek is shutting down"),
            Ok(_) => panic!("no change may start after exit"),
        };
    }
}

/// The transfer commands against a fake slskd: a loopback-only HTTP stub that answers
/// a fixed script and records every request line. No slskd, no credentials, no network.
#[cfg(test)]
mod fake_slskd_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::Duration;

    /// Wait up to 10 s for the next connection; `None` if none came (the code under
    /// test sent fewer requests than scripted), so the test fails instead of hanging.
    fn accept_within(listener: &TcpListener) -> Option<std::net::TcpStream> {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).ok()?;
                    return Some(stream);
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if std::time::Instant::now() >= deadline {
                        return None;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => return None,
            }
        }
    }

    /// Serve `script` (status, JSON body) one connection each, in order; the join
    /// handle returns the `METHOD /path` line of every request received.
    fn serve(script: Vec<(u16, String)>) -> (u16, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let join = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for (status, body) in script {
                let Some(mut stream) = accept_within(&listener) else {
                    break;
                };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut req = Vec::new();
                let mut buf = [0u8; 4096];
                // Read the head, then as many body bytes as Content-Length says.
                let head_end = loop {
                    let n = stream.read(&mut buf).unwrap_or(0);
                    if n == 0 {
                        break req.len();
                    }
                    req.extend_from_slice(&buf[..n]);
                    if let Some(i) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                };
                let head = String::from_utf8_lossy(&req[..head_end]).to_string();
                let want = head
                    .lines()
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                    })
                    .unwrap_or(0);
                while req.len() < head_end + want {
                    let n = stream.read(&mut buf).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    req.extend_from_slice(&buf[..n]);
                }
                let line = head.lines().next().unwrap_or_default();
                seen.push(line.rsplit_once(' ').map_or(line, |(a, _)| a).to_string());
                let reply = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(reply.as_bytes());
                let _ = stream.flush();
            }
            seen
        });
        (port, join)
    }

    fn transfer(id: &str, filename: &str, size: i64, state: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id, "username": "peer1", "filename": filename, "size": size, "state": state
        })
    }

    fn user(files: Vec<serde_json::Value>) -> serde_json::Value {
        serde_json::json!({
            "username": "peer1",
            "directories": [{ "directory": "@@peer1\\Music", "files": files }]
        })
    }

    #[test]
    fn status_reports_credentials_readiness_and_server_state() {
        let mut inner = Inner::default();
        let off = status_from(&mut inner, None);
        assert!(!off.enabled && !off.running && !off.has_credentials);
        assert_eq!(off.username, None);
        assert_eq!(off.downloads_dir, None);
        assert_eq!(off.server_state, None);
        assert_eq!(off.slskd_version, SLSKD_VERSION);

        // A stored login with an empty user name counts as "has credentials" but
        // shows no name; the password is never part of the status.
        let blank = Credentials {
            username: String::new(),
            password: "pw".into(),
        };
        let s = status_from(&mut inner, Some(blank));
        assert!(s.has_credentials);
        assert_eq!(s.username, None);

        let (port, join) = serve(vec![
            (
                200,
                r#"{"server":{"state":"Connected, LoggedIn"},"version":{"current":"x"}}"#.into(),
            ),
            (500, "{}".into()),
        ]);
        let dir = std::env::temp_dir().join("lyra-slsk-status");
        let mut cfg = SlskdConfig::with_data_dir(&dir);
        cfg.downloads_dir = dir.join("dl");
        inner.client = Some(SlskdClient::loopback(port, "k").unwrap());
        inner.config = Some(cfg);
        let me = || Credentials {
            username: "me".into(),
            password: "pw".into(),
        };
        let up = status_from(&mut inner, Some(me()));
        assert!(up.running);
        assert_eq!(up.server_state.as_deref(), Some("Connected, LoggedIn"));
        assert_eq!(up.username.as_deref(), Some("me"));
        assert_eq!(
            up.downloads_dir,
            Some(dir.join("dl").to_string_lossy().into_owned())
        );
        // slskd answering with an error is "not running", with no server state.
        let down = status_from(&mut inner, Some(me()));
        assert!(!down.running);
        assert_eq!(down.server_state, None);
        assert_eq!(
            join.join().unwrap(),
            ["GET /api/v0/application", "GET /api/v0/application"]
        );
    }

    #[test]
    fn transfer_commands_talk_to_slskd_and_keep_the_import_cache_in_step() {
        let dir = std::env::temp_dir().join(format!("lyra-slsk-fake-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Music")).unwrap();
        std::fs::write(dir.join("Music").join("01 Track.flac"), b"abcd").unwrap();

        let one = "@@peer1\\Music\\01 Track.flac";
        let two = "@@peer1\\Music\\02 Track.flac";
        let three = "@@peer1\\Music\\03 Other.flac";
        let files = vec![
            transfer("t1", one, 4, "Completed, Succeeded"),
            transfer("t2", two, 9, "InProgress"),
            transfer("t3", three, 9, "Completed, Errored"),
        ];
        let list = serde_json::json!([user(files.clone())]).to_string();
        let ok = |b: &str| (200u16, b.to_string());
        let script = vec![
            ok(""),                               // 1 enqueue
            ok(&user(files.clone()).to_string()), // 1 read back
            ok(""),                               // 2 enqueue
            (500, "{}".into()),                   // 2 read back fails
            (500, "{}".into()),                   // 3 enqueue rejected
            ok(&list),                            // cancel t2: find owner
            ok(""),                               // cancel t2: delete
            ok(&list),                            // cancel unknown id
            ok(&list),                            // transfers
            ok(&list),                            // imports
            ok(&list),                            // clear finished: count
            ok(""),                               // clear finished: delete
        ];
        let (port, join) = serve(script);

        let state = SoulseekState::default();
        {
            let mut inner = state.inner.lock().unwrap();
            inner.client = Some(SlskdClient::loopback(port, "test-key").unwrap());
            let mut cfg = SlskdConfig::with_data_dir(&dir);
            cfg.downloads_dir = dir.clone();
            inner.config = Some(cfg);
        }
        let req = |f: &str, size| QueueDownloadRequest {
            filename: f.into(),
            size,
        };

        // Only the ids of the files just queued come back.
        let ids = download_in(&state, "peer1".into(), vec![req(one, 4), req(two, 9)]).unwrap();
        assert_eq!(ids, vec!["t1".to_string(), "t2".to_string()]);
        // Enqueue ok but the read-back failed: no ids, no error.
        assert!(download_in(&state, "peer1".into(), vec![req(one, 4)])
            .unwrap()
            .is_empty());
        assert!(download_in(&state, "peer1".into(), vec![req(one, 4)]).is_err());

        cancel_in(&state, "t2".into()).unwrap();
        assert_eq!(
            cancel_in(&state, "nope".into()).unwrap_err(),
            "no active download with id nope"
        );

        let snap = transfers_in(&state).unwrap();
        let got: Vec<&str> = snap.transfers.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(got, ["t1", "t2", "t3"]);

        // The succeeded transfer resolves to the local file and is cached.
        let imports = imports_of(&state);
        assert_eq!(imports.len(), 1);
        assert_eq!(
            PathBuf::from(&imports[0].path),
            dir.join("Music").join("01 Track.flac")
        );

        // Two completed rows (succeeded + errored) go; the cached import goes with t1.
        assert_eq!(clear_finished_in(&state).unwrap(), 2);
        let cache = Arc::clone(&state.inner.lock().unwrap().imports);
        assert!(cache.lock().unwrap().is_empty());

        let seen = join.join().unwrap();
        assert_eq!(
            seen,
            [
                "POST /api/v0/transfers/downloads/peer1",
                "GET /api/v0/transfers/downloads/peer1",
                "POST /api/v0/transfers/downloads/peer1",
                "GET /api/v0/transfers/downloads/peer1",
                "POST /api/v0/transfers/downloads/peer1",
                "GET /api/v0/transfers/downloads",
                "DELETE /api/v0/transfers/downloads/peer1/t2?remove=true",
                "GET /api/v0/transfers/downloads",
                "GET /api/v0/transfers/downloads",
                "GET /api/v0/transfers/downloads",
                "GET /api/v0/transfers/downloads",
                "DELETE /api/v0/transfers/downloads/all/completed",
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
