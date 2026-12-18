//! Audio-quality analysis commands for the webview (ADR-019, Phase B part 1).
//!
//! The React quality UI (a later task) drives the analyzer through:
//! * [`quality_analyze_track`] — analyze the file at `path` (fast first-30-seconds
//!   pass by default, or the full track on demand), cached by `(path, size, mtime)`.
//! * [`quality_scan_library`] — walk `roots`, analyze every audio file on a
//!   background thread, emitting progress on the `quality://progress` channel; the
//!   results land in the same cache. Cancellable with [`quality_cancel`].
//!
//! Everything here is **read-only on the audio files** (CLAUDE.md): analysis opens
//! files only for reading and never writes, retags or renames them. Only the
//! analysis-cache database (`analysis.sqlite` under the app config dir) is written.
//!
//! Analysis runs off the audio thread entirely — these commands never touch the
//! playback engine or the output device — so a scan during playback cannot starve
//! the real-time feeder.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use lyra_analysis::{Analysis, AnalysisCache, AnalyzeOptions};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::audio_files::collect_audio_files;

/// Progress event channel for library scans.
pub const SCAN_CHANNEL: &str = "quality://progress";

/// Audio-like extensions the scan considers (cheap gate; real parsing decides).
pub(super) const AUDIO_EXTENSIONS: &[&str] = &[
    "flac", "wav", "wave", "aif", "aiff", "mp3", "m4a", "mp4", "aac", "ogg", "oga", "opus",
];

/// Tauri-managed analyzer state: the lazily-opened cache plus scan control flags.
#[derive(Default)]
pub struct QualityState {
    cache: Mutex<Option<AnalysisCache>>,
    cancel: Arc<AtomicBool>,
    scanning: Arc<AtomicBool>,
}

/// Path to the analysis cache DB, creating the config dir if needed. Shares the
/// `LYRA_CONFIG_DIR`-aware config dir with settings so the test harness isolates the
/// analysis cache from the installed app's real profile (reconciled with test/hw-002).
fn db_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::paths::config_dir(app)?.join("analysis.sqlite"))
}

/// Run `f` against the cache, opening it on first use.
fn with_cache<T>(
    app: &AppHandle,
    state: &QualityState,
    f: impl FnOnce(&mut AnalysisCache) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = state.cache.lock().unwrap();
    if guard.is_none() {
        let path = db_path(app)?;
        *guard = Some(AnalysisCache::open(&path).map_err(|e| e.to_string())?);
    }
    f(guard.as_mut().expect("cache just opened"))
}

/// Analyze one track. `full` selects the full-track pass (default is the fast
/// first-30-seconds pass). Results are served from, and stored in, the cache.
///
/// # Errors
/// Returns the analyzer's error as a string (rejected promise in the webview).
#[tauri::command]
pub fn quality_analyze_track(
    app: AppHandle,
    state: State<'_, QualityState>,
    path: String,
    full: Option<bool>,
) -> Result<Analysis, String> {
    let opts = if full.unwrap_or(false) { AnalyzeOptions::full() } else { AnalyzeOptions::fast() };
    let p = PathBuf::from(&path);
    with_cache(&app, &state, |cache| cache.get_or_analyze(&p, opts, None).map_err(|e| e.to_string()))
}

/// One progress tick for a library scan.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress {
    /// Files analyzed so far (including this one).
    pub done: u64,
    /// Total files discovered to analyze.
    pub total: u64,
    /// The file just analyzed.
    pub path: String,
    /// Its verdict label, or `"error"` if it failed.
    pub verdict: String,
    /// `true` on the final tick (scan finished or cancelled).
    pub finished: bool,
    /// `true` if the scan was cancelled before completing.
    pub cancelled: bool,
}

/// Discover and analyze library files on a background thread. The file count and
/// completion arrive on [`SCAN_CHANNEL`].
///
/// A scan already in progress is rejected (one at a time). The scan is cancellable
/// via [`quality_cancel`]. Read-only on the audio files.
///
/// # Errors
/// Returns an error if a scan is already running or the cache cannot be opened.
#[tauri::command]
pub fn quality_scan_library(
    app: AppHandle,
    state: State<'_, QualityState>,
    roots: Vec<String>,
) -> Result<(), String> {
    if state.scanning.swap(true, Ordering::SeqCst) {
        return Err("a scan is already in progress".into());
    }
    state.cancel.store(false, Ordering::SeqCst);
    applog::applog!(info, APP_QA, 1, "library scan requested", P2("roots", roots.len()));

    let db = match db_path(&app) {
        Ok(p) => p,
        Err(e) => {
            state.scanning.store(false, Ordering::SeqCst);
            return Err(e);
        }
    };

    let cancel = Arc::clone(&state.cancel);
    let scanning = Arc::clone(&state.scanning);
    let app2 = app.clone();

    std::thread::Builder::new()
        .name("lyra-quality-scan".into())
        .spawn(move || {
            let cancelled = || cancel.load(Ordering::Relaxed);
            let finish = |done, total, path, verdict| {
                let cancelled = cancelled();
                applog::applog!(info, APP_QA, 2, "library scan finished", P2("done", done), P2("total", total), P2("cancelled", cancelled));
                scanning.store(false, Ordering::SeqCst);
                let _ = app2.emit(SCAN_CHANNEL, ScanProgress { done, total, path, verdict, finished: true, cancelled });
            };
            let mut files = Vec::new();
            for root in &roots {
                if cancelled() {
                    break;
                }
                collect_audio_files(Path::new(root), AUDIO_EXTENSIONS, &mut files, &cancelled);
            }
            let total = files.len() as u64;
            if cancelled() {
                finish(0, total, String::new(), String::new());
                return;
            }

            // These roots are only suggestions in the Soulseek share picker.
            crate::settings::add_library_roots(&app2, &roots);
            let _ = app2.emit(SCAN_CHANNEL, ScanProgress {
                done: 0, total, path: String::new(), verdict: String::new(), finished: false, cancelled: false,
            });
            // The scan thread owns its own cache handle (SQLite connections are not
            // Send-shared); the on-disk DB is the single source of truth.
            let mut cache = match AnalysisCache::open(&db) {
                Ok(c) => c,
                Err(e) => {
                    applog::applog!(error, APP_QA, 3, "analysis cache could not be opened", P2("error", e.to_string()));
                    finish(0, total, e.to_string(), "error".into());
                    return;
                }
            };
            let mut done = 0;
            for f in files {
                if cancelled() {
                    break;
                }
                let verdict = match cache.get_or_analyze(&f, AnalyzeOptions::fast(), Some(&cancel)) {
                    Ok(a) => a.verdict,
                    Err(_) => "error".to_string(),
                };
                if cancelled() {
                    break;
                }
                done += 1;
                let _ = app2.emit(
                    SCAN_CHANNEL,
                    ScanProgress { done, total, path: f.to_string_lossy().into_owned(), verdict, finished: false, cancelled: false },
                );
            }
            finish(done, total, String::new(), String::new());
        })
        .map_err(|e| {
            state.scanning.store(false, Ordering::SeqCst);
            e.to_string()
        })?;

    Ok(())
}

/// Request cancellation of the running scan (and any in-flight full-track analysis
/// that was handed the token). No-op if nothing is running.
#[tauri::command]
pub fn quality_cancel(state: State<'_, QualityState>) {
    applog::applog!(info, APP_QA, 4, "library scan cancel requested");
    state.cancel.store(true, Ordering::SeqCst);
}

/// `true` if a library scan is currently running.
#[tauri::command]
pub fn quality_scanning(state: State<'_, QualityState>) -> bool {
    state.scanning.load(Ordering::SeqCst)
}

/// One cached scan result row (path + verdict label), for restoring the Library view.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedRow {
    /// Absolute file path.
    pub path: String,
    /// Verdict label (same values the scan progress ticks use).
    pub verdict: String,
    /// Human-readable reason (ux-005 #3: the playlist verdict pill's tooltip).
    pub reason: String,
}

/// Every previously-analyzed `(path, verdict)` row from the cache, so the Library
/// quality panel restores its results after a panel switch or app restart instead of
/// showing the empty "Scan your music" state (fix-ux-003 B3). Read-only; never
/// re-reads an audio file. An empty cache returns an empty list (the first-run state).
#[tauri::command]
pub fn quality_cached_results(app: AppHandle, state: State<'_, QualityState>) -> Result<Vec<CachedRow>, String> {
    with_cache(&app, &state, |cache| {
        let rows = cache.list_verdicts_with_reason().map_err(|e| e.to_string())?;
        Ok(rows.into_iter().map(|(path, verdict, reason)| CachedRow { path, verdict, reason }).collect())
    })
}
