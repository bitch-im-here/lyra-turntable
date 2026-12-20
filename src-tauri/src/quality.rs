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

/// Run `f` against the cache at `db`, opening it on first use.
fn with_cache_at<T>(
    db: &Path,
    state: &QualityState,
    f: impl FnOnce(&mut AnalysisCache) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = state.cache.lock().unwrap();
    if guard.is_none() {
        *guard = Some(AnalysisCache::open(db).map_err(|e| e.to_string())?);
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
    analyze_track(&state, &path, full, || db_path(&app))
}

/// Body of [`quality_analyze_track`]; `db` resolves the cache path (only once the path
/// passed the local-drive check).
fn analyze_track(
    state: &QualityState,
    path: &str,
    full: Option<bool>,
    db: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<Analysis, String> {
    let opts = if full.unwrap_or(false) {
        AnalyzeOptions::full()
    } else {
        AnalyzeOptions::fast()
    };
    let p = PathBuf::from(path);
    if !lyra_library::is_local_entry(&p) {
        return Err("Refused: path must be on a local drive".into());
    }
    with_cache_at(&db()?, state, |cache| {
        cache
            .get_or_analyze(&p, opts, None)
            .map_err(|e| e.to_string())
    })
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
    let (app_emit, app_roots) = (app.clone(), app.clone());
    start_scan(
        &state,
        roots,
        || db_path(&app),
        move |ev| {
            let _ = app_emit.emit(SCAN_CHANNEL, ev);
        },
        move |r| crate::settings::add_library_roots(&app_roots, r),
    )
}

/// Body of [`quality_scan_library`] with the cache path, the progress sink and the
/// roots recorder passed in.
fn start_scan(
    state: &QualityState,
    roots: Vec<String>,
    db_path: impl FnOnce() -> Result<PathBuf, String>,
    emit: impl Fn(ScanProgress) + Send + 'static,
    record_roots: impl FnOnce(&[String]) + Send + 'static,
) -> Result<(), String> {
    if state.scanning.swap(true, Ordering::SeqCst) {
        return Err("a scan is already in progress".into());
    }
    state.cancel.store(false, Ordering::SeqCst);
    applog::applog!(
        info,
        APP_QA,
        1,
        "library scan requested",
        P2("roots", roots.len())
    );

    let db = match db_path() {
        Ok(p) => p,
        Err(e) => {
            state.scanning.store(false, Ordering::SeqCst);
            return Err(e);
        }
    };

    let cancel = Arc::clone(&state.cancel);
    let scanning = Arc::clone(&state.scanning);

    std::thread::Builder::new()
        .name("lyra-quality-scan".into())
        .spawn(move || {
            run_scan_worker(db, roots, cancel, scanning, emit, record_roots);
        })
        .map_err(|e| {
            state.scanning.store(false, Ordering::SeqCst);
            e.to_string()
        })?;

    Ok(())
}

fn run_scan_worker(
    db: PathBuf,
    roots: Vec<String>,
    cancel: Arc<AtomicBool>,
    scanning: Arc<AtomicBool>,
    emit: impl Fn(ScanProgress),
    record_roots: impl FnOnce(&[String]),
) {
    let cancelled = || cancel.load(Ordering::Relaxed);
    let finish = |done, total, path, verdict| {
        let cancelled = cancelled();
        applog::applog!(
            info,
            APP_QA,
            2,
            "library scan finished",
            P2("done", done),
            P2("total", total),
            P2("cancelled", cancelled)
        );
        scanning.store(false, Ordering::SeqCst);
        emit(ScanProgress {
            done,
            total,
            path,
            verdict,
            finished: true,
            cancelled,
        });
    };
    let mut files = Vec::new();
    let local_roots: Vec<String> = roots
        .into_iter()
        .filter(|r| lyra_library::is_local_entry(Path::new(r)))
        .collect();
    for root in &local_roots {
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
    record_roots(&local_roots);
    emit(ScanProgress {
        done: 0,
        total,
        path: String::new(),
        verdict: String::new(),
        finished: false,
        cancelled: false,
    });
    // The scan thread owns its own cache handle (SQLite connections are not
    // Send-shared); the on-disk DB is the single source of truth.
    let mut cache = match AnalysisCache::open(&db) {
        Ok(c) => c,
        Err(e) => {
            applog::applog!(
                error,
                APP_QA,
                3,
                "analysis cache could not be opened",
                P2("error", e.to_string())
            );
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
        emit(ScanProgress {
            done,
            total,
            path: f.to_string_lossy().into_owned(),
            verdict,
            finished: false,
            cancelled: false,
        });
    }
    finish(done, total, String::new(), String::new());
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
pub fn quality_cached_results(
    app: AppHandle,
    state: State<'_, QualityState>,
) -> Result<Vec<CachedRow>, String> {
    cached_results_at(&db_path(&app)?, &state)
}

fn cached_results_at(db: &Path, state: &QualityState) -> Result<Vec<CachedRow>, String> {
    with_cache_at(db, state, |cache| {
        let rows = cache
            .list_verdicts_with_reason()
            .map_err(|e| e.to_string())?;
        Ok(rows
            .into_iter()
            .map(|(path, verdict, reason)| CachedRow {
                path,
                verdict,
                reason,
            })
            .collect())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_wav(frames: u32) -> Vec<u8> {
        let data_len = frames * 4;
        let mut b = Vec::with_capacity(44 + data_len as usize);
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + data_len).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&44_100u32.to_le_bytes());
        b.extend_from_slice(&(44_100u32 * 4).to_le_bytes());
        b.extend_from_slice(&4u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&data_len.to_le_bytes());
        for i in 0..frames * 2 {
            let s = (((i as f32) * 0.05).sin() * 10_000.0) as i16;
            b.extend_from_slice(&s.to_le_bytes());
        }
        b
    }

    #[test]
    fn scan_worker_skips_non_local_roots() {
        let dir =
            std::env::temp_dir().join(format!("lyra-tauri-qa-nonlocal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("tone.wav");
        std::fs::write(&wav, make_wav(4410)).unwrap();
        let db = dir.join("analysis.sqlite");
        let verbatim = format!(r"\\?\{}", wav.display());

        let state = QualityState::default();
        let recorded = Mutex::new(Vec::<String>::new());
        state.scanning.store(true, Ordering::SeqCst);
        run_scan_worker(
            db,
            vec![verbatim, r"\\server\share\music".into()],
            Arc::clone(&state.cancel),
            Arc::clone(&state.scanning),
            |_| {},
            |r| *recorded.lock().unwrap() = r.to_vec(),
        );
        assert!(
            recorded.into_inner().unwrap().is_empty(),
            "non-local roots must be skipped"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_worker_analyzes_caches_and_handles_cancel_and_bad_db() {
        let dir = std::env::temp_dir().join(format!("lyra-tauri-qa-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let music = dir.join("music");
        std::fs::create_dir_all(&music).unwrap();
        let wav = music.join("tone.wav");
        std::fs::write(&wav, make_wav(4410)).unwrap();
        let bad = music.join("corrupt.flac");
        std::fs::write(&bad, b"not-a-flac").unwrap();
        let db = dir.join("analysis.sqlite");

        let state = QualityState::default();
        assert!(cached_results_at(&db, &state).unwrap().is_empty());

        let events = Mutex::new(Vec::<ScanProgress>::new());
        let recorded = Mutex::new(Vec::<String>::new());
        state.scanning.store(true, Ordering::SeqCst);
        run_scan_worker(
            db.clone(),
            vec![music.to_string_lossy().into_owned()],
            Arc::clone(&state.cancel),
            Arc::clone(&state.scanning),
            |ev| events.lock().unwrap().push(ev),
            |r| *recorded.lock().unwrap() = r.to_vec(),
        );
        assert!(!state.scanning.load(Ordering::SeqCst));
        assert_eq!(recorded.into_inner().unwrap().len(), 1);
        let evs = events.into_inner().unwrap();
        assert!(evs.last().unwrap().finished);
        assert!(!evs.last().unwrap().cancelled);
        assert!(evs.iter().any(|e| e.verdict == "unknown"), "got {evs:?}");

        let cached = cached_results_at(&db, &state).unwrap();
        assert_eq!(cached.len(), 2);

        // Cancelled scan finishes immediately without recording roots.
        let cancel_events = Mutex::new(Vec::<ScanProgress>::new());
        state.cancel.store(true, Ordering::SeqCst);
        run_scan_worker(
            db,
            vec![music.to_string_lossy().into_owned()],
            Arc::clone(&state.cancel),
            Arc::clone(&state.scanning),
            |ev| cancel_events.lock().unwrap().push(ev),
            |_| panic!("cancelled scan must not record roots"),
        );
        assert!(
            cancel_events
                .into_inner()
                .unwrap()
                .last()
                .unwrap()
                .cancelled
        );

        // Unopenable DB path reports an error tick cleanly.
        let bad_db = dir.join("no_such_dir").join("analysis.sqlite");
        let err_events = Mutex::new(Vec::<ScanProgress>::new());
        state.cancel.store(false, Ordering::SeqCst);
        run_scan_worker(
            bad_db,
            vec![music.to_string_lossy().into_owned()],
            Arc::clone(&state.cancel),
            Arc::clone(&state.scanning),
            |ev| err_events.lock().unwrap().push(ev),
            |_| {},
        );
        assert_eq!(
            err_events.into_inner().unwrap().last().unwrap().verdict,
            "error"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lyra-tauri-qa-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn analyze_track_refuses_non_local_paths_before_touching_the_cache() {
        let dir = temp("an");
        let state = QualityState::default();
        let err = analyze_track(&state, r"\\example.invalid\share\a.flac", None, || {
            panic!("db must not be resolved")
        })
        .unwrap_err();
        assert!(err.contains("local drive"), "{err}");
        // A db-path failure is reported as the error.
        let wav = dir.join("tone.wav");
        std::fs::write(&wav, make_wav(44_100)).unwrap();
        let wav_s = wav.to_string_lossy().into_owned();
        assert_eq!(
            analyze_track(&state, &wav_s, None, || Err("no config dir".into())).unwrap_err(),
            "no config dir"
        );
        // Fast and full passes both analyze a local file and store it in the cache.
        let db = dir.join("analysis.sqlite");
        let fast = analyze_track(&state, &wav_s, None, || Ok(db.clone())).unwrap();
        let full = analyze_track(&state, &wav_s, Some(true), || Ok(db.clone())).unwrap();
        assert!(!fast.verdict.is_empty());
        assert_eq!(fast.verdict, full.verdict);
        let rows = cached_results_at(&db, &state).unwrap();
        assert!(
            rows.iter().any(|r| r.path == wav_s),
            "analyzed file must be cached: {rows:?}"
        );
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn start_scan_rejects_overlap_resets_on_db_error_and_runs_to_completion() {
        let dir = temp("start");
        let music = dir.join("music");
        std::fs::create_dir_all(&music).unwrap();
        std::fs::write(music.join("a.wav"), make_wav(4_410)).unwrap();
        let state = QualityState::default();

        // A db failure clears the scanning flag so the next scan can start.
        let err = start_scan(
            &state,
            vec![],
            || Err("no config dir".into()),
            |_| {},
            |_| {},
        )
        .unwrap_err();
        assert_eq!(err, "no config dir");
        assert!(!state.scanning.load(Ordering::SeqCst));

        let (tx, rx) = std::sync::mpsc::channel::<ScanProgress>();
        let (rtx, rrx) = std::sync::mpsc::channel::<Vec<String>>();
        let roots = vec![music.to_string_lossy().into_owned()];
        state.cancel.store(true, Ordering::SeqCst); // a stale cancel must be cleared by start
        start_scan(
            &state,
            roots.clone(),
            || Ok(dir.join("analysis.sqlite")),
            move |ev| {
                let _ = tx.send(ev);
            },
            move |r| {
                let _ = rtx.send(r.to_vec());
            },
        )
        .unwrap();
        let mut last = None;
        while let Ok(ev) = rx.recv_timeout(std::time::Duration::from_secs(60)) {
            let fin = ev.finished;
            last = Some(ev);
            if fin {
                break;
            }
        }
        let last = last.expect("scan must report progress");
        assert!(last.finished && !last.cancelled);
        assert_eq!((last.done, last.total), (1, 1));
        assert_eq!(
            rrx.recv_timeout(std::time::Duration::from_secs(5)).unwrap(),
            roots
        );
        // The sender drops only when the worker returns, after its cache handle closed.
        while rx.recv_timeout(std::time::Duration::from_secs(60)).is_ok() {}
        let t0 = std::time::Instant::now();
        while state.scanning.load(Ordering::SeqCst)
            && t0.elapsed() < std::time::Duration::from_secs(10)
        {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(!state.scanning.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_reports_an_undecodable_file_as_unknown_and_keeps_going() {
        let dir = temp("bad");
        let music = dir.join("music");
        std::fs::create_dir_all(&music).unwrap();
        std::fs::write(music.join("a_bad.flac"), b"not audio at all").unwrap();
        std::fs::write(music.join("b_good.wav"), make_wav(4_410)).unwrap();
        let state = QualityState::default();
        let events = Mutex::new(Vec::<ScanProgress>::new());
        run_scan_worker(
            dir.join("analysis.sqlite"),
            vec![music.to_string_lossy().into_owned()],
            Arc::clone(&state.cancel),
            Arc::clone(&state.scanning),
            |ev| events.lock().unwrap().push(ev),
            |_| {},
        );
        let events = events.into_inner().unwrap();
        let verdict_of = |name: &str| {
            events
                .iter()
                .find(|e| e.path.ends_with(name))
                .map(|e| e.verdict.clone())
        };
        // The analyzer reports a file it cannot decode as "unknown" (not a scan error).
        assert_eq!(verdict_of("a_bad.flac").as_deref(), Some("unknown"));
        let good = verdict_of("b_good.wav").expect("the good file is still analyzed");
        assert!(good != "unknown" && good != "error", "{good}");
        let last = events.last().unwrap();
        assert!(last.finished && last.done == 2 && last.total == 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn start_scan_refuses_while_flag_is_set() {
        let state = QualityState::default();
        state.scanning.store(true, Ordering::SeqCst);
        let err = start_scan(
            &state,
            vec![],
            || panic!("must not resolve db"),
            |_| {},
            |_| {},
        )
        .unwrap_err();
        assert!(err.contains("already in progress"));
        assert!(
            state.scanning.load(Ordering::SeqCst),
            "the running scan keeps its flag"
        );
    }
}
