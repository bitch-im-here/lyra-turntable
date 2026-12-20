//! Album-library data model (S06 / ADR-023): grouping, format/quality facets,
//! filters, search, sort, pagination, and cover-art caching.
//!
//! This is the read model behind design-004's full-window album library. It takes a
//! flat list of [`LibraryTrack`] rows (built from the tag cache, optionally joined
//! with the `lyra-analysis` quality verdict) and groups them into albums with:
//!
//! * a stable id (so a detail request survives re-sorting and paging),
//! * a dominant **format tier** (DSD ▸ Hi-Res ▸ CD ▸ Lossy) plus per-track tiers so
//!   an odd bonus track can be flagged,
//! * counts, durations, max rate/bit-depth, and the distinct codecs present,
//! * NFC-normalised grouping so a Vietnamese album tagged with combining diacritics
//!   (NFD) groups with its pre-composed (NFC) twin, and missing tags fall back to
//!   "Unknown".
//!
//! [`AlbumIndex::query`] applies the filter rail (tier / codec / resolution / quality
//! verdict), the search box (title / artist / composer) and the sort, then pages the
//! result — fast enough for a 10 k-track library because grouping is one pass and a
//! query is a filter + sort over the album list (far smaller than the track list).
//!
//! Cover art is cached by [`cache_album_cover`], which only ever writes into the
//! app's cache directory — never into the music folder (CLAUDE.md).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

use lyra_core::{LyraError, Result};

use crate::artwork::artwork;
use crate::tags::TrackMeta;

/// A format/quality tier for an album or track.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FormatTier {
    /// Lossy (MP3/AAC/Vorbis/Opus/…). Lowest tier.
    Lossy,
    /// Unknown / undetermined.
    Unknown,
    /// CD-quality lossless (≤16-bit, ≤48 kHz).
    Cd,
    /// Hi-Res lossless (>16-bit or >48 kHz).
    HiRes,
    /// DSD. Highest tier.
    Dsd,
}

impl FormatTier {
    /// Stable lower-camel name for the webview.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            FormatTier::Lossy => "lossy",
            FormatTier::Unknown => "unknown",
            FormatTier::Cd => "cd",
            FormatTier::HiRes => "hiRes",
            FormatTier::Dsd => "dsd",
        }
    }

    /// Parse the lower-camel name; unknown strings map to [`FormatTier::Unknown`].
    #[must_use]
    pub fn from_label(s: &str) -> Self {
        match s {
            "lossy" => FormatTier::Lossy,
            "cd" => FormatTier::Cd,
            "hiRes" | "hires" => FormatTier::HiRes,
            "dsd" => FormatTier::Dsd,
            _ => FormatTier::Unknown,
        }
    }
}

/// One input track row for the album index.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTrack {
    /// Absolute source path.
    pub path: String,
    /// Track title.
    pub title: Option<String>,
    /// Track artist.
    pub artist: Option<String>,
    /// Album title.
    pub album: Option<String>,
    /// Album artist.
    pub album_artist: Option<String>,
    /// Composer (indexed for search).
    pub composer: Option<String>,
    /// Track number (parsed from `3` / `03` / `3/12`).
    pub track_number: Option<u32>,
    /// Disc number.
    pub disc_number: Option<u32>,
    /// Release year.
    pub year: Option<i32>,
    /// Genre.
    pub genre: Option<String>,
    /// Duration in seconds.
    pub duration_secs: Option<f64>,
    /// Source sample rate (Hz).
    pub sample_rate: Option<u32>,
    /// Channel count.
    pub channels: Option<u16>,
    /// Valid bits per sample.
    pub bits: Option<u8>,
    /// Canonical codec name (`FLAC`, `MP3`, …).
    pub codec: Option<String>,
    /// Lower-case container extension (`flac`).
    pub ext: String,
    /// When the track was added / last modified (Unix seconds) — the "recently
    /// added" sort key.
    pub added: i64,
    /// The `lyra-analysis` quality verdict label, if known (`genuine`, `upsampled`,
    /// `lossyTranscode`, …).
    pub quality_verdict: Option<String>,
}

impl LibraryTrack {
    /// Build an input row from tag-cache metadata plus the file's `added` time and an
    /// optional quality verdict (joined from the analysis cache by the caller).
    #[must_use]
    pub fn from_meta(meta: &TrackMeta, added: i64, quality_verdict: Option<String>) -> Self {
        let ext = Path::new(&meta.path)
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .unwrap_or_default();
        Self {
            path: meta.path.to_string_lossy().into_owned(),
            title: meta.title.clone(),
            artist: meta.artist.clone(),
            album: meta.album.clone(),
            album_artist: meta.album_artist.clone(),
            composer: meta.tags.get("COMPOSER").map(ToOwned::to_owned),
            track_number: meta.track_number.as_deref().and_then(parse_leading_u32),
            disc_number: meta.disc_number.as_deref().and_then(parse_leading_u32),
            year: meta.date.as_deref().and_then(parse_year),
            genre: meta.genre.clone(),
            duration_secs: meta.duration.map(|d| d.as_secs_f64()),
            sample_rate: meta.sample_rate,
            channels: meta.channels,
            bits: meta.bits,
            codec: meta.codec.clone(),
            ext,
            added,
            quality_verdict,
        }
    }

    /// The track's format tier.
    #[must_use]
    pub fn tier(&self) -> FormatTier {
        classify(self)
    }
}

/// Summary of one album for the grid / list.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumSummary {
    /// Stable album id (survives re-sort / paging).
    pub id: String,
    /// Album title (display, first-seen casing).
    pub title: String,
    /// Album artist (display).
    pub album_artist: String,
    /// Release year, if known.
    pub year: Option<i32>,
    /// Number of tracks.
    pub track_count: usize,
    /// Total duration in seconds.
    pub total_duration_secs: f64,
    /// Dominant (highest) format tier for the cover chip.
    pub tier: FormatTier,
    /// Distinct codecs present (sorted).
    pub formats: Vec<String>,
    /// Highest sample rate across the album (Hz).
    pub max_sample_rate: u32,
    /// Highest valid bit depth across the album.
    pub max_bits: u8,
    /// Any DSD track present.
    pub has_dsd: bool,
    /// Any Hi-Res track present.
    pub has_hires: bool,
    /// Any lossy track present.
    pub has_lossy: bool,
    /// Tracks span more than one tier (e.g. a lossy bonus track) — the drawer marks
    /// the odd ones.
    pub mixed_tiers: bool,
    /// Latest `added` time across the album (the "recently added" key).
    pub added: i64,
    /// A representative track path (for the cover-art lookup).
    pub rep_path: String,
    /// The worst (lowest-quality) verdict present, if any track was analyzed.
    pub worst_verdict: Option<String>,
}

/// One track row inside an album detail drawer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumTrackRow {
    /// Source path.
    pub path: String,
    /// Title.
    pub title: Option<String>,
    /// Track number.
    pub track_number: Option<u32>,
    /// Disc number.
    pub disc_number: Option<u32>,
    /// Duration in seconds.
    pub duration_secs: Option<f64>,
    /// Codec.
    pub codec: Option<String>,
    /// Sample rate (Hz).
    pub sample_rate: Option<u32>,
    /// Valid bits.
    pub bits: Option<u8>,
    /// Track tier.
    pub tier: FormatTier,
    /// Quality verdict, if analyzed.
    pub quality_verdict: Option<String>,
    /// `true` when this track's tier differs from the album's dominant tier (the
    /// "odd format" bonus track).
    pub odd_format: bool,
}

/// An album with its tracks (the detail drawer).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumDetail {
    /// The album summary.
    pub summary: AlbumSummary,
    /// The tracks, disc/track ordered.
    pub tracks: Vec<AlbumTrackRow>,
}

/// How to sort the album list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum AlbumSort {
    /// Newest `added` first (design default).
    #[default]
    RecentlyAdded,
    /// Album artist A→Z, then title.
    ArtistAsc,
    /// Title A→Z.
    TitleAsc,
    /// Year, newest first.
    YearDesc,
    /// Most tracks first.
    TrackCount,
}

/// A library query: the filter rail + search + sort + page.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct AlbumQuery {
    /// Free-text search over title / artist / composer (case- and NFC-insensitive).
    pub search: String,
    /// Keep only albums whose dominant tier is one of these (empty = all).
    pub tiers: Vec<FormatTier>,
    /// Keep only albums that contain one of these codecs (empty = all).
    pub formats: Vec<String>,
    /// Keep only albums whose max sample rate is at least this (Hz).
    pub min_sample_rate: Option<u32>,
    /// Keep only albums that contain a track with this quality verdict.
    pub verdict: Option<String>,
    /// Sort order.
    pub sort: AlbumSort,
    /// Zero-based page index.
    pub page: usize,
    /// Page size (0 falls back to a default of 60).
    pub page_size: usize,
}

/// One page of album summaries plus the total matched (for the pager).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumPage {
    /// The albums on this page.
    pub albums: Vec<AlbumSummary>,
    /// Total albums matching the filters (before paging).
    pub total: usize,
    /// The page index returned.
    pub page: usize,
    /// The page size used.
    pub page_size: usize,
}

/// Facet counts for the filter rail (how many albums fall in each tier / codec),
/// computed over the **whole** library (not a filtered view).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FacetCounts {
    /// Albums per dominant tier (`dsd`, `hiRes`, `cd`, `lossy`, `unknown`).
    pub tiers: BTreeMap<String, usize>,
    /// Albums containing each codec.
    pub formats: BTreeMap<String, usize>,
    /// Total albums.
    pub total_albums: usize,
    /// Total tracks.
    pub total_tracks: usize,
}

/// One grouped album (internal): summary, ordered tracks and a lower-case NFC search
/// blob.
struct Album {
    summary: AlbumSummary,
    tracks: Vec<AlbumTrackRow>,
    search_blob: String,
    codecs: Vec<String>,
    verdicts: Vec<String>,
}

/// The built album index.
pub struct AlbumIndex {
    albums: Vec<Album>,
    total_tracks: usize,
}

impl AlbumIndex {
    /// Group a flat list of tracks into albums (one pass).
    #[must_use]
    pub fn build(tracks: Vec<LibraryTrack>) -> Self {
        let total_tracks = tracks.len();
        // Group by (nfc-lower album artist, nfc-lower album).
        let mut groups: BTreeMap<String, Vec<LibraryTrack>> = BTreeMap::new();
        for t in tracks {
            groups.entry(group_key(&t)).or_default().push(t);
        }
        let albums = groups.into_values().map(build_album).collect();
        Self {
            albums,
            total_tracks,
        }
    }

    /// Number of albums.
    #[must_use]
    pub fn len(&self) -> usize {
        self.albums.len()
    }

    /// `true` when the index holds no albums.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.albums.is_empty()
    }

    /// Facet counts over the whole library (for the filter rail).
    #[must_use]
    pub fn facets(&self) -> FacetCounts {
        let mut tiers: BTreeMap<String, usize> = BTreeMap::new();
        let mut formats: BTreeMap<String, usize> = BTreeMap::new();
        for a in &self.albums {
            *tiers
                .entry(a.summary.tier.as_str().to_string())
                .or_default() += 1;
            for c in &a.codecs {
                *formats.entry(c.clone()).or_default() += 1;
            }
        }
        FacetCounts {
            tiers,
            formats,
            total_albums: self.albums.len(),
            total_tracks: self.total_tracks,
        }
    }

    /// Run a query: filter, search, sort, page.
    #[must_use]
    pub fn query(&self, q: &AlbumQuery) -> AlbumPage {
        let needle = normalize(&q.search);
        let mut matched: Vec<&Album> = self
            .albums
            .iter()
            .filter(|a| self.matches(a, q, &needle))
            .collect();

        sort_albums(&mut matched, q.sort);

        let total = matched.len();
        let page_size = if q.page_size == 0 { 60 } else { q.page_size };
        let start = q.page.saturating_mul(page_size);
        let albums = matched
            .into_iter()
            .skip(start)
            .take(page_size)
            .map(|a| a.summary.clone())
            .collect();
        AlbumPage {
            albums,
            total,
            page: q.page,
            page_size,
        }
    }

    /// The detail (tracks) for an album id.
    #[must_use]
    pub fn detail(&self, id: &str) -> Option<AlbumDetail> {
        self.albums
            .iter()
            .find(|a| a.summary.id == id)
            .map(|a| AlbumDetail {
                summary: a.summary.clone(),
                tracks: a.tracks.clone(),
            })
    }

    /// Whether `a` passes every active filter and the search.
    fn matches(&self, a: &Album, q: &AlbumQuery, needle: &str) -> bool {
        if !q.tiers.is_empty() && !q.tiers.contains(&a.summary.tier) {
            return false;
        }
        if !q.formats.is_empty()
            && !q
                .formats
                .iter()
                .any(|f| a.codecs.iter().any(|c| c.eq_ignore_ascii_case(f)))
        {
            return false;
        }
        if let Some(min) = q.min_sample_rate {
            if a.summary.max_sample_rate < min {
                return false;
            }
        }
        if let Some(v) = &q.verdict {
            if !a.verdicts.iter().any(|x| x == v) {
                return false;
            }
        }
        needle.is_empty() || a.search_blob.contains(needle)
    }
}

/// Group key: NFC-lower album artist (falling back to artist, then "unknown
/// artist") + "\u{1}" + NFC-lower album (falling back to "unknown album").
fn group_key(t: &LibraryTrack) -> String {
    let artist = t
        .album_artist
        .as_deref()
        .or(t.artist.as_deref())
        .map(normalize)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown artist".into());
    let album = t
        .album
        .as_deref()
        .map(normalize)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown album".into());
    format!("{artist}\u{1}{album}")
}

/// Build one album from its grouped tracks.
fn build_album(mut tracks: Vec<LibraryTrack>) -> Album {
    tracks.sort_by(track_order);

    let display_artist = tracks
        .iter()
        .find_map(|t| t.album_artist.clone().or_else(|| t.artist.clone()))
        .unwrap_or_else(|| "Unknown Artist".into());
    let display_album = tracks
        .iter()
        .find_map(|t| t.album.clone())
        .unwrap_or_else(|| "Unknown Album".into());
    let year = tracks.iter().find_map(|t| t.year);

    let id = album_id(&normalize(&display_artist), &normalize(&display_album));

    let tiers: Vec<FormatTier> = tracks.iter().map(LibraryTrack::tier).collect();
    let album_tier = tiers.iter().copied().max().unwrap_or(FormatTier::Unknown);
    let mixed_tiers = tiers.iter().any(|&t| t != album_tier);
    let has_dsd = tiers.contains(&FormatTier::Dsd);
    let has_hires = tiers.contains(&FormatTier::HiRes);
    let has_lossy = tiers.contains(&FormatTier::Lossy);

    let max_sample_rate = tracks
        .iter()
        .filter_map(|t| t.sample_rate)
        .max()
        .unwrap_or(0);
    let max_bits = tracks.iter().filter_map(|t| t.bits).max().unwrap_or(0);
    let total_duration_secs = tracks.iter().filter_map(|t| t.duration_secs).sum();
    let added = tracks.iter().map(|t| t.added).max().unwrap_or(0);

    let mut codecs: Vec<String> = tracks.iter().filter_map(|t| t.codec.clone()).collect();
    codecs.sort();
    codecs.dedup();

    let mut verdicts: Vec<String> = tracks
        .iter()
        .filter_map(|t| t.quality_verdict.clone())
        .collect();
    verdicts.sort();
    verdicts.dedup();
    let worst_verdict = worst_verdict(&verdicts);

    // Search blob: title + album + every artist + composer, NFC-lower.
    let mut blob = String::new();
    blob.push_str(&normalize(&display_album));
    blob.push(' ');
    blob.push_str(&normalize(&display_artist));
    for t in &tracks {
        if let Some(a) = &t.artist {
            blob.push(' ');
            blob.push_str(&normalize(a));
        }
        if let Some(c) = &t.composer {
            blob.push(' ');
            blob.push_str(&normalize(c));
        }
        if let Some(ti) = &t.title {
            blob.push(' ');
            blob.push_str(&normalize(ti));
        }
    }

    let rep_path = tracks.first().map(|t| t.path.clone()).unwrap_or_default();

    let rows: Vec<AlbumTrackRow> = tracks
        .iter()
        .zip(&tiers)
        .map(|(t, &tier)| AlbumTrackRow {
            path: t.path.clone(),
            title: t.title.clone(),
            track_number: t.track_number,
            disc_number: t.disc_number,
            duration_secs: t.duration_secs,
            codec: t.codec.clone(),
            sample_rate: t.sample_rate,
            bits: t.bits,
            tier,
            quality_verdict: t.quality_verdict.clone(),
            odd_format: tier != album_tier,
        })
        .collect();

    let summary = AlbumSummary {
        id,
        title: display_album,
        album_artist: display_artist,
        year,
        track_count: tracks.len(),
        total_duration_secs,
        tier: album_tier,
        formats: codecs.clone(),
        max_sample_rate,
        max_bits,
        has_dsd,
        has_hires,
        has_lossy,
        mixed_tiers,
        added,
        rep_path,
        worst_verdict,
    };
    Album {
        summary,
        tracks: rows,
        search_blob: blob,
        codecs,
        verdicts,
    }
}

/// Order tracks within an album: disc, then track number, then title.
fn track_order(a: &LibraryTrack, b: &LibraryTrack) -> std::cmp::Ordering {
    a.disc_number
        .unwrap_or(1)
        .cmp(&b.disc_number.unwrap_or(1))
        .then(
            a.track_number
                .unwrap_or(0)
                .cmp(&b.track_number.unwrap_or(0)),
        )
        .then(a.title.cmp(&b.title))
}

/// Sort the matched albums by the chosen order.
fn sort_albums(albums: &mut [&Album], sort: AlbumSort) {
    match sort {
        AlbumSort::RecentlyAdded => albums.sort_by(|a, b| {
            b.summary
                .added
                .cmp(&a.summary.added)
                .then(title_key(a).cmp(&title_key(b)))
        }),
        AlbumSort::ArtistAsc => albums.sort_by(|a, b| {
            normalize(&a.summary.album_artist)
                .cmp(&normalize(&b.summary.album_artist))
                .then(title_key(a).cmp(&title_key(b)))
        }),
        AlbumSort::TitleAsc => albums.sort_by_key(|a| title_key(a)),
        AlbumSort::YearDesc => albums.sort_by(|a, b| {
            b.summary
                .year
                .cmp(&a.summary.year)
                .then(title_key(a).cmp(&title_key(b)))
        }),
        AlbumSort::TrackCount => albums.sort_by(|a, b| {
            b.summary
                .track_count
                .cmp(&a.summary.track_count)
                .then(title_key(a).cmp(&title_key(b)))
        }),
    }
}

fn title_key(a: &Album) -> String {
    normalize(&a.summary.title)
}

/// The "worst" verdict present, by a fixed severity order (worst first).
fn worst_verdict(verdicts: &[String]) -> Option<String> {
    const ORDER: &[&str] = &[
        "lossyTranscode",
        "upsampled",
        "bitPadded",
        "unknown",
        "genuine",
    ];
    ORDER
        .iter()
        .find(|w| verdicts.iter().any(|v| v == *w))
        .map(|w| (*w).to_string())
        .or_else(|| verdicts.first().cloned())
}

/// Classify one track's format tier from its codec, extension, rate and bit depth.
fn classify(t: &LibraryTrack) -> FormatTier {
    if is_dsd(t) {
        return FormatTier::Dsd;
    }
    if is_lossless(t) {
        let hires = t.sample_rate.is_some_and(|r| r > 48_000) || t.bits.is_some_and(|b| b > 16);
        return if hires {
            FormatTier::HiRes
        } else {
            FormatTier::Cd
        };
    }
    if is_lossy(t) {
        return FormatTier::Lossy;
    }
    FormatTier::Unknown
}

fn is_dsd(t: &LibraryTrack) -> bool {
    matches!(t.ext.as_str(), "dsf" | "dff")
        || t.codec
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case("DSD"))
}

const LOSSLESS_CODECS: &[&str] = &["FLAC", "ALAC", "WavPack", "Monkey's Audio", "AIFF", "PCM"];
const LOSSLESS_EXTS: &[&str] = &["flac", "wav", "wave", "aif", "aiff", "ape", "wv"];
const LOSSY_CODECS: &[&str] = &["MP3", "AAC", "Vorbis", "Opus", "Musepack", "MP4"];
const LOSSY_EXTS: &[&str] = &["mp3", "m4a", "mp4", "aac", "ogg", "oga", "opus", "mpc"];

fn is_lossless(t: &LibraryTrack) -> bool {
    t.codec
        .as_deref()
        .is_some_and(|c| LOSSLESS_CODECS.iter().any(|x| x.eq_ignore_ascii_case(c)))
        || LOSSLESS_EXTS.contains(&t.ext.as_str())
}

fn is_lossy(t: &LibraryTrack) -> bool {
    t.codec
        .as_deref()
        .is_some_and(|c| LOSSY_CODECS.iter().any(|x| x.eq_ignore_ascii_case(c)))
        || LOSSY_EXTS.contains(&t.ext.as_str())
}

/// NFC-normalise and lower-case a string for grouping / search (handles NFD
/// Vietnamese diacritics so NFC/NFD twins compare equal).
fn normalize(s: &str) -> String {
    s.nfc().collect::<String>().trim().to_lowercase()
}

/// A stable 64-bit FNV-1a hex id for an album from its normalised artist+album.
fn album_id(norm_artist: &str, norm_album: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in norm_artist
        .bytes()
        .chain(std::iter::once(1))
        .chain(norm_album.bytes())
    {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01B3);
    }
    format!("{hash:016x}")
}

/// Parse a leading unsigned integer from a tag like `3`, `03` or `3/12`.
fn parse_leading_u32(s: &str) -> Option<u32> {
    let digits: String = s.trim().chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

/// Parse a 4-digit year from a date string like `1997` or `1997-08-12`.
fn parse_year(s: &str) -> Option<i32> {
    let digits: String = s.trim().chars().take_while(char::is_ascii_digit).collect();
    let y: i32 = digits.get(..4)?.parse().ok()?;
    (1000..=3000).contains(&y).then_some(y)
}

/// MIME → file extension for a cached cover.
fn cover_ext(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/gif" => "gif",
        _ => "jpg",
    }
}

/// Extract an album's cover art into the app cache directory and return the cached
/// path, or `None` when the representative track has no embedded or folder art.
///
/// Writes **only** into `cache_dir` (the app's cache) — never into the music folder
/// (CLAUDE.md). The cached file is named by the album id, so it is stable and shared
/// across a re-scan; an existing cache file is reused (cheap on a grid render).
///
/// # Errors
/// [`LyraError::Io`] if the cache directory or file cannot be written.
pub fn cache_album_cover(
    rep_track: &Path,
    cache_dir: &Path,
    album_id: &str,
) -> Result<Option<PathBuf>> {
    let Some(art) = artwork(rep_track)? else {
        return Ok(None);
    };
    std::fs::create_dir_all(cache_dir)
        .map_err(|e| LyraError::Io(format!("creating cover cache {}: {e}", cache_dir.display())))?;
    let out = cache_dir.join(format!("album_{album_id}.{}", cover_ext(&art.mime)));
    if !out.exists() {
        std::fs::write(&out, &art.data)
            .map_err(|e| LyraError::Io(format!("writing cover {}: {e}", out.display())))?;
    }
    Ok(Some(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(
        path: &str,
        artist: &str,
        album: &str,
        codec: &str,
        ext: &str,
        rate: u32,
        bits: u8,
    ) -> LibraryTrack {
        LibraryTrack {
            path: path.into(),
            title: Some(format!("{path} title")),
            artist: Some(artist.into()),
            album: Some(album.into()),
            album_artist: Some(artist.into()),
            track_number: Some(1),
            year: Some(2001),
            duration_secs: Some(180.0),
            sample_rate: Some(rate),
            bits: (bits > 0).then_some(bits),
            codec: Some(codec.into()),
            ext: ext.into(),
            added: 100,
            ..Default::default()
        }
    }

    #[test]
    fn tiers_classify_by_format() {
        assert_eq!(
            t("a", "A", "X", "FLAC", "flac", 192_000, 24).tier(),
            FormatTier::HiRes
        );
        assert_eq!(
            t("a", "A", "X", "FLAC", "flac", 44_100, 16).tier(),
            FormatTier::Cd
        );
        assert_eq!(
            t("a", "A", "X", "MP3", "mp3", 44_100, 0).tier(),
            FormatTier::Lossy
        );
        assert_eq!(
            t("a", "A", "X", "DSD", "dsf", 2_822_400, 1).tier(),
            FormatTier::Dsd
        );
    }

    #[test]
    fn groups_by_album_and_picks_highest_tier() {
        let tracks = vec![
            t("1.flac", "Artist", "Album", "FLAC", "flac", 96_000, 24),
            t("2.flac", "Artist", "Album", "FLAC", "flac", 96_000, 24),
            t("3.mp3", "Artist", "Album", "MP3", "mp3", 44_100, 0), // lossy bonus track
        ];
        let idx = AlbumIndex::build(tracks);
        assert_eq!(idx.len(), 1);
        let page = idx.query(&AlbumQuery::default());
        let a = &page.albums[0];
        assert_eq!(a.track_count, 3);
        assert_eq!(a.tier, FormatTier::HiRes, "dominant tier is the highest");
        assert!(a.mixed_tiers, "a lossy bonus track makes it mixed");
        let detail = idx.detail(&a.id).unwrap();
        let odd: Vec<_> = detail.tracks.iter().filter(|r| r.odd_format).collect();
        assert_eq!(odd.len(), 1, "the mp3 bonus track is the odd one");
    }

    #[test]
    fn nfd_and_nfc_album_names_group_together() {
        // "Phê" composed (NFC) vs decomposed (NFD: e + combining circumflex).
        let nfc = "Ph\u{00ea}"; // ê precomposed
        let nfd = "Phe\u{0302}"; // e + ◌̂
        let tracks = vec![
            t("1.flac", "NS", nfc, "FLAC", "flac", 44_100, 16),
            t("2.flac", "NS", nfd, "FLAC", "flac", 44_100, 16),
        ];
        let idx = AlbumIndex::build(tracks);
        assert_eq!(
            idx.len(),
            1,
            "NFC and NFD album names must group as one album"
        );
    }

    #[test]
    fn missing_tags_fall_back_to_unknown() {
        let bare = LibraryTrack {
            path: "x.flac".into(),
            ext: "flac".into(),
            sample_rate: Some(44_100),
            bits: Some(16),
            codec: Some("FLAC".into()),
            ..Default::default()
        };
        let idx = AlbumIndex::build(vec![bare]);
        let page = idx.query(&AlbumQuery::default());
        assert_eq!(page.albums[0].title, "Unknown Album");
        assert_eq!(page.albums[0].album_artist, "Unknown Artist");
    }

    #[test]
    fn filters_search_and_paging() {
        let mut tracks = Vec::new();
        for i in 0..25 {
            tracks.push(t(
                &format!("f{i}.flac"),
                &format!("Artist{i}"),
                &format!("Album{i}"),
                "FLAC",
                "flac",
                44_100,
                16,
            ));
        }
        tracks.push(t(
            "hi.flac",
            "HiResBand",
            "HiRes Album",
            "FLAC",
            "flac",
            192_000,
            24,
        ));
        tracks.push(t(
            "mp.mp3",
            "LossyBand",
            "Lossy Album",
            "MP3",
            "mp3",
            44_100,
            0,
        ));
        let idx = AlbumIndex::build(tracks);

        // Tier filter.
        let hires = idx.query(&AlbumQuery {
            tiers: vec![FormatTier::HiRes],
            ..Default::default()
        });
        assert_eq!(hires.total, 1);
        assert_eq!(hires.albums[0].album_artist, "HiResBand");

        // Codec filter.
        let mp3 = idx.query(&AlbumQuery {
            formats: vec!["MP3".into()],
            ..Default::default()
        });
        assert_eq!(mp3.total, 1);

        // Search (case / substring).
        let s = idx.query(&AlbumQuery {
            search: "hires".into(),
            ..Default::default()
        });
        assert_eq!(s.total, 1);

        // Paging: 27 albums total, page size 10 → 3 pages.
        let p0 = idx.query(&AlbumQuery {
            page: 0,
            page_size: 10,
            ..Default::default()
        });
        assert_eq!(p0.total, 27);
        assert_eq!(p0.albums.len(), 10);
        let p2 = idx.query(&AlbumQuery {
            page: 2,
            page_size: 10,
            ..Default::default()
        });
        assert_eq!(p2.albums.len(), 7);

        // min sample rate.
        let hr = idx.query(&AlbumQuery {
            min_sample_rate: Some(96_000),
            ..Default::default()
        });
        assert_eq!(hr.total, 1);
    }

    #[test]
    fn facets_count_tiers_and_formats() {
        let tracks = vec![
            t("1.flac", "A", "Hi", "FLAC", "flac", 192_000, 24),
            t("2.mp3", "B", "Lo", "MP3", "mp3", 44_100, 0),
            t("3.flac", "C", "Cd", "FLAC", "flac", 44_100, 16),
        ];
        let idx = AlbumIndex::build(tracks);
        let f = idx.facets();
        assert_eq!(f.total_albums, 3);
        assert_eq!(f.total_tracks, 3);
        assert_eq!(f.tiers.get("hiRes"), Some(&1));
        assert_eq!(f.tiers.get("lossy"), Some(&1));
        assert_eq!(f.tiers.get("cd"), Some(&1));
        assert_eq!(f.formats.get("FLAC"), Some(&2));
    }

    #[test]
    fn recently_added_sort_is_newest_first() {
        let mut a = t("old.flac", "Old", "Old Album", "FLAC", "flac", 44_100, 16);
        a.added = 10;
        let mut b = t("new.flac", "New", "New Album", "FLAC", "flac", 44_100, 16);
        b.added = 999;
        let idx = AlbumIndex::build(vec![a, b]);
        let page = idx.query(&AlbumQuery {
            sort: AlbumSort::RecentlyAdded,
            ..Default::default()
        });
        assert_eq!(page.albums[0].album_artist, "New");
    }

    #[test]
    fn verdict_filter_and_worst_verdict() {
        let mut good = t("g.flac", "A", "Album", "FLAC", "flac", 44_100, 16);
        good.quality_verdict = Some("genuine".into());
        let mut bad = t("b.flac", "A", "Album", "FLAC", "flac", 44_100, 16);
        bad.quality_verdict = Some("lossyTranscode".into());
        let idx = AlbumIndex::build(vec![good, bad]);
        let page = idx.query(&AlbumQuery::default());
        assert_eq!(
            page.albums[0].worst_verdict.as_deref(),
            Some("lossyTranscode")
        );
        // Filter by verdict present in the album.
        let f = idx.query(&AlbumQuery {
            verdict: Some("lossyTranscode".into()),
            ..Default::default()
        });
        assert_eq!(f.total, 1);
    }

    #[test]
    fn stable_id_survives_rebuild() {
        let tr = || vec![t("1.flac", "Band", "Record", "FLAC", "flac", 44_100, 16)];
        let id1 = AlbumIndex::build(tr()).query(&AlbumQuery::default()).albums[0]
            .id
            .clone();
        let id2 = AlbumIndex::build(tr()).query(&AlbumQuery::default()).albums[0]
            .id
            .clone();
        assert_eq!(id1, id2, "album id must be deterministic across builds");
    }
}

#[cfg(test)]
mod more_tests;
