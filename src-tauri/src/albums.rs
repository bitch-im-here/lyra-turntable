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
use tauri::{AppHandle, State};

use crate::{audio_files::collect_audio_files, paths::config_dir};

/// Audio-like extensions the album scan considers.
pub(super) const AUDIO_EXTENSIONS: &[&str] = &[
    "flac", "wav", "wave", "aif", "aiff", "mp3", "m4a", "mp4", "aac", "ogg", "oga", "opus", "ape",
    "wv", "mpc", "dsf", "dff",
];

/// Tauri-managed album index, rebuilt by [`albums_build`].
#[derive(Default)]
pub struct AlbumsState(Mutex<Option<AlbumIndex>>);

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
pub fn albums_build(
    app: AppHandle,
    state: State<'_, AlbumsState>,
    roots: Vec<String>,
) -> Result<usize, String> {
    albums_build_in(&config_dir(&app)?, &state, roots)
}

fn albums_build_in(dir: &Path, state: &AlbumsState, roots: Vec<String>) -> Result<usize, String> {
    let mut tags = TagCache::open(&dir.join("tags.sqlite")).map_err(|e| e.to_string())?;
    // The analysis cache is optional: a missing DB just means no verdicts yet.
    let analysis = AnalysisCache::open(&dir.join("analysis.sqlite")).ok();

    let mut files: Vec<PathBuf> = Vec::new();
    for root in &roots {
        let p = Path::new(root);
        if lyra_library::is_local_entry(p) {
            collect_audio_files(p, AUDIO_EXTENSIONS, &mut files, &|| false);
        }
    }

    let mut tracks: Vec<LibraryTrack> = Vec::with_capacity(files.len());
    for f in &files {
        let Ok(meta) = tags.get_or_read(f) else {
            continue;
        };
        let added = mtime_secs(f);
        let verdict = analysis
            .as_ref()
            .and_then(|c| c.get(f, false).ok().flatten())
            .map(|a| a.verdict);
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
    albums_query_state(&state, query)
}

fn albums_query_state(state: &AlbumsState, query: AlbumQuery) -> AlbumPage {
    let guard = state.0.lock().unwrap();
    match guard.as_ref() {
        Some(idx) => idx.query(&query),
        None => AlbumPage {
            albums: Vec::new(),
            total: 0,
            page: query.page,
            page_size: query.page_size,
        },
    }
}

/// Facet counts for the filter rail (albums per tier / codec), over the whole index.
#[tauri::command]
pub fn albums_facets(state: State<'_, AlbumsState>) -> FacetCounts {
    albums_facets_state(&state)
}

fn albums_facets_state(state: &AlbumsState) -> FacetCounts {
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
    albums_detail_state(&state, &id)
}

fn albums_detail_state(state: &AlbumsState, id: &str) -> Option<AlbumDetail> {
    state
        .0
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|idx| idx.detail(id))
}

/// Return an album's cover art as a base64 `data:` URL, or `null` if none. Extracts
/// into the app cache dir only (never the music folder).
#[tauri::command]
pub fn album_cover(
    app: AppHandle,
    state: State<'_, AlbumsState>,
    id: String,
) -> Result<Option<String>, String> {
    album_cover_in(&config_dir(&app)?, &state, &id)
}

fn album_cover_in(
    config_dir: &Path,
    state: &AlbumsState,
    id: &str,
) -> Result<Option<String>, String> {
    // Find the representative track for this album.
    let rep = {
        let guard = state.0.lock().unwrap();
        let Some(idx) = guard.as_ref() else {
            return Ok(None);
        };
        let Some(detail) = idx.detail(id) else {
            return Ok(None);
        };
        detail.summary.rep_path
    };
    if rep.is_empty() {
        return Ok(None);
    }
    let cache_dir = config_dir.join("covers");
    let cached = cache_album_cover(Path::new(&rep), &cache_dir, id).map_err(|e| e.to_string())?;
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

/// File modification time in whole Unix seconds (0 if unreadable) — the "added" key.
fn mtime_secs(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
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
        b.resize(44 + data_len as usize, 0);
        b
    }

    #[test]
    fn albums_build_skips_non_local_roots() {
        let dir =
            std::env::temp_dir().join(format!("lyra-tauri-albums-nonlocal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = dir.join("cfg");
        let music = dir.join("music");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::create_dir_all(&music).unwrap();
        std::fs::write(music.join("track.wav"), make_wav(4410)).unwrap();

        let state = AlbumsState::default();
        let verbatim = format!(r"\\?\{}", music.display());
        let count =
            albums_build_in(&cfg, &state, vec![verbatim, r"\\server\share\music".into()]).unwrap();
        assert_eq!(count, 0, "non-local roots must be skipped");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn albums_build_query_facets_detail_and_cover_roundtrip() {
        let dir = std::env::temp_dir().join(format!("lyra-tauri-albums-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = dir.join("cfg");
        let music = dir.join("music");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::create_dir_all(&music).unwrap();

        let state = AlbumsState::default();
        assert_eq!(albums_query_state(&state, AlbumQuery::default()).total, 0);
        assert_eq!(albums_facets_state(&state).total_albums, 0);
        assert!(albums_detail_state(&state, "missing").is_none());
        assert_eq!(album_cover_in(&cfg, &state, "missing").unwrap(), None);

        std::fs::write(music.join("track.wav"), make_wav(4410)).unwrap();
        let png = vec![0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4];
        std::fs::write(music.join("cover.png"), &png).unwrap();

        let count =
            albums_build_in(&cfg, &state, vec![music.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(count, 1);
        let page = albums_query_state(&state, AlbumQuery::default());
        assert_eq!(page.total, 1);
        let facets = albums_facets_state(&state);
        assert_eq!(facets.total_albums, 1);
        assert_eq!(facets.total_tracks, 1);
        let id = &page.albums[0].id;
        assert!(albums_detail_state(&state, id).is_some());
        let cover = album_cover_in(&cfg, &state, id).unwrap().unwrap();
        assert!(cover.starts_with("data:image/png;base64,"));
        assert_eq!(album_cover_in(&cfg, &state, "missing").unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unreadable_files_are_skipped_verdicts_come_from_the_cache_and_covers_keep_their_type() {
        let dir =
            std::env::temp_dir().join(format!("lyra-tauri-albums-more-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = dir.join("cfg");
        let gif_album = dir.join("gif");
        let jpg_album = dir.join("jpg");
        for d in [&cfg, &gif_album, &jpg_album] {
            std::fs::create_dir_all(d).unwrap();
        }
        let good = gif_album.join("good.wav");
        std::fs::write(&good, make_wav(4410)).unwrap();
        std::fs::write(gif_album.join("broken.wav"), b"RIFF not really audio").unwrap();
        std::fs::write(gif_album.join("cover.gif"), b"GIF89a\x01\x00\x01\x00").unwrap();
        std::fs::write(jpg_album.join("only.wav"), make_wav(4410)).unwrap();
        // Unknown image bytes: the type comes from the file name.
        std::fs::write(jpg_album.join("cover.jpg"), b"not an image header").unwrap();

        // A verdict already cached by an earlier quality scan.
        let verdict = {
            let mut cache = AnalysisCache::open(&cfg.join("analysis.sqlite")).unwrap();
            cache
                .get_or_analyze(&good, lyra_analysis::AnalyzeOptions::fast(), None)
                .unwrap()
                .verdict
        };

        let state = AlbumsState::default();
        let roots = |p: &Path| vec![p.to_string_lossy().into_owned()];
        assert_eq!(albums_build_in(&cfg, &state, roots(&gif_album)).unwrap(), 1);
        let id = albums_query_state(&state, AlbumQuery::default()).albums[0]
            .id
            .clone();
        let detail = albums_detail_state(&state, &id).unwrap();
        assert_eq!(detail.tracks.len(), 1, "the broken file is skipped");
        assert_eq!(detail.tracks[0].quality_verdict.as_deref(), Some(&*verdict));
        let cover = album_cover_in(&cfg, &state, &id).unwrap().unwrap();
        assert!(cover.starts_with("data:image/gif;base64,"), "{cover}");

        assert_eq!(albums_build_in(&cfg, &state, roots(&jpg_album)).unwrap(), 1);
        let id = albums_query_state(&state, AlbumQuery::default()).albums[0]
            .id
            .clone();
        let cover = album_cover_in(&dir.join("cfg2"), &state, &id)
            .unwrap()
            .unwrap();
        assert!(cover.starts_with("data:image/jpeg;base64,"), "{cover}");

        // The cover cache folder cannot be created where a file already is.
        std::fs::create_dir_all(dir.join("blocked2")).unwrap();
        std::fs::write(dir.join("blocked2").join("covers"), b"x").unwrap();
        let err = album_cover_in(&dir.join("blocked2"), &state, &id).unwrap_err();
        assert!(err.contains("creating cover cache"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
