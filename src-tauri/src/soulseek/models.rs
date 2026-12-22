use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use lyra_soulseek::models::{filter_result_groups, ResultGroup, SearchFilters, Transfer};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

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
pub(super) fn emit_file_cap() -> usize {
    parse_emit_cap(std::env::var("LYRA_SLSK_EMIT_CAP").ok().as_deref())
}

fn parse_emit_cap(raw: Option<&str>) -> usize {
    match raw {
        Some(v) => match v.trim().parse::<usize>() {
            Ok(0) => usize::MAX,
            Ok(n) => n,
            Err(_) => EMIT_FILE_CAP,
        },
        None => EMIT_FILE_CAP,
    }
}

/// Truncate `groups` so at most `cap` files are kept (folders/groups emptied by the
/// cap are dropped). Returns the capped groups, the number of files kept, and whether
/// anything was dropped. Group order and within-group order are preserved, so the
/// kept prefix is stable across polls (slskd appends responses) — which lets the
/// poller skip re-emitting an unchanged capped set.
pub(super) fn cap_groups(groups: Vec<ResultGroup>, cap: usize) -> (Vec<ResultGroup>, usize, bool) {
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
pub(super) fn build_update(
    id: &str,
    meta: &SearchMeta,
    full_groups: &[ResultGroup],
    filters: &SearchFilters,
    cap: usize,
) -> (SearchUpdate, (usize, usize)) {
    let (filtered, match_count) = filter_result_groups(full_groups, filters);
    let (groups, kept, truncated) = cap_groups(filtered, cap);
    let total: usize = full_groups.iter().map(|g| g.file_count).sum();
    if filters.is_active() && match_count == 0 && total > 0 && first_zero_report(id, filters, total)
    {
        // The reported symptom: a filter that removes every file. A file with no reported
        // bit depth / sample rate is dropped when the matching minimum is set.
        let files = full_groups
            .iter()
            .flat_map(|g| &g.folders)
            .flat_map(|f| &f.files);
        let (no_depth, no_rate) = files.fold((0usize, 0usize), |(d, r), f| {
            (
                d + usize::from(f.bit_depth.is_none()),
                r + usize::from(f.sample_rate.is_none()),
            )
        });
        applog::applog!(
            warn,
            APP_SLSK,
            1,
            "filter left no results",
            P2("search", id),
            P2("filters", describe_filters(filters)),
            P2("total_files", total),
            P2("files_without_bit_depth", no_depth),
            P2("files_without_sample_rate", no_rate)
        );
    }
    applog::applog!(
        debug,
        APP_SLSK,
        2,
        "search update built",
        P2("search", id),
        P2("filters", describe_filters(filters)),
        P2("total_files", total),
        P2("matching_files", match_count),
        P2("emitted_files", kept),
        P2("emitted_groups", groups.len()),
        P2("truncated", truncated)
    );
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
// Per-search shared handle
// ---------------------------------------------------------------------------

/// Per-search live state, shared between the poll thread and
/// [`super::soulseek_set_search_filters`] (mem-002). Holds the cancel flag, the current
/// quality filters, and the latest FULL (unfiltered) grouped result so toggling a
/// chip can re-filter + re-emit from it with no new network search.
#[derive(Clone, Default)]
pub(super) struct SearchHandle {
    /// Set true to stop the poll thread.
    pub(super) cancel: Arc<AtomicBool>,
    /// Current quality filters (applied before the emit cap). The UI updates these
    /// via `soulseek_set_search_filters`.
    pub(super) filters: Arc<Mutex<SearchFilters>>,
    /// The latest FULL unfiltered grouped result the poller has seen, so a filter
    /// toggle re-emits from it without re-querying slskd. `None` until the first poll.
    pub(super) latest: Arc<Mutex<Option<Vec<ResultGroup>>>>,
    /// The latest raw `(state, is_complete, response_count, file_count)` so a
    /// re-emit on a filter change carries honest counts and the right `finished` flag.
    pub(super) meta: Arc<Mutex<SearchMeta>>,
}

/// True the first time this (search, filters, total) ends with zero matches. `build_update`
/// runs on every poll tick, so the warning would otherwise repeat for the whole search.
/// shortcut: remembers only the last report, so two searches updating alternately warn again.
fn first_zero_report(id: &str, filters: &SearchFilters, total: usize) -> bool {
    static LAST: Mutex<Option<(String, String, usize)>> = Mutex::new(None);
    let key = (id.to_string(), describe_filters(filters), total);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    if last.as_ref() == Some(&key) {
        return false;
    }
    *last = Some(key);
    true
}

/// Compact description of the active filters for the log.
pub(super) fn describe_filters(f: &SearchFilters) -> String {
    format!(
        "formats={:?} lossless_only={} min_bit_depth={:?} min_sample_rate={:?}",
        f.formats, f.lossless_only, f.min_bit_depth, f.min_sample_rate
    )
}

/// The slskd-side counters for the latest poll (so a filter-change re-emit matches
/// what the live stream last reported).
#[derive(Clone, Default)]
pub(super) struct SearchMeta {
    pub(super) state: String,
    pub(super) is_complete: bool,
    pub(super) response_count: i32,
    pub(super) file_count: i32,
    pub(super) finished: bool,
}

// ---------------------------------------------------------------------------
// Payload shapes (sent to the webview)
// ---------------------------------------------------------------------------

/// Status of the plugin (reply to [`super::soulseek_status`]).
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

/// Optional overrides for [`super::soulseek_enable`].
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

/// Progress of a one-time [`super::soulseek_enable`] (event `soulseek://enable`), so the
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
    pub(super) fn phase(phase: &str) -> Self {
        Self {
            phase: phase.into(),
            bytes: None,
            total: None,
            kind: None,
            message: None,
        }
    }
    pub(super) fn downloading(bytes: u64, total: Option<u64>) -> Self {
        Self {
            phase: "downloading".into(),
            bytes: Some(bytes),
            total,
            kind: None,
            message: None,
        }
    }
    pub(super) fn error(kind: &str, message: String) -> Self {
        Self {
            phase: "error".into(),
            bytes: None,
            total: None,
            kind: Some(kind.into()),
            message: Some(message),
        }
    }
}

/// Classify an enable failure message into a coarse kind the UI maps to copy.
pub(super) fn classify_enable_error(msg: &str) -> &'static str {
    let m = msg.to_ascii_lowercase();
    if m.contains("download") || m.contains("hash") || m.contains("transport") || m.contains("http")
    {
        "download"
    } else if m.contains("port") || m.contains("address") || m.contains("bind") {
        "port"
    } else if m.contains("unauthor")
        || m.contains("password")
        || m.contains("credential")
        || m.contains("login")
    {
        "auth"
    } else {
        "other"
    }
}

// ---------------------------------------------------------------------------
// Path & download-root helpers
// ---------------------------------------------------------------------------

/// The parent directory of a local file path, or `None` for a URL/stream (anything
/// with a `://` scheme) or a path with no parent. Used to turn playlist file paths
/// into candidate share roots.
pub(super) fn parent_dir_of(path: &str) -> Option<String> {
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
pub(super) fn collapse_roots(dirs: Vec<String>) -> Vec<String> {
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
pub(super) fn decide_downloads_dir(
    explicit: Option<&str>,
    stored: Option<&str>,
    old_default: &std::path::Path,
    music_default: &std::path::Path,
    old_default_has_files: bool,
) -> PathBuf {
    let same = |a: &std::path::Path, b: &std::path::Path| {
        norm_segments(&a.to_string_lossy()) == norm_segments(&b.to_string_lossy())
    };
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
pub(super) fn music_base(app: &AppHandle) -> Option<PathBuf> {
    music_base_from(std::env::var_os("LYRA_SLSK_MUSIC_DIR"), || {
        app.path().audio_dir().ok()
    })
}

/// Body of [`music_base`] with the override value and the OS Music folder passed in.
fn music_base_from(
    override_dir: Option<std::ffi::OsString>,
    audio_dir: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(d) = override_dir {
        if !d.is_empty() {
            return Some(PathBuf::from(d));
        }
    }
    audio_dir()
}

/// True if `dir` exists and contains at least one entry (file or subfolder).
pub(super) fn dir_has_files(dir: &std::path::Path) -> bool {
    std::fs::read_dir(dir)
        .map(|mut it| it.next().is_some())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::soulseek::pollers::gen_fake_groups;

    #[test]
    fn classify_enable_error_buckets_messages() {
        assert_eq!(
            classify_enable_error("download failed for https://…"),
            "download"
        );
        assert_eq!(
            classify_enable_error("HashMismatch: expected .. actual .."),
            "download"
        );
        assert_eq!(
            classify_enable_error("address already in use (port 5030)"),
            "port"
        );
        assert_eq!(classify_enable_error("could not bind listen port"), "port");
        assert_eq!(classify_enable_error("Unauthorized"), "auth");
        assert_eq!(
            classify_enable_error("bad password / login refused"),
            "auth"
        );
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
        assert!(
            truncated,
            "a 5000-file set capped at 2000 must report truncated"
        );
        assert!(kept <= 2000, "kept {kept} must not exceed the cap");
        assert!(kept >= 2000 - 24, "kept {kept} should be close to the cap");
        let emitted: usize = capped
            .iter()
            .map(|g| g.folders.iter().map(|f| f.files.len()).sum::<usize>())
            .sum();
        assert_eq!(
            emitted, kept,
            "per-group file_count sum must match the kept count"
        );
        for g in &capped {
            let g_files: usize = g.folders.iter().map(|f| f.files.len()).sum();
            assert_eq!(
                g.file_count, g_files,
                "group.file_count must equal its emitted files"
            );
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
        assert_eq!(
            got,
            vec![
                "D:\\Music".to_string(),
                "D:\\MusicVideos".to_string(),
                "C:\\Hi-Res".to_string()
            ]
        );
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
        assert_eq!(
            got,
            vec!["C:\\Music".to_string(), "E:\\Lossless".to_string()]
        );
    }

    #[test]
    fn parent_dir_of_skips_urls_and_returns_folder() {
        assert_eq!(
            parent_dir_of("C:\\Music\\Album\\01.flac").as_deref(),
            Some("C:\\Music\\Album")
        );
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
        assert_eq!(
            decide_downloads_dir(None, None, old, music, false),
            music.to_path_buf()
        );
        // First enable, old default already has files → keep them in place.
        assert_eq!(
            decide_downloads_dir(None, None, old, music, true),
            old.to_path_buf()
        );
        // Stored = empty old default → migrate to Music.
        assert_eq!(
            decide_downloads_dir(
                None,
                Some("C:\\AppData\\soulseek\\downloads"),
                old,
                music,
                false
            ),
            music.to_path_buf(),
        );
        // Stored = old default WITH files → keep it (don't abandon downloads).
        assert_eq!(
            decide_downloads_dir(
                None,
                Some("C:\\AppData\\soulseek\\downloads"),
                old,
                music,
                true
            ),
            old.to_path_buf(),
        );
        // Stored = a real user choice → keep it.
        assert_eq!(
            decide_downloads_dir(None, Some("F:\\Soulseek"), old, music, false),
            PathBuf::from("F:\\Soulseek"),
        );
    }

    #[test]
    fn zero_result_warning_repeats_only_when_something_changes() {
        let f = SearchFilters {
            formats: vec!["dsf".into()],
            ..Default::default()
        };
        assert!(first_zero_report("s-warn", &f, 100));
        assert!(
            !first_zero_report("s-warn", &f, 100),
            "same search, filters and total: silent"
        );
        assert!(
            first_zero_report("s-warn", &f, 120),
            "more results arrived: report again"
        );
        let g = SearchFilters {
            formats: vec!["dff".into()],
            ..Default::default()
        };
        assert!(
            first_zero_report("s-warn", &g, 120),
            "filters changed: report again"
        );
    }

    #[test]
    fn describe_filters_lists_active_values() {
        let f = SearchFilters {
            formats: vec!["flac".into()],
            lossless_only: true,
            min_bit_depth: Some(24),
            min_sample_rate: None,
        };
        let d = describe_filters(&f);
        assert!(
            d.contains("flac") && d.contains("lossless_only=true") && d.contains("Some(24)"),
            "{d}"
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
            gs.iter()
                .flat_map(|g| {
                    g.folders
                        .iter()
                        .flat_map(|f| f.files.iter().map(|x| x.filename.clone()))
                })
                .collect()
        };
        // Both halves contain >2000 files, so both capped sets are the same first 2000.
        assert_eq!(files_of(&cap_prefix), files_of(&cap_full));
    }

    #[test]
    fn parse_emit_cap_handles_unset_zero_valid_and_invalid() {
        assert_eq!(parse_emit_cap(None), EMIT_FILE_CAP);
        assert_eq!(parse_emit_cap(Some("0")), usize::MAX);
        assert_eq!(parse_emit_cap(Some(" 250 ")), 250);
        assert_eq!(parse_emit_cap(Some("nope")), EMIT_FILE_CAP);
        let _g = crate::paths::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let prev = std::env::var_os("LYRA_SLSK_EMIT_CAP");
        std::env::set_var("LYRA_SLSK_EMIT_CAP", "123");
        let got = emit_file_cap();
        match prev {
            Some(v) => std::env::set_var("LYRA_SLSK_EMIT_CAP", v),
            None => std::env::remove_var("LYRA_SLSK_EMIT_CAP"),
        }
        assert_eq!(got, 123);
    }

    #[test]
    fn build_update_filters_before_cap_and_reports_zero_match_diagnostics() {
        let mut full = gen_fake_groups(40);
        // Drop bit depth on the first file so the zero-result diagnostic path inspects None values.
        full[0].folders[0].files[0].bit_depth = None;
        full[0].folders[0].files[0].sample_rate = None;
        let meta = SearchMeta {
            state: "InProgress".into(),
            is_complete: false,
            response_count: 2,
            file_count: 40,
            finished: false,
        };
        let flac = SearchFilters {
            formats: vec!["flac".into()],
            ..Default::default()
        };
        let (u, sig) = build_update("s-bu-1", &meta, &full, &flac, 5);
        assert_eq!(u.id, "s-bu-1");
        assert!(u.truncated);
        assert_eq!(u.match_count, 40);
        assert_eq!(sig.0, 5);
        assert_eq!(u.groups.len(), sig.1);

        let none = SearchFilters {
            formats: vec!["dsf".into()],
            ..Default::default()
        };
        let (u0, sig0) = build_update("s-bu-zero", &meta, &full, &none, 10);
        assert_eq!(u0.match_count, 0);
        assert_eq!(sig0, (0, 0));
        assert!(!u0.truncated);
    }

    #[test]
    fn cap_groups_stops_mid_folder_and_collapse_roots_skips_empty_entries() {
        let all = gen_fake_groups(30);
        let (capped, kept, truncated) = cap_groups(all, 1);
        assert!(truncated);
        assert_eq!(kept, 1);
        assert_eq!(capped.len(), 1);
        assert_eq!(capped[0].folders.len(), 1);

        let roots = collapse_roots(vec![
            "".into(),
            "   ".into(),
            "///".into(),
            "C:\\Music".into(),
        ]);
        assert_eq!(roots, vec!["C:\\Music"]);
    }

    #[test]
    fn music_base_prefers_a_non_empty_override() {
        let os = PathBuf::from(r"C:\Users\x\Music");
        assert_eq!(
            music_base_from(Some(r"D:\Test Music".into()), || panic!(
                "OS folder must not be asked"
            )),
            Some(PathBuf::from(r"D:\Test Music"))
        );
        assert_eq!(
            music_base_from(Some(std::ffi::OsString::new()), || Some(os.clone())),
            Some(os.clone())
        );
        assert_eq!(music_base_from(None, || Some(os.clone())), Some(os));
        assert_eq!(music_base_from(None, || None), None);
    }

    #[test]
    fn dir_has_files_distinguishes_missing_empty_and_nonempty() {
        let base = std::env::temp_dir().join(format!("lyra-slsk-dirhas-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        assert!(!dir_has_files(&base));
        std::fs::create_dir_all(&base).unwrap();
        assert!(!dir_has_files(&base));
        std::fs::write(base.join("a.flac"), b"x").unwrap();
        assert!(dir_has_files(&base));
        let _ = std::fs::remove_dir_all(&base);
    }
}
