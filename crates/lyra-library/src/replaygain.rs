//! ReplayGain storage, scanning and (opt-in) tag writing (S06 / ADR-021).
//!
//! Three pieces, layered on the shared loudness measurement and the pure gain math:
//!
//! * [`ReplayGainStore`] — a `(path, mtime, size)`-keyed SQLite table of measured
//!   track/album gain and peak. This is where a scan's result lives **by default**:
//!   inside Lyra's own database, never in the audio file (CLAUDE.md "the user's
//!   audio files are never changed by default").
//! * [`scan_track`] / [`scan_album`] — measure loudness with `lyra-analysis` (EBU
//!   R128), turn it into ReplayGain 2.0 values ([`lyra_core::gain_from_loudness`]),
//!   and store them. Scanning only ever reads the audio file and writes the store.
//! * [`read_tag_values`] / [`write_tags`] — read existing `REPLAYGAIN_*` tags, and
//!   the **separate, explicit** action that writes them back to files. [`write_tags`]
//!   is the one function here that modifies audio files; it is never called by a
//!   scan and must be gated behind a user confirmation that names the files.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use lofty::config::WriteOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::read_from_path;
use lofty::tag::{ItemKey, Tag};
use rusqlite::{params, Connection, OptionalExtension};

use lyra_analysis::AnalyzeOptions;
use lyra_core::{gain_from_loudness, LyraError, Result, TrackGain};

use crate::tags::TrackMeta;

/// A `(path, mtime, size)`-keyed SQLite store of measured ReplayGain values.
pub struct ReplayGainStore {
    conn: Connection,
}

impl ReplayGainStore {
    /// Open (creating if necessary) the ReplayGain database at `path`. `":memory:"`
    /// opens a private in-memory database (used by tests).
    ///
    /// # Errors
    /// [`LyraError::Io`] if the database cannot be opened or its schema created.
    pub fn open(path: &Path) -> Result<Self> {
        let conn = if path == Path::new(":memory:") {
            Connection::open_in_memory()
        } else {
            Connection::open(path)
        }
        .map_err(|e| db_err("open database", &e))?;
        let store = Self { conn };
        store.init_schema()?;
        Ok(store)
    }

    fn init_schema(&self) -> Result<()> {
        self.conn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS replaygain (
                     path           TEXT    PRIMARY KEY,
                     mtime          INTEGER NOT NULL,
                     size           INTEGER NOT NULL,
                     track_gain_db  REAL,
                     track_peak     REAL,
                     album_gain_db  REAL,
                     album_peak     REAL,
                     measured_at    INTEGER NOT NULL
                 );",
            )
            .map_err(|e| db_err("create schema", &e))
    }

    /// Return the stored values for `path` only if the row is fresh for the file's
    /// current `(mtime, size)`. A changed file yields `None` (re-scan needed).
    ///
    /// # Errors
    /// [`LyraError::Io`] if the file cannot be stat-ed or on a database error.
    pub fn get(&self, path: &Path) -> Result<Option<TrackGain>> {
        let key = abs_key(path);
        let (mtime, size) = stat(path)?;
        self.conn
            .query_row(
                "SELECT track_gain_db, track_peak, album_gain_db, album_peak
                 FROM replaygain WHERE path = ?1 AND mtime = ?2 AND size = ?3",
                params![key.to_string_lossy(), mtime, size],
                |row| {
                    Ok(TrackGain {
                        track_gain_db: row.get(0)?,
                        track_peak: row.get(1)?,
                        album_gain_db: row.get(2)?,
                        album_peak: row.get(3)?,
                    })
                },
            )
            .optional()
            .map_err(|e| db_err("lookup", &e))
    }

    /// Insert or replace the stored values for `path`, stamping the current
    /// `(mtime, size)` so a later file change invalidates the row.
    ///
    /// # Errors
    /// [`LyraError::Io`] if the file cannot be stat-ed or on a database error.
    pub fn store(&mut self, path: &Path, values: &TrackGain) -> Result<()> {
        let key = abs_key(path);
        let (mtime, size) = stat(path)?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        self.conn
            .execute(
                "INSERT OR REPLACE INTO replaygain
                   (path, mtime, size, track_gain_db, track_peak, album_gain_db, album_peak, measured_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    key.to_string_lossy(),
                    mtime,
                    size,
                    values.track_gain_db,
                    values.track_peak,
                    values.album_gain_db,
                    values.album_peak,
                    now,
                ],
            )
            .map_err(|e| db_err("store", &e))?;
        Ok(())
    }

    /// Number of rows currently stored.
    ///
    /// # Errors
    /// [`LyraError::Io`] on a database error.
    pub fn len(&self) -> Result<usize> {
        let n: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM replaygain", [], |r| r.get(0))
            .map_err(|e| db_err("count", &e))?;
        Ok(n as usize)
    }

    /// `true` if the store holds no rows.
    ///
    /// # Errors
    /// [`LyraError::Io`] on a database error.
    pub fn is_empty(&self) -> Result<bool> {
        Ok(self.len()? == 0)
    }
}

/// Scan one track for its ReplayGain **track** gain and peak, store the result, and
/// return it. Reads the audio file and writes only the store — never the file.
///
/// Uses a full-track loudness pass by default (accurate ReplayGain). A DSD /
/// unmeasurable source stores and returns empty values.
///
/// # Errors
/// [`LyraError`] if measurement fails on a readable file, or on a store error.
pub fn scan_track(store: &mut ReplayGainStore, path: &Path) -> Result<TrackGain> {
    let m = lyra_analysis::measure_loudness(path, AnalyzeOptions::full(), None)?;
    let values = TrackGain {
        track_gain_db: m.integrated_lufs.map(gain_from_loudness),
        track_peak: measurable_peak(&m),
        album_gain_db: None,
        album_peak: None,
    };
    store.store(path, &values)?;
    Ok(values)
}

/// Scan a group of tracks as one album: measure each, compute per-track gain/peak
/// **and** the shared album gain/peak (as if the album were one stream), store every
/// track with both, and return them in input order.
///
/// # Errors
/// [`LyraError`] if a measurement fails on a readable file, or on a store error.
pub fn scan_album(
    store: &mut ReplayGainStore,
    paths: &[PathBuf],
) -> Result<Vec<(PathBuf, TrackGain)>> {
    // Measure every track once (keeping its block powers for album aggregation).
    let mut measures = Vec::with_capacity(paths.len());
    for p in paths {
        measures.push(lyra_analysis::measure_loudness(
            p,
            AnalyzeOptions::full(),
            None,
        )?);
    }
    let (album_lufs, album_peak) = lyra_analysis::album_values(&measures);
    let album_gain_db = album_lufs.map(gain_from_loudness);
    let album_peak = (album_peak > 0.0).then_some(album_peak);

    let mut out = Vec::with_capacity(paths.len());
    for (p, m) in paths.iter().zip(&measures) {
        let values = TrackGain {
            track_gain_db: m.integrated_lufs.map(gain_from_loudness),
            track_peak: measurable_peak(m),
            album_gain_db,
            album_peak,
        };
        store.store(p, &values)?;
        out.push((p.clone(), values));
    }
    Ok(out)
}

/// The sample peak of a measurement, or `None` when the source was unmeasurable.
fn measurable_peak(m: &lyra_analysis::TrackLoudness) -> Option<f64> {
    (!m.unmeasurable).then_some(m.sample_peak)
}

/// Parse the ReplayGain values already present in a track's tags (e.g. written by
/// foobar2000). Gains are `"-6.48 dB"` strings; peaks are plain floats.
#[must_use]
pub fn read_tag_values(meta: &TrackMeta) -> TrackGain {
    TrackGain {
        track_gain_db: meta
            .replaygain_track_gain
            .as_deref()
            .and_then(parse_gain_db),
        track_peak: meta.replaygain_track_peak.as_deref().and_then(parse_peak),
        album_gain_db: meta
            .replaygain_album_gain
            .as_deref()
            .and_then(parse_gain_db),
        album_peak: meta.replaygain_album_peak.as_deref().and_then(parse_peak),
    }
}

/// Parse a ReplayGain gain string like `"-6.48 dB"` / `"+3.2 dB"` / `"-6.48"`.
#[must_use]
pub fn parse_gain_db(s: &str) -> Option<f64> {
    let t = s
        .trim()
        .trim_end_matches(|c: char| c.is_ascii_alphabetic() || c == ' ');
    t.trim().parse::<f64>().ok()
}

/// Parse a ReplayGain peak string like `"0.988525"`.
#[must_use]
pub fn parse_peak(s: &str) -> Option<f64> {
    s.trim()
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite() && *v >= 0.0)
}

/// Format a gain for a `REPLAYGAIN_*_GAIN` tag, e.g. `-6.48` → `"-6.48 dB"`.
#[must_use]
pub fn format_gain_db(gain_db: f64) -> String {
    format!("{gain_db:.2} dB")
}

/// Format a peak for a `REPLAYGAIN_*_PEAK` tag, e.g. `0.988525`.
#[must_use]
pub fn format_peak(peak: f64) -> String {
    format!("{peak:.6}")
}

/// Write the given ReplayGain values into a file's tags (`REPLAYGAIN_TRACK_GAIN`,
/// `_TRACK_PEAK`, `_ALBUM_GAIN`, `_ALBUM_PEAK`), preserving every other tag.
///
/// **This modifies the audio file.** It is the explicit, opt-in "Write tags to
/// files…" action (ADR-021 / CLAUDE.md): a scan never calls it, and the UI must
/// confirm with the user, naming the files, before it runs. Only the four RG fields
/// that are `Some` are written; a `None` field is left untouched.
///
/// # Errors
/// [`LyraError::Io`] if the file cannot be read or written, or
/// [`LyraError::UnsupportedFormat`] if the container cannot carry tags.
pub fn write_tags(path: &Path, values: &TrackGain) -> Result<()> {
    let mut tagged = read_from_path(path).map_err(|e| {
        LyraError::UnsupportedFormat(format!("reading {} for tag write: {e}", path.display()))
    })?;
    let ttype = tagged.primary_tag_type();
    if tagged.primary_tag_mut().is_none() {
        tagged.insert_tag(Tag::new(ttype));
    }
    let tag = tagged
        .primary_tag_mut()
        .expect("primary tag present after insert");
    if let Some(g) = values.track_gain_db {
        tag.insert_text(ItemKey::ReplayGainTrackGain, format_gain_db(g));
    }
    if let Some(p) = values.track_peak {
        tag.insert_text(ItemKey::ReplayGainTrackPeak, format_peak(p));
    }
    if let Some(g) = values.album_gain_db {
        tag.insert_text(ItemKey::ReplayGainAlbumGain, format_gain_db(g));
    }
    if let Some(p) = values.album_peak {
        tag.insert_text(ItemKey::ReplayGainAlbumPeak, format_peak(p));
    }
    tagged
        .save_to_path(path, WriteOptions::default())
        .map_err(|e| {
            LyraError::Io(format!(
                "writing ReplayGain tags to {}: {e}",
                path.display()
            ))
        })?;
    Ok(())
}

/// Normalise `path` to an absolute key, without requiring the file to exist.
fn abs_key(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Stat a file for `(mtime_secs, size)`.
fn stat(path: &Path) -> Result<(i64, i64)> {
    let md = std::fs::metadata(path)
        .map_err(|e| LyraError::Io(format!("stat {}: {e}", path.display())))?;
    let mtime = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    Ok((mtime, md.len() as i64))
}

fn db_err(context: &str, e: &rusqlite::Error) -> LyraError {
    LyraError::Io(format!("replaygain store ({context}): {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem() -> ReplayGainStore {
        ReplayGainStore::open(Path::new(":memory:")).unwrap()
    }

    /// A 16-bit PCM WAV with `frames` sample frames at `amp` (constant), so loudness
    /// and peak are well-defined. Mono, 44.1 kHz.
    fn wav_tone(frames: u32, amp: i16) -> Vec<u8> {
        let sr: u32 = 44_100;
        let data_len = frames * 2;
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + data_len).to_le_bytes());
        b.extend_from_slice(b"WAVE");
        b.extend_from_slice(b"fmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&sr.to_le_bytes());
        b.extend_from_slice(&(sr * 2).to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&data_len.to_le_bytes());
        // A 440 Hz tone so the loudness gate has content.
        for i in 0..frames {
            let s = (amp as f64 * (2.0 * std::f64::consts::PI * 440.0 * i as f64 / sr as f64).sin())
                as i16;
            b.extend_from_slice(&s.to_le_bytes());
        }
        b
    }

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "lyra_rg_{tag}_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn parse_and_format_round_trip() {
        assert!((parse_gain_db("-6.48 dB").unwrap() + 6.48).abs() < 1e-9);
        assert!((parse_gain_db("3.2 dB").unwrap() - 3.2).abs() < 1e-9);
        assert!((parse_gain_db("-6.48").unwrap() + 6.48).abs() < 1e-9);
        assert_eq!(parse_peak("0.988525"), Some(0.988_525));
        assert_eq!(parse_peak("nonsense"), None);
        assert_eq!(format_gain_db(-6.48), "-6.48 dB");
        assert_eq!(format_peak(0.988525), "0.988525");
    }

    #[test]
    fn scan_track_computes_and_stores() {
        let dir = tmp("scan");
        let p = dir.join("tone.wav");
        std::fs::write(&p, wav_tone(44_100, 16_000)).unwrap();

        let mut store = mem();
        let v = scan_track(&mut store, &p).unwrap();
        assert!(
            v.track_gain_db.is_some(),
            "a tone has a measurable loudness"
        );
        assert!(v.track_peak.unwrap() > 0.0);
        assert_eq!(store.len().unwrap(), 1);

        // Fresh get returns the stored row.
        let got = store.get(&p).unwrap().unwrap();
        assert_eq!(got.track_gain_db, v.track_gain_db);
        std::fs::remove_dir_all(&dir).ok();
    }

    // review-5 (hearing safety): a silent file scans to a ~0 peak (so resolve can detect
    // it) and resolves to NO boost — never a huge finite gain.
    #[test]
    fn silent_file_scans_and_resolves_to_no_boost() {
        let dir = tmp("silence");
        let p = dir.join("silence.wav");
        std::fs::write(&p, wav_tone(44_100, 0)).unwrap(); // amplitude 0 = pure silence

        let mut store = mem();
        let v = scan_track(&mut store, &p).unwrap();
        let peak = v.track_peak.unwrap_or(0.0);
        assert!(
            peak <= lyra_core::SILENT_PEAK,
            "a silent file has a ~0 peak (got {peak})"
        );

        let cfg = lyra_core::ReplayGainConfig {
            mode: lyra_core::ReplayGainMode::Track,
            ..Default::default()
        };
        let r = lyra_core::resolve_replaygain(&cfg, &v, false, false);
        assert_eq!(
            r.basis,
            lyra_core::GainBasis::Silent,
            "silent, not a +XX dB boost"
        );
        assert_eq!(r.gain_db, 0.0, "no boost applied to silence");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn louder_track_gets_more_attenuation() {
        let dir = tmp("loud");
        let quiet = dir.join("quiet.wav");
        let loud = dir.join("loud.wav");
        std::fs::write(&quiet, wav_tone(44_100, 3_000)).unwrap();
        std::fs::write(&loud, wav_tone(44_100, 30_000)).unwrap();
        let mut store = mem();
        let q = scan_track(&mut store, &quiet).unwrap();
        let l = scan_track(&mut store, &loud).unwrap();
        // The louder track must be turned down more (a smaller / more negative gain).
        assert!(l.track_gain_db.unwrap() < q.track_gain_db.unwrap());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn album_scan_shares_album_values() {
        let dir = tmp("album");
        let a = dir.join("a.wav");
        let b = dir.join("b.wav");
        std::fs::write(&a, wav_tone(44_100, 8_000)).unwrap();
        std::fs::write(&b, wav_tone(44_100, 24_000)).unwrap();
        let mut store = mem();
        let out = scan_album(&mut store, &[a.clone(), b.clone()]).unwrap();
        assert_eq!(out.len(), 2);
        // Both tracks carry the same album gain/peak…
        let (_, av) = &out[0];
        let (_, bv) = &out[1];
        assert_eq!(av.album_gain_db, bv.album_gain_db);
        assert_eq!(av.album_peak, bv.album_peak);
        assert!(av.album_gain_db.is_some());
        // …but their own track gains differ (different levels).
        assert_ne!(av.track_gain_db, bv.track_gain_db);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn mtime_or_size_change_invalidates_the_row() {
        let dir = tmp("stale");
        let p = dir.join("tone.wav");
        std::fs::write(&p, wav_tone(10_000, 10_000)).unwrap();
        let mut store = mem();
        scan_track(&mut store, &p).unwrap();
        assert!(store.get(&p).unwrap().is_some());
        // Grow the file: size no longer matches the stored row.
        std::fs::write(&p, wav_tone(20_000, 10_000)).unwrap();
        assert!(
            store.get(&p).unwrap().is_none(),
            "a changed file invalidates the stored row"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn scan_leaves_the_audio_file_byte_identical() {
        // The core CLAUDE.md guarantee: a ReplayGain scan reads the file and writes
        // only the store; the audio file is never touched.
        let dir = tmp("ro");
        let p = dir.join("tone.wav");
        let original = wav_tone(44_100, 12_000);
        std::fs::write(&p, &original).unwrap();
        let mut store = mem();
        scan_track(&mut store, &p).unwrap();
        let after = std::fs::read(&p).unwrap();
        assert_eq!(original, after, "scan must not modify the audio file");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn write_tags_is_explicit_and_round_trips_when_supported() {
        // The opt-in action DOES change the file (unlike a scan). RG tags need a
        // taggable container; a bare PCM WAV's primary tag may not carry the RG keys,
        // so accept either a real write (file changes, values read back) or an honest
        // "unsupported" — but never a success that silently leaves the file unchanged.
        let dir = tmp("write");
        let wav = dir.join("tone.wav");
        std::fs::write(&wav, wav_tone(2_000, 10_000)).unwrap();
        let before = std::fs::read(&wav).unwrap();
        let values = TrackGain {
            track_gain_db: Some(-6.48),
            track_peak: Some(0.98),
            album_gain_db: None,
            album_peak: None,
        };
        match write_tags(&wav, &values) {
            Ok(()) => {
                let after = std::fs::read(&wav).unwrap();
                assert_ne!(before, after, "write_tags must actually write to the file");
                let meta = crate::read_tags(&wav).unwrap();
                let read = read_tag_values(&meta);
                if let Some(g) = read.track_gain_db {
                    assert!((g + 6.48).abs() < 1e-6, "written gain reads back");
                }
            }
            Err(LyraError::UnsupportedFormat(_)) | Err(LyraError::Io(_)) => {}
            Err(e) => panic!("unexpected error: {e:?}"),
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    fn io_err<T>(r: Result<T>) -> String {
        match r {
            Err(LyraError::Io(m)) => m,
            Err(e) => panic!("expected an Io error, got {e:?}"),
            Ok(_) => panic!("expected an error"),
        }
    }

    #[test]
    fn store_failures_are_io_errors_naming_the_operation() {
        let dir = tmp("dberr");
        let wav = dir.join("tone.wav");
        std::fs::write(&wav, wav_tone(2_000, 10_000)).unwrap();

        let junk = dir.join("junk.sqlite");
        std::fs::write(&junk, vec![b'x'; 4096]).unwrap();
        let m = io_err(ReplayGainStore::open(&junk));
        assert!(m.contains("replaygain store (create schema)"), "{m}");

        let mut store = mem();
        store.conn.execute_batch("DROP TABLE replaygain").unwrap();
        let values = TrackGain {
            track_gain_db: Some(-3.0),
            ..TrackGain::default()
        };
        for (m, ctx) in [
            (io_err(store.get(&wav)), "lookup"),
            (io_err(store.store(&wav, &values)), "store"),
            (io_err(store.len()), "count"),
            (io_err(store.is_empty()), "count"),
        ] {
            assert!(
                m.contains(&format!("replaygain store ({ctx})")),
                "{ctx}: {m}"
            );
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn write_tags_writes_only_the_given_fields_and_reports_a_read_only_file() {
        let dir = tmp("write2");
        let wav = dir.join("tone.wav");
        std::fs::write(&wav, wav_tone(2_000, 10_000)).unwrap();

        // Album fields only, into a file that has no tag yet.
        let album = TrackGain {
            track_gain_db: None,
            track_peak: None,
            album_gain_db: Some(-4.25),
            album_peak: Some(0.5),
        };
        write_tags(&wav, &album).unwrap();
        let read = read_tag_values(&crate::read_tags(&wav).unwrap());
        assert!(
            (read.album_gain_db.unwrap() + 4.25).abs() < 1e-6,
            "{read:?}"
        );
        assert!((read.album_peak.unwrap() - 0.5).abs() < 1e-6, "{read:?}");
        assert_eq!(read.track_gain_db, None);
        assert_eq!(read.track_peak, None);

        // Track fields into the now-tagged file keep the album fields.
        let track = TrackGain {
            track_gain_db: Some(-6.5),
            track_peak: Some(0.75),
            album_gain_db: None,
            album_peak: None,
        };
        write_tags(&wav, &track).unwrap();
        let read = read_tag_values(&crate::read_tags(&wav).unwrap());
        assert!((read.track_gain_db.unwrap() + 6.5).abs() < 1e-6, "{read:?}");
        assert!((read.track_peak.unwrap() - 0.75).abs() < 1e-6, "{read:?}");
        assert!(
            (read.album_gain_db.unwrap() + 4.25).abs() < 1e-6,
            "{read:?}"
        );

        // A read-only file is not changed and the failure names the file. The file is
        // made writable again before any check, so a failing check still cleans up.
        let before = std::fs::read(&wav).unwrap();
        let mut perm = std::fs::metadata(&wav).unwrap().permissions();
        perm.set_readonly(true);
        std::fs::set_permissions(&wav, perm.clone()).unwrap();
        let result = write_tags(&wav, &album);
        #[allow(clippy::permissions_set_readonly_false)]
        perm.set_readonly(false);
        std::fs::set_permissions(&wav, perm).unwrap();
        let m = io_err(result);
        assert!(m.contains("writing ReplayGain tags to"), "{m}");
        assert_eq!(std::fs::read(&wav).unwrap(), before);
        std::fs::remove_dir_all(&dir).ok();
    }
}
