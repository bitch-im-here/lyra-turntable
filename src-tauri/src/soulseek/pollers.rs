use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use lyra_soulseek::models::{group_results, ResultGroup, SearchFilters};
use lyra_soulseek::SlskdClient;
use tauri::{AppHandle, Emitter};

use super::models::{
    build_update, emit_file_cap, ImportItem, SearchHandle, SearchMeta, TransferSnapshot,
};

/// How long a search poll thread runs before giving up (slskd stops collecting
/// after ~15 s; we allow a margin).
const SEARCH_POLL_BUDGET: Duration = Duration::from_secs(25);
/// Poll cadence for search results and transfer progress.
const POLL_INTERVAL: Duration = Duration::from_millis(1000);

/// Stream a synthetic `files`-file result over `soulseek://search/{id}` in `ticks`
/// growing emits (the real IPC path, cap applied). Shared by the test command and the
/// `LYRA_SLSK_MEMTEST_FILES` hook in [`super::soulseek_search`], so the REAL UI (which
/// subscribes to that id) renders it exactly as a live search.
pub(super) fn spawn_fake_emitter(
    app: AppHandle,
    handle: SearchHandle,
    id: String,
    files: usize,
    ticks: usize,
) {
    let channel = format!("soulseek://search/{id}");
    let cap = emit_file_cap();
    std::thread::Builder::new()
        .name("lyra-slsk-memtest".into())
        .spawn(move || {
            run_fake_emitter(
                &handle,
                &id,
                files,
                ticks,
                cap,
                |update| {
                    let _ = app.emit(&channel, update);
                },
                || std::thread::sleep(Duration::from_millis(800)),
            );
        })
        .ok();
}

fn run_fake_emitter(
    handle: &SearchHandle,
    id: &str,
    files: usize,
    ticks: usize,
    cap: usize,
    mut emit: impl FnMut(&super::models::SearchUpdate),
    mut sleep: impl FnMut(),
) {
    let ticks = ticks.max(1);
    let all = gen_fake_groups(files);
    let total_files = files as i32;
    // Mirror the real poller's coalesce so the benchmark reflects shipped behaviour.
    let mut last_sig: Option<(usize, usize)> = None;
    for t in 1..=ticks {
        let frac = t as f64 / ticks as f64;
        let n = (((all.len() as f64) * frac).ceil() as usize).clamp(1, all.len());
        let slice: Vec<ResultGroup> = all[..n].to_vec();
        let finished = t == ticks;
        let fc = if finished {
            total_files
        } else {
            ((total_files as f64) * frac) as i32
        };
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
        let (update, sig) = build_update(id, &meta, &slice, &filters, cap);
        if !finished && last_sig == Some(sig) {
            sleep();
            continue;
        }
        last_sig = Some(sig);
        emit(&update);
        sleep();
    }
}

/// Build a realistic grouped result of ~`target` files (users → folders → files with
/// full remote backslash paths), mirroring what `group_results` produces from slskd.
pub(super) fn gen_fake_groups(target: usize) -> Vec<ResultGroup> {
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
                let name = format!(
                    "{:02} - A Reasonably Long Track Title That People Use {u}.{i}.flac",
                    i + 1
                );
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
            has_free_upload_slot: u.is_multiple_of(2),
            queue_length: (u % 5) as i64,
            upload_speed: 1_000_000 + (u % 9) as i64 * 500_000,
            folders,
            file_count: group_files,
        });
        u += 1;
    }
    groups
}

/// Poll a search and emit grouped, filtered results until it completes, the
/// budget elapses, or it is cancelled.
pub(super) fn spawn_search_poller(
    app: AppHandle,
    client: SlskdClient,
    id: String,
    handle: SearchHandle,
) {
    let channel = format!("soulseek://search/{id}");
    let cap = emit_file_cap();
    std::thread::Builder::new()
        .name("lyra-slsk-search".into())
        .spawn(move || {
            run_search_poller(
                &id,
                &handle,
                cap,
                SEARCH_POLL_BUDGET,
                || client.get_search(&id, true).map_err(|e| e.to_string()),
                |update| app.emit(&channel, update).map_err(|e| e.to_string()),
                || std::thread::sleep(POLL_INTERVAL),
            );
        })
        .ok();
}

fn run_search_poller(
    id: &str,
    handle: &SearchHandle,
    cap: usize,
    budget: Duration,
    mut fetch: impl FnMut() -> Result<lyra_soulseek::models::Search, String>,
    mut emit: impl FnMut(&super::models::SearchUpdate) -> Result<(), String>,
    mut sleep: impl FnMut(),
) {
    let start = Instant::now();
    let mut errors = 0u32;
    applog::applog!(info, APP_SLSK, 8, "search poller started", P2("search", id));
    // Signature of the last capped set we emitted, keyed on the EMITTED
    // content (kept files + group count), NOT the true file_count: once the
    // capped prefix is full the shipped payload is identical even as slskd's
    // total keeps climbing, so this lets the poller stop re-shipping the same
    // multi-thousand-file payload every second (mem-001 coalesce). The counter
    // freezes at the capped count until the terminal emit carries the true total.
    let mut last_sig: Option<(usize, usize)> = None;
    loop {
        if handle.cancel.load(Ordering::SeqCst) {
            applog::applog!(
                info,
                APP_SLSK,
                9,
                "search poller cancelled",
                P2("search", id)
            );
            break;
        }
        match poll_and_emit_once(id, handle, cap, false, &mut last_sig, &mut fetch, &mut emit) {
            Ok(true) => {
                applog::applog!(
                    info,
                    APP_SLSK,
                    10,
                    "search completed",
                    P2("search", id),
                    P2("elapsed_ms", start.elapsed().as_millis() as u64)
                );
                break;
            }
            Ok(false) => errors = 0, // still running
            Err(()) => {
                errors += 1;
                if errors >= 5 {
                    applog::applog!(
                        error,
                        APP_SLSK,
                        11,
                        "search poller gave up after repeated errors",
                        P2("search", id)
                    );
                    break;
                }
            }
        }
        if start.elapsed() > budget {
            applog::applog!(
                warn,
                APP_SLSK,
                12,
                "search poll budget elapsed",
                P2("search", id)
            );
            // Emit a final snapshot marked finished so the UI stops spinning.
            let _ = poll_and_emit_once(id, handle, cap, true, &mut last_sig, &mut fetch, &mut emit);
            break;
        }
        sleep();
    }
}

/// Poll slskd once, cache the FULL unfiltered grouped result + meta on `handle` (so a
/// chip toggle can re-emit from them — mem-002), then emit the filtered+capped payload
/// unless the coalesce signature is unchanged. Returns `Ok(finished)` on success or
/// `Err(())` if the slskd request failed. `force_finished` marks the emit terminal
/// (used when the poll budget elapses) so the UI stops spinning.
#[allow(clippy::too_many_arguments)]
fn poll_and_emit_once(
    id: &str,
    handle: &SearchHandle,
    cap: usize,
    force_finished: bool,
    last_sig: &mut Option<(usize, usize)>,
    fetch: &mut impl FnMut() -> Result<lyra_soulseek::models::Search, String>,
    emit: &mut impl FnMut(&super::models::SearchUpdate) -> Result<(), String>,
) -> Result<bool, ()> {
    match fetch() {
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
                if let Err(e) = emit(&update) {
                    applog::applog!(
                        error,
                        APP_SLSK,
                        13,
                        "search emit failed",
                        P2("search", id),
                        P2("error", e)
                    );
                }
            }
            Ok(finished)
        }
        Err(e) => {
            applog::applog!(
                warn,
                APP_SLSK,
                14,
                "slskd poll failed",
                P2("search", id),
                P2("error", e)
            );
            Err(())
        }
    }
}

/// Poll all downloads, emit snapshots, and fire an import event the first time a
/// transfer completes successfully.
/// Canonical map key matching `SoulseekPanel.tsx`'s `username\0filename`.
pub(super) fn import_key(username: &str, filename: &str) -> String {
    format!("{username}\u{0000}{filename}")
}

/// Resolve and store one completed transfer's local path when not cached yet.
pub(super) fn resolve_and_cache_import(
    downloads_dir: &Path,
    imports: &Mutex<HashMap<String, ImportItem>>,
    t: &lyra_soulseek::models::Transfer,
) -> Option<ImportItem> {
    let key = import_key(&t.username, &t.filename);
    if let Some(existing) = imports.lock().unwrap().get(&key).cloned() {
        return Some(existing);
    }
    let path = lyra_soulseek::import::resolve_completed_path(downloads_dir, &t.filename, t.size)?;
    let item = ImportItem {
        path: path.to_string_lossy().into_owned(),
        username: t.username.clone(),
        filename: t.filename.clone(),
    };
    imports.lock().unwrap().insert(key, item.clone());
    Some(item)
}

pub(super) fn spawn_transfer_monitor(
    app: AppHandle,
    client: SlskdClient,
    downloads_dir: PathBuf,
    imports: Arc<Mutex<HashMap<String, ImportItem>>>,
    run: Arc<AtomicBool>,
) {
    std::thread::Builder::new()
        .name("lyra-slsk-transfers".into())
        .spawn(move || {
            run_transfer_monitor(
                &downloads_dir,
                &imports,
                &run,
                || client.downloads().ok(),
                |snap| {
                    let _ = app.emit("soulseek://transfer", snap);
                },
                |item| {
                    let _ = app.emit("soulseek://import", item);
                },
                || std::thread::sleep(POLL_INTERVAL),
            );
        })
        .ok();
}

fn run_transfer_monitor(
    downloads_dir: &Path,
    imports: &Mutex<HashMap<String, ImportItem>>,
    run: &AtomicBool,
    mut fetch: impl FnMut() -> Option<Vec<lyra_soulseek::UserDownloads>>,
    mut emit_transfer: impl FnMut(&TransferSnapshot),
    mut emit_import: impl FnMut(&ImportItem),
    mut sleep: impl FnMut(),
) {
    let mut emitted: HashSet<String> = HashSet::new();
    let mut misses: HashMap<String, u32> = HashMap::new();
    while run.load(Ordering::SeqCst) {
        if let Some(users) = fetch() {
            let transfers = lyra_soulseek::UserDownloads::flatten(&users);
            emit_transfer(&TransferSnapshot {
                transfers: transfers.clone(),
            });

            for t in &transfers {
                if !t.succeeded() || emitted.contains(&t.id) {
                    continue;
                }
                // Retry immediately for ~12s (slskd flush/rename race), then back off.
                let miss = misses.get(&t.id).copied().unwrap_or(0);
                if miss >= 10 && miss % 25 != 0 {
                    misses.insert(t.id.clone(), miss + 1);
                    continue;
                }
                if let Some(item) = resolve_and_cache_import(downloads_dir, imports, t) {
                    emitted.insert(t.id.clone());
                    misses.remove(&t.id);
                    emit_import(&item);
                } else {
                    misses.insert(t.id.clone(), miss + 1);
                }
            }
        }
        sleep();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lyra_soulseek::models::{DirectoryDownloads, Search, SearchResponse, SlskdFile, Transfer};

    fn sample_search(state: &str, is_complete: bool, files: &[&str]) -> Search {
        Search {
            id: "s1".into(),
            state: state.into(),
            is_complete,
            response_count: 1,
            file_count: files.len() as i32,
            responses: vec![SearchResponse {
                username: "u1".into(),
                file_count: files.len() as i32,
                files: files
                    .iter()
                    .map(|f| SlskdFile {
                        filename: (*f).into(),
                        size: 1000,
                        extension: Some("flac".into()),
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    #[test]
    fn fake_emitter_coalesces_unchanged_ticks_and_finishes_on_last() {
        let handle = SearchHandle::default();
        let mut updates = Vec::new();
        let mut sleeps = 0;
        run_fake_emitter(
            &handle,
            "mem-1",
            40,
            4,
            1,
            |u| updates.push(u.clone()),
            || sleeps += 1,
        );
        assert_eq!(sleeps, 4);
        assert!(
            updates.len() <= 2,
            "cap=1 makes intermediate ticks coalesce: {}",
            updates.len()
        );
        assert!(updates.last().unwrap().finished);
        assert_eq!(updates.last().unwrap().file_count, 40);
        assert!(handle.latest.lock().unwrap().is_some());
    }

    #[test]
    fn search_poller_coalesces_resets_errors_and_completes() {
        let handle = SearchHandle::default();
        let err = || Err::<Search, String>("transient".into());
        // Four errors, a success, four more errors: only a reset after the success keeps
        // the poller below its five-in-a-row limit so it reaches the completed search.
        let mut seq = vec![
            Ok(sample_search("InProgress", false, &["@@u1\\a\\1.flac"])),
            Ok(sample_search("InProgress", false, &["@@u1\\a\\1.flac"])), // coalesced
            err(),
            err(),
            err(),
            err(),
            Ok(sample_search(
                "InProgress",
                false,
                &["@@u1\\a\\1.flac", "@@u1\\a\\2.flac"],
            )),
            err(),
            err(),
            err(),
            err(),
            Ok(sample_search(
                "Completed, Succeeded",
                true,
                &["@@u1\\a\\1.flac", "@@u1\\a\\2.flac"],
            )),
        ]
        .into_iter();
        let mut emitted = Vec::new();
        run_search_poller(
            "s1",
            &handle,
            100,
            Duration::from_secs(60),
            || seq.next().unwrap(),
            |u| {
                emitted.push((u.file_count, u.finished));
                Ok(())
            },
            || {},
        );
        assert_eq!(emitted, vec![(1, false), (2, false), (2, true)]);
    }

    #[test]
    fn search_poller_handles_cancel_repeated_errors_budget_and_emit_failure() {
        // Immediate cancel skips fetching entirely.
        let cancelled = SearchHandle::default();
        cancelled.cancel.store(true, Ordering::SeqCst);
        let mut calls = 0;
        run_search_poller(
            "sc",
            &cancelled,
            10,
            Duration::from_secs(10),
            || {
                calls += 1;
                Err("should not run".into())
            },
            |_| Ok(()),
            || {},
        );
        assert_eq!(calls, 0);

        // Five consecutive errors terminate polling.
        let err_handle = SearchHandle::default();
        let mut err_calls = 0;
        run_search_poller(
            "se",
            &err_handle,
            10,
            Duration::from_secs(10),
            || {
                err_calls += 1;
                Err("offline".into())
            },
            |_| Ok(()),
            || {},
        );
        assert_eq!(err_calls, 5);

        // Zero budget emits a forced terminal snapshot even when search is still InProgress.
        let budget_handle = SearchHandle::default();
        let mut finished_flags = Vec::new();
        run_search_poller(
            "sb",
            &budget_handle,
            10,
            Duration::from_nanos(0),
            || Ok(sample_search("InProgress", false, &["@@u1\\a\\1.flac"])),
            |u| {
                finished_flags.push(u.finished);
                Err("webview closed".into())
            },
            || {},
        );
        assert_eq!(finished_flags, vec![false, true]);
    }

    #[test]
    fn transfer_monitor_emits_once_and_backs_off_on_missing_file() {
        let dir = std::env::temp_dir().join(format!("lyra-slsk-mon-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sub = dir.join("artist");
        std::fs::create_dir_all(&sub).unwrap();
        let file = sub.join("01.flac");
        let imports = Mutex::new(HashMap::new());
        let run = AtomicBool::new(true);
        let tick = std::cell::Cell::new(0u32);
        let mut snapshots = 0u32;
        let mut imported = Vec::new();

        run_transfer_monitor(
            &dir,
            &imports,
            &run,
            || {
                tick.set(tick.get() + 1);
                if tick.get() == 12 {
                    // The file lands during the back-off (misses 10..24 are skipped), so it is
                    // only picked up by the retry at miss 25, on tick 26.
                    std::fs::write(&file, b"abcd").unwrap();
                }
                if tick.get() >= 28 {
                    run.store(false, Ordering::SeqCst);
                }
                let t = Transfer {
                    id: "t1".into(),
                    username: "peer1".into(),
                    filename: "@peer1\\Music\\artist\\01.flac".into(),
                    size: 4,
                    state: "Completed, Succeeded".into(),
                    ..Default::default()
                };
                let active = Transfer {
                    id: "t2".into(),
                    username: "peer1".into(),
                    filename: "@peer1\\Music\\artist\\02.flac".into(),
                    size: 4,
                    state: "InProgress".into(),
                    ..Default::default()
                };
                Some(vec![lyra_soulseek::UserDownloads {
                    username: "peer1".into(),
                    directories: vec![DirectoryDownloads {
                        directory: "artist".into(),
                        file_count: 2,
                        files: vec![t, active],
                    }],
                }])
            },
            |_| snapshots += 1,
            |item| imported.push((tick.get(), PathBuf::from(&item.path))),
            || {},
        );
        assert_eq!(snapshots, 28);
        assert_eq!(
            imported,
            vec![(26, file)],
            "one import, at the first retry after the back-off"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_and_cache_import_caches_found_file() {
        let dir = std::env::temp_dir().join(format!("lyra-slsk-poll-test-{}", std::process::id()));
        let sub = dir.join("artist");
        std::fs::create_dir_all(&sub).unwrap();
        let file = sub.join("01 Track.flac");
        std::fs::write(&file, b"abcd").unwrap();

        let imports = Mutex::new(HashMap::new());
        let t = lyra_soulseek::models::Transfer {
            id: "t1".into(),
            username: "peer1".into(),
            filename: "@peer1\\Music\\01 Track.flac".into(),
            size: 4,
            state: "Completed, Succeeded".into(),
            ..Default::default()
        };

        let first = resolve_and_cache_import(&dir, &imports, &t).unwrap();
        assert_eq!(PathBuf::from(&first.path), file);

        // Removing the file afterwards still returns the cached path cleanly.
        let _ = std::fs::remove_dir_all(&dir);
        let second = resolve_and_cache_import(&dir, &imports, &t).unwrap();
        assert_eq!(second.path, first.path);
    }
}
