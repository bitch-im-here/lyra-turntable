use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use lyra_soulseek::models::{group_results, ResultGroup, SearchFilters};
use lyra_soulseek::SlskdClient;
use tauri::{AppHandle, Emitter};

use super::models::{build_update, emit_file_cap, ImportItem, SearchHandle, SearchMeta, TransferSnapshot};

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
            let start = Instant::now();
            let mut errors = 0u32;
            applog::applog!(info, APP_SLSK, 8, "search poller started", P2("search", &id));
            // Signature of the last capped set we emitted, keyed on the EMITTED
            // content (kept files + group count), NOT the true file_count: once the
            // capped prefix is full the shipped payload is identical even as slskd's
            // total keeps climbing, so this lets the poller stop re-shipping the same
            // multi-thousand-file payload every second (mem-001 coalesce). The counter
            // freezes at the capped count until the terminal emit carries the true total.
            let mut last_sig: Option<(usize, usize)> = None;
            loop {
                if handle.cancel.load(Ordering::SeqCst) {
                    applog::applog!(info, APP_SLSK, 9, "search poller cancelled", P2("search", &id));
                    break;
                }
                match poll_and_emit_once(&app, &channel, &client, &id, &handle, cap, false, &mut last_sig) {
                    Ok(true) => {
                        applog::applog!(info, APP_SLSK, 10, "search completed", P2("search", &id), P2("elapsed_ms", start.elapsed().as_millis() as u64));
                        break;
                    }
                    Ok(false) => errors = 0,   // still running
                    Err(()) => {
                        errors += 1;
                        if errors >= 5 {
                            applog::applog!(error, APP_SLSK, 11, "search poller gave up after repeated errors", P2("search", &id));
                            break;
                        }
                    }
                }
                if start.elapsed() > SEARCH_POLL_BUDGET {
                    applog::applog!(warn, APP_SLSK, 12, "search poll budget elapsed", P2("search", &id));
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
                if let Err(e) = app.emit(channel, &update) {
                    applog::applog!(error, APP_SLSK, 13, "search emit failed", P2("search", id), P2("error", e.to_string()));
                }
            }
            Ok(finished)
        }
        Err(e) => {
            applog::applog!(warn, APP_SLSK, 14, "slskd poll failed", P2("search", id), P2("error", e.to_string()));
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
            let mut emitted: HashSet<String> = HashSet::new();
            let mut misses: HashMap<String, u32> = HashMap::new();
            while run.load(Ordering::SeqCst) {
                if let Ok(users) = client.downloads() {
                    let transfers = lyra_soulseek::UserDownloads::flatten(&users);
                    let _ = app.emit("soulseek://transfer", &TransferSnapshot { transfers: transfers.clone() });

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
                        if let Some(item) = resolve_and_cache_import(&downloads_dir, &imports, t) {
                            emitted.insert(t.id.clone());
                            misses.remove(&t.id);
                            let _ = app.emit("soulseek://import", &item);
                        } else {
                            misses.insert(t.id.clone(), miss + 1);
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
