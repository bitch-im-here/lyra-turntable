//! Playlist / tag / artwork commands for the native backend (P4.3 wiring).
//!
//! These are the command *surface* the React `NativeBackend` (`src/backend/
//! NativeBackend.ts`) calls. The real bodies live in `lyra-library` (its SQLite
//! [`Playlists`] store, `read_tags` and `artwork`), merged in P4.2. P4.1 defined
//! the DTO shapes below so they match the TypeScript `PlayerBackend` (`Track`,
//! `Playlist`); the wiring here keeps those JSON shapes stable.
//!
//! # Storage
//! The playlist database lives at `playlists.sqlite` under the same Tauri app
//! config dir `settings.json` uses. It is opened lazily on first use and kept in
//! Tauri-managed [`LibraryState`] behind a `Mutex`, mirroring the engine's state.
//!
//! # Robustness
//! Every command returns `Result<_, String>` instead of panicking: a database or
//! file error surfaces to the webview as a rejected promise. `tags_read` and
//! `artwork_read` never fail the whole batch for one bad file — they skip it.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::Engine as _;
use lyra_core::TrackRef;
use lyra_library::{artwork, is_local_entry, read_tags, Playlists, TagCache};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

/// Matches the TypeScript `Playlist` type in `src/backend/PlayerBackend.ts`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistDto {
    /// Stable playlist id (the store's integer primary key, stringified).
    pub id: String,
    /// Display title.
    pub title: String,
    /// `true` if this is the active/selected playlist.
    pub is_current: bool,
    /// Number of items.
    pub item_count: usize,
}

/// Matches the TypeScript `Track` type in `src/backend/PlayerBackend.ts`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackDto {
    /// Track title.
    pub title: String,
    /// Artist.
    pub artist: String,
    /// Album.
    pub album: String,
    /// Length in seconds.
    pub length: f64,
    /// Stable per-item key: the source file path (the webview needs it to build
    /// the engine play queue).
    pub key: String,
    /// Per-playlist track repeat count (`>= 1`, default `1`).
    pub loop_count: u32,
}

/// Tags read from one file, keyed path → `(key, value)` pairs.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagsDto {
    /// Source file path these tags came from.
    pub path: String,
    /// Raw tag key/value pairs in the source container's naming.
    pub tags: Vec<(String, String)>,
}

/// Tauri-managed handle to the playlist store, opened lazily on first use.
#[derive(Default)]
pub struct LibraryState(Mutex<Option<Playlists>>);

/// Path to the playlist database, creating the config dir if needed. Shares the
/// `LYRA_CONFIG_DIR`-aware config dir with settings so the real-app test harness
/// isolates the playlist store from the installed app's real profile.
fn db_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::paths::config_dir(app)?.join("playlists.sqlite"))
}

/// Run `f` against the playlist store, opening it on first use. The store stays
/// locked for the duration of `f`, so commands never race on the connection.
fn with_store<T>(
    app: &AppHandle,
    state: &LibraryState,
    f: impl FnOnce(&mut Playlists) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = state.0.lock().unwrap();
    if guard.is_none() {
        let path = db_path(app)?;
        *guard = Some(Playlists::open(&path).map_err(|e| e.to_string())?);
    }
    f(guard.as_mut().expect("store just opened"))
}

/// Parse a webview playlist id string back into the store's integer key.
fn parse_id(id: &str) -> Result<i64, String> {
    id.parse::<i64>().map_err(|_| format!("invalid playlist id: {id}"))
}

/// Final path component, used as a title fallback when a file has no tags.
fn file_stem(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(path)
        .to_string()
}

/// Resolve one playlist item to its display row via `read_tags`, falling back to
/// the file name when the file is missing or untaggable (never fails).
fn track_dto(item: &TrackRef, loop_count: u32, cache: Option<&mut TagCache>) -> TrackDto {
    let path = item.path.clone();
    let (title, artist, album, length) = match cache
        .and_then(|cache| cache.get_or_read(Path::new(&path)).ok())
        .map_or_else(|| read_tags(Path::new(&path)), Ok)
    {
        Ok(m) => (
            m.title.unwrap_or_else(|| file_stem(&path)),
            m.artist.unwrap_or_default(),
            m.album.unwrap_or_default(),
            m.duration.map(|d| d.as_secs_f64()).unwrap_or(0.0),
        ),
        Err(_) => (file_stem(&path), String::new(), String::new(), 0.0),
    };
    TrackDto { title, artist, album, length, key: path, loop_count: loop_count.max(1) }
}

/// Every track file path across all playlists, in playlist/item order (slsk-polish
/// task 1). Used by the Soulseek share picker to derive candidate library roots from
/// the parent folders of files the user actually has in their playlists. Read-only;
/// returns an empty list if the store cannot be opened. Duplicates are not removed
/// here — the caller de-duplicates when it collapses paths to roots.
pub fn all_playlist_paths(app: &AppHandle, state: &LibraryState) -> Vec<String> {
    with_store(app, state, |store| {
        let mut paths: Vec<String> = Vec::new();
        for pl in store.list().map_err(|e| e.to_string())? {
            for item in store.items(pl.id).map_err(|e| e.to_string())? {
                if !item.path.is_empty() {
                    paths.push(item.path);
                }
            }
        }
        Ok(paths)
    })
    .unwrap_or_default()
}

/// One-time import of foobar2000 v2 playlists into the native library (P8.4).
///
/// Runs on first native startup. If a foobar2000 v2 profile exists under
/// `%APPDATA%\foobar2000-v2\playlists-v2.0\`, its playlists are imported once,
/// then a persisted guard (`AppSettings::foobar_migrated`) is set so it never
/// re-runs and never clobbers playlists the user has since edited. The foobar2000
/// profile is only ever read (never written — RUNBOOK forbidden). If no profile
/// exists this is a no-op and the guard stays unset, so a later foobar2000 install
/// can still be imported once. Any failure is swallowed so startup is never blocked.
#[allow(dead_code)] // no longer run at startup (Lyra is standalone); kept for a future manual import
pub fn migrate_foobar_once(app: &AppHandle) {
    if crate::settings::load(app).foobar_migrated {
        return; // already done: never re-run, never clobber user playlists
    }
    let Some(appdata) = std::env::var_os("APPDATA") else {
        return; // no %APPDATA%: nothing to migrate from
    };
    let profile = Path::new(&appdata).join("foobar2000-v2");
    if !profile.join("playlists-v2.0").join("index.txt").exists() {
        return; // foobar2000 v2 not installed / no playlists: no-op, leave guard unset
    }

    let state = app.state::<LibraryState>();
    let outcome = with_store(app, &state, |store| {
        store.migrate_foobar_playlists(&profile).map_err(|e| e.to_string())
    });
    match outcome {
        Ok(report) => {
            for (title, result) in &report {
                match result {
                    Ok(s) => applog::applog!(info, APP_LIB, 1, "foobar playlist migrated", P2("title", title), P2("imported", s.imported), P2("skipped", s.skipped)),
                    Err(e) => applog::applog!(warn, APP_LIB, 2, "foobar playlist skipped", P2("title", title), P2("error", e.to_string())),
                }
            }
            // Mark done even if individual playlists failed: we attempted the
            // migration against a real profile, so it must not run again.
            if let Err(e) = crate::settings::update(app, |s| s.foobar_migrated = true) {
                applog::applog!(error, APP_LIB, 3, "foobar migrate: could not persist guard, may retry next start", P2("error", e.to_string()));
            }
        }
        // Could not even read the index: leave the guard unset so a transient
        // failure (e.g. a locked profile) can retry on a later start.
        Err(e) => applog::applog!(error, APP_LIB, 4, "foobar migrate aborted, will retry next start", P2("error", e.to_string())),
    }
}

/// List all playlists with their item counts.
#[tauri::command]
pub fn playlists_list(app: AppHandle, state: State<'_, LibraryState>) -> Result<Vec<PlaylistDto>, String> {
    with_store(&app, &state, |store| {
        let playlists = store.list().map_err(|e| e.to_string())?;
        let mut out = Vec::with_capacity(playlists.len());
        for p in playlists {
            let item_count = store.item_count(p.id).map_err(|e| e.to_string())?;
            out.push(PlaylistDto {
                id: p.id.to_string(),
                title: p.title,
                is_current: p.is_current,
                item_count,
            });
        }
        Ok(out)
    })
}

/// Create an empty playlist, returning its new id. It does not become current:
/// the webview owns the "selected playlist" notion (native adds target an
/// explicit id, so no persisted current is needed).
#[tauri::command]
pub fn playlists_create(app: AppHandle, state: State<'_, LibraryState>, title: String) -> Result<String, String> {
    let r = with_store(&app, &state, |store| store.create(&title, false).map(|id| id.to_string()).map_err(|e| e.to_string()));
    match &r {
        Ok(id) => applog::applog!(info, APP_LIB, 5, "playlist created", P2("id", id), P2("title", &title)),
        Err(e) => applog::applog!(error, APP_LIB, 6, "playlist create failed", P2("title", &title), P2("error", e)),
    }
    r
}

/// List the items of a playlist, each resolved to a display row via `read_tags`.
#[tauri::command]
pub fn playlists_items(app: AppHandle, state: State<'_, LibraryState>, id: String) -> Result<Vec<TrackDto>, String> {
    let pid = parse_id(&id)?;
    let items = with_store(&app, &state, |store| store.items_with_loops(pid).map_err(|e| e.to_string()))?;
    let mut cache = TagCache::open(&crate::paths::config_dir(&app)?.join("tags.sqlite")).ok();
    Ok(items.iter().map(|(item, loops)| track_dto(item, *loops, cache.as_mut())).collect())
}

/// Return playback paths in playlist order without opening any audio files.
#[tauri::command]
pub fn playlists_paths(app: AppHandle, state: State<'_, LibraryState>, id: String) -> Result<Vec<String>, String> {
    let pid = parse_id(&id)?;
    with_store(&app, &state, |store| {
        store.items(pid).map(|items| items.into_iter().map(|item| item.path).collect()).map_err(|e| e.to_string())
    })
}

/// Return per-track loop counts in playlist order without opening any audio files.
#[tauri::command]
pub fn playlists_loops(app: AppHandle, state: State<'_, LibraryState>, id: String) -> Result<Vec<u32>, String> {
    let pid = parse_id(&id)?;
    with_store(&app, &state, |store| {
        store
            .items_with_loops(pid)
            .map(|items| items.into_iter().map(|(_, loops)| loops).collect())
            .map_err(|e| e.to_string())
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddResult {
    first_index: Option<usize>,
    added: usize,
}

fn append_paths(store: &mut Playlists, pid: i64, paths: &[String]) -> Result<AddResult, String> {
    let existing = store.items(pid).map_err(|e| e.to_string())?;
    let first_index = paths.first().map(|path| {
        existing.iter().position(|t| t.subtrack.is_none() && t.path == *path).unwrap_or(existing.len())
    });
    let items = dedup_new_items(&existing, paths);
    if !items.is_empty() {
        store.add_items(pid, &items).map_err(|e| e.to_string())?;
    }
    Ok(AddResult { first_index, added: items.len() })
}

/// Set how many times (`1..=99`) an item in a playlist plays before advancing.
#[tauri::command]
pub fn playlists_set_loop(
    app: AppHandle,
    state: State<'_, LibraryState>,
    id: String,
    index: usize,
    loop_count: u32,
) -> Result<(), String> {
    let pid = parse_id(&id)?;
    with_store(&app, &state, |store| store.set_item_loop(pid, index, loop_count).map_err(|e| e.to_string()))
}

/// Append local file paths to a playlist (each becomes a whole-file item).
///
/// A **directory** path (from "Add folder…" or a folder drag-drop, fix-ux-003 B4) is
/// expanded into the audio files it contains — recursively, supported formats only,
/// natural-sorted, non-audio files skipped — instead of being added as one bogus item
/// named after the folder (which then failed to play with a raw OS error, B5). A plain
/// file path is kept as-is (even a non-audio one the user picked explicitly).
///
/// De-duplicated (feat-ui-002): a path already in the playlist, or repeated within
/// this batch (including across expanded folders), is skipped so adding the same track
/// never creates a duplicate row.
#[tauri::command]
pub fn playlists_add(app: AppHandle, state: State<'_, LibraryState>, id: String, paths: Vec<String>) -> Result<AddResult, String> {
    let pid = parse_id(&id)?;
    let expanded = expand_paths(&paths);
    with_store(&app, &state, |store| append_paths(store, pid, &expanded))
}

/// Audio-file extensions a folder expansion accepts (fix-ux-003 B4). Lower-case;
/// a case-insensitive match is done in [`is_audio_file`]. Kept in step with the
/// formats the engine/decoder supports; non-audio files in a folder are skipped.
const AUDIO_EXTENSIONS: &[&str] = &[
    "flac", "wav", "wave", "aif", "aiff", "aifc", "mp3", "m4a", "m4b", "mp4", "aac", "alac",
    "ogg", "oga", "opus", "ape", "wv", "mpc", "dsf", "dff", "wma",
];

/// `true` if `path` has an audio-file extension we expand folders into.
fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// Expand local directories into audio files (recursive, natural-sorted,
/// non-audio skipped) and keep individual local file paths as given. The
/// user's selection order is preserved; within one folder the files are natural-sorted
/// (so `track2` sorts before `track10`). A directory that cannot be read contributes
/// nothing (it never becomes a playable item — fix-ux-003 B5).
fn expand_paths(paths: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(paths.len());
    for p in paths {
        let path = Path::new(p);
        if !is_local_entry(path) {
            continue;
        }
        if path.is_dir() {
            let mut files: Vec<PathBuf> = Vec::new();
            collect_audio_files(path, &mut files);
            out.extend(files.into_iter().map(|f| f.to_string_lossy().into_owned()));
        } else {
            // A local file may be temporarily missing.
            out.push(p.clone());
        }
    }
    out
}

/// Recursively collect audio files under `root` (best-effort). At each directory level
/// the audio files come first — natural-sorted by file name, so `Track 2` precedes
/// `Track 10` — then its subdirectories in natural order (so "Disc 1" before "Disc 2").
/// A folder that cannot be read is simply skipped. Read-only: it only stats/reads the
/// directory, never an audio file's contents here.
fn collect_audio_files(root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut files: Vec<PathBuf> = Vec::new();
    let mut dirs: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        // `file_type()` does not follow symlinks; fall back to a `Path` stat so a
        // symlinked file/dir is still classified (symlinked dirs still recurse, but
        // `read_dir` cycles are bounded by the filesystem's own link resolution).
        let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) || path.is_dir();
        if is_dir {
            dirs.push(path);
        } else if is_audio_file(&path) {
            files.push(path);
        }
    }
    files.sort_by(|a, b| natural_cmp(&name_of(a), &name_of(b)));
    dirs.sort_by(|a, b| natural_cmp(&name_of(a), &name_of(b)));
    out.extend(files);
    for d in dirs {
        collect_audio_files(&d, out);
    }
}

/// Final path component as a string (for natural-sort keys).
fn name_of(p: &Path) -> String {
    p.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string()
}

/// Compare two strings the way a person reads filenames: runs of ASCII digits compare
/// by numeric value, everything else case-insensitively by character.
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let mut ia = a.chars().peekable();
    let mut ib = b.chars().peekable();
    loop {
        match (ia.peek().copied(), ib.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(ca), Some(cb)) => {
                if ca.is_ascii_digit() && cb.is_ascii_digit() {
                    // Compare the two digit runs by numeric value (ignoring leading zeros).
                    let na: String = take_while_digits(&mut ia);
                    let nb: String = take_while_digits(&mut ib);
                    let ta = na.trim_start_matches('0');
                    let tb = nb.trim_start_matches('0');
                    let ord = ta.len().cmp(&tb.len()).then_with(|| ta.cmp(tb));
                    if ord != Ordering::Equal {
                        return ord;
                    }
                    // Equal numeric value: shorter (fewer leading zeros) first, stable.
                    let ord = na.len().cmp(&nb.len());
                    if ord != Ordering::Equal {
                        return ord;
                    }
                } else {
                    let la = ca.to_ascii_lowercase();
                    let lb = cb.to_ascii_lowercase();
                    let ord = la.cmp(&lb);
                    if ord != Ordering::Equal {
                        return ord;
                    }
                    ia.next();
                    ib.next();
                }
            }
        }
    }
}

/// Consume and return the leading run of ASCII digits from `it`.
fn take_while_digits(it: &mut std::iter::Peekable<std::str::Chars<'_>>) -> String {
    let mut s = String::new();
    while let Some(&c) = it.peek() {
        if c.is_ascii_digit() {
            s.push(c);
            it.next();
        } else {
            break;
        }
    }
    s
}

/// New whole-file items for `paths`, skipping any already present in `existing`
/// and any repeated within `paths` (feat-ui-002 de-dup). Order is preserved.
fn dedup_new_items(existing: &[TrackRef], paths: &[String]) -> Vec<TrackRef> {
    let mut seen: std::collections::HashSet<(String, Option<u32>)> =
        existing.iter().map(|t| (t.path.clone(), t.subtrack)).collect();
    let mut items: Vec<TrackRef> = Vec::with_capacity(paths.len());
    for p in paths {
        let tr = TrackRef::file(p.clone());
        if seen.insert((tr.path.clone(), tr.subtrack)) {
            items.push(tr);
        }
    }
    items
}

/// Remove items at the given indices from a playlist.
#[tauri::command]
pub fn playlists_remove(app: AppHandle, state: State<'_, LibraryState>, id: String, indices: Vec<usize>) -> Result<(), String> {
    let pid = parse_id(&id)?;
    with_store(&app, &state, |store| store.remove_items(pid, &indices).map_err(|e| e.to_string()))
}

/// Move the item at `from` to index `to` (drag-to-reorder in the playlist card).
#[tauri::command]
pub fn playlists_reorder(app: AppHandle, state: State<'_, LibraryState>, id: String, from: usize, to: usize) -> Result<(), String> {
    let pid = parse_id(&id)?;
    with_store(&app, &state, |store| store.reorder(pid, from, to).map_err(|e| e.to_string()))
}

/// Reorder a playlist's items by `order` (sort by title/artist/duration).
#[tauri::command]
pub fn playlists_reorder_list(app: AppHandle, state: State<'_, LibraryState>, id: String, order: Vec<usize>) -> Result<(), String> {
    let pid = parse_id(&id)?;
    with_store(&app, &state, |store| store.reorder_order(pid, &order).map_err(|e| e.to_string()))
}

/// Delete a whole playlist (its items go with it). The scratch "Default Playlist"
/// cannot be deleted - it is recreated on every start anyway.
#[tauri::command]
pub fn playlists_delete(app: AppHandle, state: State<'_, LibraryState>, id: String) -> Result<(), String> {
    applog::applog!(info, APP_LIB, 7, "playlist delete requested", P2("id", &id));
    let pid = parse_id(&id)?;
    with_store(&app, &state, |store| {
        let is_default = store
            .list()
            .map_err(|e| e.to_string())?
            .iter()
            .any(|p| p.id == pid && p.title == lyra_library::playlists::DEFAULT_PLAYLIST_TITLE);
        if is_default {
            return Err("the Default Playlist cannot be deleted".into());
        }
        store.remove(pid).map_err(|e| e.to_string())
    })
}

/// Clear all items from a playlist.
#[tauri::command]
pub fn playlists_clear(app: AppHandle, state: State<'_, LibraryState>, id: String) -> Result<(), String> {
    let pid = parse_id(&id)?;
    with_store(&app, &state, |store| store.clear(pid).map_err(|e| e.to_string()))
}

/// Import the selected playlist, returning its new id or None on cancellation.
#[tauri::command]
pub async fn playlists_import_m3u(
    window: tauri::Window,
    app: AppHandle,
    state: State<'_, LibraryState>,
) -> Result<Option<String>, String> {
    let Some(path) = crate::file_dialog::FileDialog::ImportPlaylist.select(window).await? else {
        return Ok(None);
    };
    let r = with_store(&app, &state, |store| {
        store.import_m3u(&path).map(|id| id.to_string()).map_err(|e| e.to_string())
    });
    let path = path.display().to_string();
    match &r {
        Ok(id) => applog::applog!(info, APP_LIB, 8, "m3u imported", P2("id", id), P2("path", &path)),
        Err(e) => applog::applog!(error, APP_LIB, 9, "m3u import failed", P2("path", &path), P2("error", e)),
    }
    r.map(Some)
}

/// Export to the chosen playlist file. A cancelled save returns false.
#[tauri::command]
pub async fn playlists_export_m3u(
    window: tauri::Window,
    app: AppHandle,
    state: State<'_, LibraryState>,
    id: String,
) -> Result<bool, String> {
    let pid = parse_id(&id)?;
    let Some(path) = crate::file_dialog::FileDialog::ExportPlaylist.select(window).await? else {
        return Ok(false);
    };
    with_store(&app, &state, |store| store.export_m3u(pid, &path).map_err(|e| e.to_string()))?;
    Ok(true)
}

/// Read tags for a batch of files. Files that cannot be read are skipped (they
/// never fail the whole batch), so the result may be shorter than `paths`.
#[tauri::command]
pub fn tags_read(paths: Vec<String>) -> Vec<TagsDto> {
    paths
        .into_iter()
        .filter_map(|path| {
            let meta = read_tags(Path::new(&path)).ok()?;
            let tags = meta.tags.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            Some(TagsDto { path, tags })
        })
        .collect()
}

/// Read embedded (or folder) cover art for a file, returned as a base64
/// `data:` URL, or `None` when there is no art or the file cannot be read.
#[tauri::command]
pub fn artwork_read(path: String) -> Option<String> {
    let art = artwork(Path::new(&path)).ok()??;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&art.data);
    Some(format!("data:{};base64,{b64}", art.mime))
}

#[cfg(test)]
mod dedup_tests {
    use super::*;

    #[test]
    fn opening_an_existing_track_returns_its_row_even_when_nothing_was_added() {
        let mut store = Playlists::open(Path::new(":memory:")).unwrap();
        let (id, _) = store.ensure_default().unwrap();
        let first = append_paths(&mut store, id, &["a".into(), "b".into()]).unwrap();
        assert_eq!((first.first_index, first.added), (Some(0), 2));
        let duplicate = append_paths(&mut store, id, &["b".into()]).unwrap();
        assert_eq!((duplicate.first_index, duplicate.added), (Some(1), 0));
        let mixed = append_paths(&mut store, id, &["b".into(), "c".into()]).unwrap();
        assert_eq!((mixed.first_index, mixed.added), (Some(1), 1));
        assert_eq!(append_paths(&mut store, id, &[]).unwrap().first_index, None);
    }

    #[test]
    fn skips_paths_already_in_the_playlist() {
        let existing = vec![TrackRef::file("a.flac"), TrackRef::file("b.flac")];
        let add = vec!["b.flac".to_string(), "c.flac".to_string()];
        let got = dedup_new_items(&existing, &add);
        assert_eq!(got, vec![TrackRef::file("c.flac")], "b.flac already present is skipped");
    }

    #[test]
    fn de_dups_within_the_incoming_batch() {
        let existing: Vec<TrackRef> = vec![];
        let add = vec!["x.flac".to_string(), "x.flac".to_string(), "y.flac".to_string()];
        let got = dedup_new_items(&existing, &add);
        assert_eq!(got, vec![TrackRef::file("x.flac"), TrackRef::file("y.flac")]);
    }

    #[test]
    fn keeps_order_and_passes_all_new() {
        let existing = vec![TrackRef::file("a.flac")];
        let add = vec!["b.flac".to_string(), "c.flac".to_string()];
        let got = dedup_new_items(&existing, &add);
        assert_eq!(got, vec![TrackRef::file("b.flac"), TrackRef::file("c.flac")]);
    }
}

#[cfg(test)]
mod expand_tests {
    use super::*;
    use std::fs;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lyra_lib_{tag}_{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn natural_cmp_orders_track_numbers_like_a_human() {
        use std::cmp::Ordering;
        assert_eq!(natural_cmp("track2.flac", "track10.flac"), Ordering::Less);
        assert_eq!(natural_cmp("track10.flac", "track2.flac"), Ordering::Greater);
        assert_eq!(natural_cmp("09 - a.flac", "10 - a.flac"), Ordering::Less);
        assert_eq!(natural_cmp("Album.flac", "album.flac"), Ordering::Equal);
        assert_eq!(natural_cmp("a.flac", "a.flac"), Ordering::Equal);
    }

    #[test]
    fn folder_expands_to_its_audio_files_natural_sorted_skipping_non_audio() {
        let d = tmp("expand");
        // Deliberately created out of natural order, with a non-audio file and a nested dir.
        fs::write(d.join("track10.flac"), b"x").unwrap();
        fs::write(d.join("track2.flac"), b"x").unwrap();
        fs::write(d.join("cover.jpg"), b"x").unwrap(); // non-audio: skipped
        fs::write(d.join("notes.txt"), b"x").unwrap(); // non-audio: skipped
        let sub = d.join("disc2");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("track1.mp3"), b"x").unwrap();

        let got = expand_paths(&[d.to_string_lossy().into_owned()]);
        // Only audio files, natural-sorted by full path (disc2 sorts after the root files).
        assert_eq!(got.len(), 3, "2 root audio files + 1 nested, no jpg/txt: {got:?}");
        assert!(got[0].ends_with("track2.flac"), "track2 before track10: {got:?}");
        assert!(got[1].ends_with("track10.flac"));
        assert!(got[2].ends_with("track1.mp3"));
        assert!(!got.iter().any(|p| p.ends_with(".jpg") || p.ends_with(".txt")));
        fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn directory_never_becomes_a_playable_item() {
        // The reported B5 case: the folder path itself must NOT be added as an item.
        let d = tmp("dironly");
        fs::write(d.join("a.flac"), b"x").unwrap();
        let folder = d.to_string_lossy().into_owned();
        let got = expand_paths(std::slice::from_ref(&folder));
        assert!(!got.contains(&folder), "the directory path is never an item: {got:?}");
        assert!(got.iter().all(|p| Path::new(p).is_file()));
        fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn plain_files_and_mixed_selection_keep_file_order_then_folder_contents() {
        let d = tmp("mixed");
        fs::write(d.join("1.flac"), b"x").unwrap();
        fs::write(d.join("2.flac"), b"x").unwrap();
        let single = d.join("single.wav");
        fs::write(&single, b"x").unwrap();
        // Selection: a file first, then a folder.
        let got = expand_paths(&[
            single.to_string_lossy().into_owned(),
            d.to_string_lossy().into_owned(),
        ]);
        assert!(got[0].ends_with("single.wav"), "explicit file kept first: {got:?}");
        // Folder contents (including single.wav again) follow; dedup happens later in playlists_add.
        assert!(got.iter().any(|p| p.ends_with("1.flac")));
        assert!(got.iter().any(|p| p.ends_with("2.flac")));
        fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn expansion_keeps_only_local_file_paths() {
        let paths = ["one.wav".into(), "C:relative.wav".into(), "two.wav".into()];
        assert_eq!(expand_paths(&paths), ["one.wav", "two.wav"]);
    }

    #[test]
    fn empty_folder_and_unreadable_path_contribute_nothing() {
        let d = tmp("empty");
        let empty = d.join("emptydir");
        fs::create_dir_all(&empty).unwrap();
        let got = expand_paths(&[empty.to_string_lossy().into_owned()]);
        assert!(got.is_empty(), "empty folder adds nothing: {got:?}");
        assert_eq!(expand_paths(&["missing.wav".into()]), ["missing.wav"]);
        let got2 = expand_paths(&["https://stream.example/radio".to_string()]);
        assert!(got2.is_empty());
        fs::remove_dir_all(&d).ok();
    }
}
