//! SQLite-backed analysis cache, keyed by `(path, size, mtime)` (ADR-019).
//!
//! Mirrors `lyra-library`'s `TagCache`: a repeated analysis of an unchanged file is
//! served from SQLite instead of re-decoding it. The cache is **read-only with
//! respect to the audio library** — it stats files and stores their analysis, but
//! never writes, renames or retags an audio file. Only its own database is written.
//!
//! The whole [`Analysis`] is stored as a JSON blob (it is `Serialize`/`Deserialize`),
//! alongside the key columns and a `full_track` flag so a cheap 30-second result is
//! not mistaken for, and can be upgraded to, a full-track result.

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use rusqlite::{params, Connection, OptionalExtension};

use lyra_core::{LyraError, Result};

use crate::Analysis;

/// A SQLite-backed, `(path, size, mtime)`-keyed cache over [`crate::analyze`].
pub struct AnalysisCache {
    conn: Connection,
}

impl AnalysisCache {
    /// Open (creating if necessary) the cache database at `path`. `":memory:"` opens
    /// a private in-memory database (used by tests).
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
        let cache = Self { conn };
        cache.init_schema()?;
        Ok(cache)
    }

    fn init_schema(&self) -> Result<()> {
        self.conn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS analysis_cache (
                     path       TEXT PRIMARY KEY,
                     size       INTEGER NOT NULL,
                     mtime      INTEGER NOT NULL,
                     full_track INTEGER NOT NULL,
                     verdict    TEXT NOT NULL,
                     json       TEXT NOT NULL
                 );",
            )
            .map_err(|e| db_err("create schema", &e))
    }

    /// Look up a fresh cached analysis for `path`. Returns `None` on a miss, a stale
    /// `(size, mtime)`, or when `need_full` is set but only a fast-pass row exists.
    ///
    /// # Errors
    /// [`LyraError::Io`] if the file cannot be stat-ed or a database error occurs.
    pub fn get(&self, path: &Path, need_full: bool) -> Result<Option<Analysis>> {
        let key = abs_key(path);
        let (size, mtime) = stat(path)?;
        let row: Option<(i64, String)> = self
            .conn
            .query_row(
                "SELECT full_track, json FROM analysis_cache WHERE path = ?1 AND size = ?2 AND mtime = ?3",
                params![key.to_string_lossy(), size, mtime],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| db_err("lookup", &e))?;
        match row {
            Some((full, json)) => {
                if need_full && full == 0 {
                    return Ok(None); // a fast-pass row cannot satisfy a full-track request
                }
                match serde_json::from_str::<Analysis>(&json) {
                    Ok(a) => Ok(Some(a)),
                    Err(_) => Ok(None), // corrupt row: treat as a miss, re-analyze
                }
            }
            None => Ok(None),
        }
    }

    /// Store (insert or replace) an analysis.
    ///
    /// # Errors
    /// [`LyraError::Io`] on a serialisation or database error.
    pub fn put(&mut self, analysis: &Analysis) -> Result<()> {
        let json = serde_json::to_string(analysis)
            .map_err(|e| LyraError::Io(format!("analysis cache (serialise): {e}")))?;
        self.conn
            .execute(
                "INSERT OR REPLACE INTO analysis_cache (path, size, mtime, full_track, verdict, json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    analysis.path,
                    analysis.file_size as i64,
                    analysis.mtime,
                    i64::from(analysis.full_track),
                    analysis.verdict,
                    json,
                ],
            )
            .map_err(|e| db_err("store", &e))?;
        Ok(())
    }

    /// Analyze `path` with the cache: return a fresh cached result if present, else
    /// run [`crate::analyze`], store it and return it.
    ///
    /// # Errors
    /// Propagates [`crate::analyze`] errors (including cancellation).
    pub fn get_or_analyze(
        &mut self,
        path: &Path,
        opts: crate::AnalyzeOptions,
        cancel: Option<&std::sync::atomic::AtomicBool>,
    ) -> Result<Analysis> {
        let need_full = opts.max_seconds.is_none();
        if let Some(a) = self.get(path, need_full)? {
            return Ok(a);
        }
        let a = crate::analyze(path, opts, cancel).inspect_err(|e| {
            applog::applog!(
                warn,
                CRT_ANA,
                1,
                "analysis failed",
                P2("path", path.display().to_string()),
                P2("error", e.to_string())
            );
        })?;
        self.put(&a)?;
        applog::applog!(
            debug,
            CRT_ANA,
            2,
            "analysis done",
            P2("path", path.display().to_string())
        );
        Ok(a)
    }

    /// Number of cached rows.
    ///
    /// # Errors
    /// [`LyraError::Io`] on a database error.
    pub fn len(&self) -> Result<usize> {
        let n: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM analysis_cache", [], |r| r.get(0))
            .map_err(|e| db_err("count", &e))?;
        Ok(n as usize)
    }

    /// `true` if the cache is empty.
    ///
    /// # Errors
    /// [`LyraError::Io`] on a database error.
    pub fn is_empty(&self) -> Result<bool> {
        Ok(self.len()? == 0)
    }

    /// Every cached `(path, verdict)` row, for restoring the library-scan view after a
    /// panel switch or restart without re-scanning (fix-ux-003 B3). Ordered by path so
    /// the restored list is stable. Does not stat or re-read any audio file.
    ///
    /// # Errors
    /// [`LyraError::Io`] on a database error.
    pub fn list_verdicts(&self) -> Result<Vec<(String, String)>> {
        let mut stmt = self
            .conn
            .prepare("SELECT path, verdict FROM analysis_cache ORDER BY path")
            .map_err(|e| db_err("list prepare", &e))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| db_err("list query", &e))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| db_err("list row", &e))?);
        }
        Ok(out)
    }

    /// Every cached `(path, verdict, reason)` row, for showing the quality verdict tag on
    /// playlist rows (ux-005 #3): the small pill's tooltip is the human-readable reason.
    /// The `reason` is pulled straight out of the stored JSON blob with SQLite's
    /// `json_extract`, so the whole (large) [`Analysis`] is never deserialized here.
    /// Ordered by path like [`Self::list_verdicts`]. Does not stat or re-read any file.
    ///
    /// # Errors
    /// [`LyraError::Io`] on a database error.
    pub fn list_verdicts_with_reason(&self) -> Result<Vec<(String, String, String)>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT path, verdict, COALESCE(json_extract(json, '$.reason'), '') \
                 FROM analysis_cache ORDER BY path",
            )
            .map_err(|e| db_err("list+reason prepare", &e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| db_err("list+reason query", &e))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| db_err("list+reason row", &e))?);
        }
        Ok(out)
    }
}

fn abs_key(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

fn stat(path: &Path) -> Result<(i64, i64)> {
    let md = std::fs::metadata(path)
        .map_err(|e| LyraError::Io(format!("stat {}: {e}", path.display())))?;
    let size = md.len() as i64;
    let mtime = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs() as i64);
    Ok((size, mtime))
}

fn db_err(context: &str, e: &rusqlite::Error) -> LyraError {
    LyraError::Io(format!("analysis cache ({context}): {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AnalyzeOptions, Verdict};

    /// A minimal valid 16-bit mono 44.1 kHz WAV of `frames` silent samples.
    fn wav(frames: u32) -> Vec<u8> {
        mono_wav(frames, 44_100, 1, 16)
    }

    fn mono_wav(frames: u32, sr: u32, format: u16, bits: u16) -> Vec<u8> {
        let ch = 1u16;
        let ba = ch * bits / 8;
        let data = frames * u32::from(ba);
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + data).to_le_bytes());
        b.extend_from_slice(b"WAVE");
        b.extend_from_slice(b"fmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&format.to_le_bytes());
        b.extend_from_slice(&ch.to_le_bytes());
        b.extend_from_slice(&sr.to_le_bytes());
        b.extend_from_slice(&(sr * u32::from(ba)).to_le_bytes());
        b.extend_from_slice(&ba.to_le_bytes());
        b.extend_from_slice(&bits.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&data.to_le_bytes());
        b.resize(b.len() + data as usize, 0);
        b
    }

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lyra_an_{tag}_{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn analysis_checks_source_rate() {
        let d = tmp("rates");
        let p = d.join("rate.wav");
        for rate in [2_000, 768_001, 8_000, 768_000] {
            std::fs::write(&p, mono_wav(4096, rate, 1, 16)).unwrap();
            let result = crate::analyze(&p, AnalyzeOptions::full(), None);
            if matches!(rate, 8_000 | 768_000) {
                assert_eq!(result.unwrap().sample_rate, rate);
            } else {
                assert!(
                    result
                        .unwrap_err()
                        .to_string()
                        .contains("unsupported analysis rate"),
                    "rate {rate}"
                );
            }
        }
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn analysis_rejects_incomplete_wav_without_caching_it() {
        let d = tmp("incomplete");
        let path = d.join("short.wav");
        let mut audio = wav(44_100);
        audio.truncate(44 + 22_050 * 2);
        std::fs::write(&path, audio).unwrap();
        let mut cache = AnalysisCache::open(Path::new(":memory:")).unwrap();
        for options in [AnalyzeOptions::full(), AnalyzeOptions::fast()] {
            let result = cache.get_or_analyze(&path, options, None);
            assert!(result.unwrap_err().to_string().contains("audio ended"));
            assert!(cache.is_empty().unwrap());
        }
        std::fs::write(&path, wav(44_100)).unwrap();
        assert!(
            cache
                .get_or_analyze(&path, AnalyzeOptions::full(), None)
                .unwrap()
                .full_track
        );
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn analysis_continues_with_next_track() {
        let d = tmp("continue");
        let p = d.join("track.wav");
        let cache = std::sync::Mutex::new(AnalysisCache::open(Path::new(":memory:")).unwrap());
        let analyze = |path: &Path| {
            cache
                .lock()
                .unwrap()
                .get_or_analyze(path, AnalyzeOptions::fast(), None)
        };
        for audio in [wav(0), mono_wav(4096, 0, 1, 16)] {
            std::fs::write(&p, audio).unwrap();
            assert!(analyze(&p).is_err());
        }
        let mut wide = mono_wav(4096, 44_100, 3, 64);
        wide.last_chunk_mut::<8>()
            .unwrap()
            .copy_from_slice(&f64::NAN.to_le_bytes());
        std::fs::write(&p, wide).unwrap();
        assert!(analyze(&p)
            .unwrap_err()
            .to_string()
            .contains("invalid floating-point sample"));

        let mut audio = mono_wav(32_000, 8_000, 3, 32);
        for sample in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            audio
                .last_chunk_mut::<4>()
                .unwrap()
                .copy_from_slice(&sample.to_le_bytes());
            std::fs::write(&p, &audio).unwrap();
            assert!(analyze(&p)
                .unwrap_err()
                .to_string()
                .contains("invalid floating-point sample"));
        }
        assert!(cache.lock().unwrap().is_empty().unwrap());
        let next = d.join("next.wav");
        audio
            .last_chunk_mut::<4>()
            .unwrap()
            .copy_from_slice(&0.5f32.to_le_bytes());
        std::fs::write(&next, audio).unwrap();
        let result = analyze(&next).unwrap();
        assert_eq!(result.analyzed_seconds, 4.0);
        assert_eq!(cache.lock().unwrap().len().unwrap(), 1);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn miss_then_hit() {
        let d = tmp("hit");
        let p = d.join("a.wav");
        std::fs::write(&p, wav(44_100)).unwrap();
        let mut c = AnalysisCache::open(Path::new(":memory:")).unwrap();
        assert!(c.is_empty().unwrap());
        let first = c.get_or_analyze(&p, AnalyzeOptions::fast(), None).unwrap();
        assert_eq!(c.len().unwrap(), 1);
        // Poison the stored JSON to prove the second call is served from cache.
        c.conn
            .execute(
                "UPDATE analysis_cache SET json = replace(json, ?1, '\"SENTINEL\"')",
                params![format!("\"{}\"", first.reason)],
            )
            .ok();
        let second = c.get(&p, false).unwrap().unwrap();
        assert_eq!(second.reason, "SENTINEL");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn fast_row_does_not_satisfy_full_request() {
        let d = tmp("full");
        let p = d.join("a.wav");
        // Longer than the 30 s fast window, so the fast pass is genuinely partial.
        std::fs::write(&p, wav(44_100 * 35)).unwrap();
        let mut c = AnalysisCache::open(Path::new(":memory:")).unwrap();
        let fast = c.get_or_analyze(&p, AnalyzeOptions::fast(), None).unwrap();
        assert!(!fast.full_track, "35 s clip, 30 s pass must be partial");
        // A full-track request must miss the fast row (needs a real re-analysis).
        assert!(c.get(&p, true).unwrap().is_none());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn size_change_is_a_miss() {
        let d = tmp("stale");
        let p = d.join("a.wav");
        std::fs::write(&p, wav(44_100)).unwrap();
        let mut c = AnalysisCache::open(Path::new(":memory:")).unwrap();
        c.get_or_analyze(&p, AnalyzeOptions::fast(), None).unwrap();
        std::fs::write(&p, wav(88_200)).unwrap(); // grow the file
        assert!(c.get(&p, false).unwrap().is_none(), "stale size must miss");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn list_verdicts_returns_cached_rows_sorted() {
        let d = tmp("listv");
        let mut c = AnalysisCache::open(Path::new(":memory:")).unwrap();
        for name in ["b.wav", "a.wav"] {
            let p = d.join(name);
            std::fs::write(&p, wav(44_100)).unwrap();
            c.get_or_analyze(&p, AnalyzeOptions::fast(), None).unwrap();
        }
        let rows = c.list_verdicts().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows[0].0.ends_with("a.wav"), "sorted by path: {rows:?}");
        assert!(rows[1].0.ends_with("b.wav"));
        assert!(!rows[0].1.is_empty(), "verdict label present");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn list_verdicts_with_reason_returns_reason_from_json() {
        // ux-005 #3: the playlist verdict pill's tooltip is the stored reason, pulled via
        // json_extract without deserializing the whole Analysis blob.
        let d = tmp("listvr");
        let mut c = AnalysisCache::open(Path::new(":memory:")).unwrap();
        let p = d.join("a.wav");
        std::fs::write(&p, wav(44_100)).unwrap();
        let a = c.get_or_analyze(&p, AnalyzeOptions::fast(), None).unwrap();
        let rows = c.list_verdicts_with_reason().unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].0.ends_with("a.wav"));
        assert_eq!(rows[0].1, a.verdict, "verdict matches the stored row");
        assert_eq!(rows[0].2, a.reason, "reason extracted from the JSON blob");
        assert!(!rows[0].2.is_empty(), "a real reason string is present");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn silent_wav_is_unknown_or_low_confidence() {
        // A fully silent clip has no spectral content; verdict should not be a
        // confident false positive.
        let d = tmp("silent");
        let p = d.join("a.wav");
        std::fs::write(&p, wav(44_100)).unwrap();
        let mut c = AnalysisCache::open(Path::new(":memory:")).unwrap();
        let a = c.get_or_analyze(&p, AnalyzeOptions::fast(), None).unwrap();
        // Silence: effective bits unknown, verdict may be genuine-ish but we only
        // assert it does not panic and round-trips through the cache.
        assert_eq!(a.channels, 1);
        assert!(a.verdict == Verdict::Genuine.label() || a.verdict == Verdict::Unknown.label());
        std::fs::remove_dir_all(&d).ok();
    }

    fn io_err<T>(r: Result<T>) -> String {
        match r {
            Err(LyraError::Io(m)) => m,
            Err(e) => panic!("expected an Io error, got {e:?}"),
            Ok(_) => panic!("expected an error"),
        }
    }

    #[test]
    fn corrupt_rows_are_misses_and_database_failures_name_the_operation() {
        let d = tmp("dberr");
        let p = d.join("a.wav");
        std::fs::write(&p, wav(4096)).unwrap();

        let junk = d.join("junk.sqlite");
        std::fs::write(&junk, vec![b'x'; 4096]).unwrap();
        let m = io_err(AnalysisCache::open(&junk));
        assert!(m.contains("analysis cache (create schema)"), "{m}");

        let mut c = AnalysisCache::open(Path::new(":memory:")).unwrap();
        let m = io_err(c.get(&d.join("missing.wav"), false));
        assert!(m.starts_with("stat "), "{m}");

        let a = c.get_or_analyze(&p, AnalyzeOptions::fast(), None).unwrap();
        assert!(c.get(&p, false).unwrap().is_some());
        // A row whose JSON no longer parses is a miss (re-analyze), not an error.
        c.conn
            .execute_batch("UPDATE analysis_cache SET json = '{not json'")
            .unwrap();
        assert!(c.get(&p, false).unwrap().is_none());

        c.conn.execute_batch("DROP TABLE analysis_cache").unwrap();
        for (m, ctx) in [
            (io_err(c.get(&p, false)), "lookup"),
            (io_err(c.put(&a)), "store"),
            (io_err(c.len()), "count"),
            (io_err(c.is_empty()), "count"),
            (io_err(c.list_verdicts()), "list prepare"),
            (io_err(c.list_verdicts_with_reason()), "list+reason prepare"),
        ] {
            assert!(m.contains(&format!("analysis cache ({ctx})")), "{ctx}: {m}");
        }
        std::fs::remove_dir_all(&d).ok();
    }
}
