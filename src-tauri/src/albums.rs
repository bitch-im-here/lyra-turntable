//! Album-library commands for the webview (ADR-023).
//!
//! [`albums_build`] scans the given roots into a tag cache (joining the quality
//! verdict from the analysis cache when present) and builds an in-memory
//! [`AlbumIndex`], kept in Tauri state. [`albums_query`], [`albums_facets`] and
//! [`albums_detail`] then answer the grid, the filter rail and the detail drawer
//! without re-scanning. [`album_cover`] returns an album's cover art as a base64
//! `data:` URL, extracted into the app cache directory only (never the music folder).
//!
//! Everything here is **read-only on the audio files**: tag reads, artwork reads and
//! a mtime stat; only the caches (tags / analysis) and the cover-art cache under the
//! app config dir are written.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use base64::Engine as _;
use lyra_analysis::AnalysisCache;
use lyra_library::{
    cache_album_cover, AlbumDetail, AlbumIndex, AlbumPage, AlbumQuery, FacetCounts, LibraryTrack,
    TagCache,
};
use tauri::{AppHandle, Manager, State};

/// Audio-like extensions the album scan considers.
const AUDIO_EXTENSIONS: &[&str] = &[
    "flac", "wav", "wave", "aif", "aiff", "mp3", "m4a", "mp4", "aac", "ogg", "oga", "opus", "ape",
    "wv", "mpc", "dsf", "dff",
];

/// Tauri-managed album index, rebuilt by [`albums_build`].
#[derive(Default)]
pub struct AlbumsState(Mutex<Option<AlbumIndex>>);

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Build (or rebuild) the album index from `roots`. Returns the number of albums.
///
/// Reads tags through a `(path, mtime, size)` cache (so a rebuild of an unchanged
/// library is fast) and joins the quality verdict from the analysis cache when it
/// has already analyzed a file. Read-only on the audio files.
///
/// # Errors
/// Returns an error only if the caches cannot be opened; unreadable individual files
/// are skipped.
#[tauri::command]
pub fn albums_build(app: AppHandle, state: State<'_, AlbumsState>, roots: Vec<String>) -> Result<usize, String> {
    let dir = config_dir(&app)?;
    let mut tags = TagCache::open(&dir.join("tags.sqlite")).map_err(|e| e.to_string())?;
    // The analysis cache is optional: a missing DB just means no verdicts yet.
    let analysis = AnalysisCache::open(&dir.join("analysis.sqlite")).ok();

    let mut files: Vec<PathBuf> = Vec::new();
    for root in &roots {
        collect_audio_files(Path::new(root), &mut files);
    }

    let mut tracks: Vec<LibraryTrack> = Vec::with_capacity(files.len());
    for f in &files {
        let Ok(meta) = tags.get_or_read(f) else { continue };
        let added = mtime_secs(f);
        let verdict = analysis.as_ref().and_then(|c| c.get(f, false).ok().flatten()).map(|a| a.verdict);
        tracks.push(LibraryTrack::from_meta(&meta, added, verdict));
    }

    let index = AlbumIndex::build(tracks);
    let count = index.len();
    *state.0.lock().unwrap() = Some(index);
    Ok(count)
}

/// Query the album index (filter rail + search + sort + page). Build it first with
/// [`albums_build`]; an unbuilt index returns an empty page.
#[tauri::command]
pub fn albums_query(state: State<'_, AlbumsState>, query: AlbumQuery) -> AlbumPage {
    let guard = state.0.lock().unwrap();
    match guard.as_ref() {
        Some(idx) => idx.query(&query),
        None => AlbumPage { albums: Vec::new(), total: 0, page: query.page, page_size: query.page_size },
    }
}

/// Facet counts for the filter rail (albums per tier / codec), over the whole index.
#[tauri::command]
pub fn albums_facets(state: State<'_, AlbumsState>) -> FacetCounts {
    let guard = state.0.lock().unwrap();
    match guard.as_ref() {
        Some(idx) => idx.facets(),
        None => FacetCounts {
            tiers: Default::default(),
            formats: Default::default(),
            total_albums: 0,
            total_tracks: 0,
        },
    }
}

/// The track list for one album id, or `null` if not found.
#[tauri::command]
pub fn albums_detail(state: State<'_, AlbumsState>, id: String) -> Option<AlbumDetail> {
    state.0.lock().unwrap().as_ref().and_then(|idx| idx.detail(&id))
}

/// Return an album's cover art as a base64 `data:` URL, or `null` if none. Extracts
/// into the app cache dir only (never the music folder).
#[tauri::command]
pub fn album_cover(app: AppHandle, state: State<'_, AlbumsState>, id: String) -> Result<Option<String>, String> {
    // Find the representative track for this album.
    let rep = {
        let guard = state.0.lock().unwrap();
        let Some(idx) = guard.as_ref() else { return Ok(None) };
        let Some(detail) = idx.detail(&id) else { return Ok(None) };
        detail.summary.rep_path
    };
    if rep.is_empty() {
        return Ok(None);
    }
    let cache_dir = config_dir(&app)?.join("covers");
    let cached = cache_album_cover(Path::new(&rep), &cache_dir, &id).map_err(|e| e.to_string())?;
    let Some(path) = cached else { return Ok(None) };
    let data = std::fs::read(&path).map_err(|e| e.to_string())?;
    let mime = match path.extension().and_then(|e| e.to_str()) {
        Some("png") => "image/png",
        Some("gif") => "image/gif",
        _ => "image/jpeg",
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&data);
    Ok(Some(format!("data:{mime};base64,{b64}")))
}

/// Recursively collect audio-like files under `root` (best-effort).
fn collect_audio_files(root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(root) else {
        if root.is_file() && is_audio_like(root) {
            out.push(root.to_path_buf());
        }
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        match entry.file_type() {
            Ok(ft) if ft.is_dir() => collect_audio_files(&path, out),
            Ok(_) if is_audio_like(&path) => out.push(path),
            _ => {}
        }
    }
}

fn is_audio_like(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// File modification time in whole Unix seconds (0 if unreadable) — the "added" key.
fn mtime_secs(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
