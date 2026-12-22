//! Playlist store and `m3u`/`m3u8` import/export (S06, P4.2).
//!
//! [`Playlists`] is a small SQLite-backed store (via `rusqlite`, bundled SQLite so
//! no system library is needed) for the app alpha's playlists. It holds an ordered
//! list of playlists, each with an ordered list of items (a path plus an optional
//! cue sub-track index, mirroring [`TrackRef`]).
//!
//! # Schema
//! ```text
//! playlists(id, title, is_current, position)
//! playlist_items(playlist_id, position, path, subtrack)
//! ```
//! Item positions are kept contiguous and 0-based so [`Playlists::items`] returns
//! them in playback order and reorders stay stable.
//!
//! # Default Playlist
//! foobar2000's "Default Playlist" is emptied at startup unless the user has
//! touched it or it is playing. That *policy* lives in the UI; this crate exposes
//! the primitives it needs — [`Playlists::ensure_default`] (idempotent: returns the
//! Default Playlist's id and current item count, creating it if missing) and
//! [`Playlists::clear`] (empties a playlist).
//!
//! # Formats
//! `.m3u`/`.m3u8` import and export use local files (UTF-8, optional `#EXTINF`
//! lines ignored on import, relative paths resolved against the playlist file's
//! directory).
//!
//! ## foobar2000 import (P6.3)
//! foobar2000 **v2** keeps its playlists under
//! `%APPDATA%\foobar2000-v2\playlists-v2.0\` as `playlist-<GUID>.fplite` files.
//! Inspecting the real profile (read-only) showed these are **not** SQLite
//! databases as first assumed, but a trivial UTF-8 text format:
//!
//! ```text
//! <BOM>file://C:\Users\me\Music\track1.mp3\n
//! file://C:\Users\me\Music\track2.flac\n
//! ...
//! ```
//!
//! i.e. an optional UTF-8 BOM followed by one location string per LF-terminated
//! line, in playback order. The sibling `playlist-<GUID>-props.sqlite` *is* real
//! SQLite but holds only per-playlist properties (GUID-keyed blobs, focus marker),
//! not the track list, so it is ignored. `index.txt` maps `GUID:title` in playlist
//! order and drives [`Playlists::migrate_foobar_playlists`].
//!
//! [`Playlists::import_fplite`] parses that text format (best-effort: unresolvable
//! lines are counted and skipped, never fatal). The classic binary `.fpl`
//! (foobar2000 v1.x) is undocumented; [`Playlists::import_fpl`] is a genuine
//! best-effort scan for embedded `file://` UTF-8 location strings. Both report an
//! [`ImportSummary`] (imported vs skipped). If an `.fplite` is ever found to carry
//! the SQLite magic instead of text, it is reported as
//! [`LyraError::UnsupportedFormat`] rather than guessed.

use std::path::Path;

use rusqlite::{params, Connection};

use lyra_core::{LyraError, Result, TrackRef};

use crate::entry_path::EntryPaths;

/// The reserved title of the Default Playlist.
pub const DEFAULT_PLAYLIST_TITLE: &str = "Default Playlist";

/// Title given to foobar2000's own scratch playlist when it is imported, so it
/// never collides with Lyra's [`DEFAULT_PLAYLIST_TITLE`] (two identical names in
/// the picker, 2026-11-27).
pub const IMPORTED_DEFAULT_TITLE: &str = "Default Playlist (foobar2000)";

/// "Default Playlist (foobar2000)" or "Default Playlist (2)", "(3)", ...: copies left by
/// 1.0.x pre-release builds that imported foobar2000's scratch playlist.
fn is_stray_default_copy(title: &str) -> bool {
    if title == IMPORTED_DEFAULT_TITLE {
        return true;
    }
    title
        .strip_prefix("Default Playlist (")
        .and_then(|r| r.strip_suffix(')'))
        .is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
}

/// foobar2000 names its scratch playlist "Default" (older) or "Default Playlist".
fn is_default_title(title: &str) -> bool {
    let t = title.trim().to_ascii_lowercase();
    t == "default" || t == "default playlist"
}

/// A playlist header row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Playlist {
    /// Stable primary key.
    pub id: i64,
    /// Display title.
    pub title: String,
    /// Whether this is the currently active playlist.
    pub is_current: bool,
    /// Ordering position among playlists (0-based, contiguous).
    pub position: i64,
}

/// Outcome of a best-effort foobar2000 playlist import.
///
/// `imported` counts the location strings that became playlist items (in order);
/// `skipped` counts lines/segments that could not be resolved to a location and
/// were tolerated rather than aborting the whole import.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportSummary {
    /// Id of the created Lyra playlist.
    pub playlist_id: i64,
    /// Number of items added, in stored order.
    pub imported: usize,
    /// Number of unresolvable entries that were skipped.
    pub skipped: usize,
}

/// One playlist row as stored, plus whether Lyra can open it right now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlaylistRow {
    /// Stable row id. It survives edits, reloads and drive changes and is never reused.
    pub item_id: i64,
    /// The file (and cue sub-track) this row plays.
    pub track: TrackRef,
    /// How many times the row plays before advancing (`1..=99`).
    pub loop_count: u32,
    /// The path is a local file on a drive that is present now. Rows that are not
    /// available stay listed but are never opened (no tags, no artwork, no playback).
    pub available: bool,
}

/// A SQLite-backed playlist store.
pub struct Playlists {
    conn: Connection,
}

/// The item table. `item_id` is the stable row identity: AUTOINCREMENT never hands
/// out an id twice, and rewrites keep each row's id.
fn items_table_sql(name: &str) -> String {
    format!(
        "CREATE TABLE IF NOT EXISTS {name} (
             item_id     INTEGER PRIMARY KEY AUTOINCREMENT,
             playlist_id INTEGER NOT NULL,
             position    INTEGER NOT NULL,
             path        TEXT    NOT NULL,
             subtrack    INTEGER,
             loop_count  INTEGER NOT NULL DEFAULT 1,
             UNIQUE (playlist_id, position),
             FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE
         );"
    )
}

impl Playlists {
    /// Open (creating if necessary) the playlist database at `path`.
    ///
    /// The path `":memory:"` opens a private in-memory database (used by tests).
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] if the database cannot be opened or its schema
    /// cannot be created.
    pub fn open(path: &Path) -> Result<Self> {
        let conn = if path == Path::new(":memory:") {
            Connection::open_in_memory()
        } else {
            Connection::open(path)
        }
        .map_err(|e| db_err("open database", &e))?;
        let mut store = Self { conn };
        store.init_schema()?;
        Ok(store)
    }

    /// Create the schema and enable foreign-key enforcement.
    fn init_schema(&mut self) -> Result<()> {
        self.conn
            .execute_batch(&format!(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE IF NOT EXISTS playlists (
                     id         INTEGER PRIMARY KEY AUTOINCREMENT,
                     title      TEXT    NOT NULL,
                     is_current INTEGER NOT NULL DEFAULT 0,
                     position   INTEGER NOT NULL
                 );
                 {}",
                items_table_sql("playlist_items")
            ))
            .map_err(|e| db_err("create schema", &e))?;
        self.ensure_loop_count_column()?;
        self.ensure_item_ids()
    }

    fn has_item_column(&self, column: &str) -> Result<bool> {
        let mut stmt = self
            .conn
            .prepare("PRAGMA table_info(playlist_items)")
            .map_err(|e| db_err("inspect schema", &e))?;
        let found = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|e| db_err("inspect schema", &e))?
            .filter_map(std::result::Result::ok)
            .any(|name| name == column);
        Ok(found)
    }

    fn ensure_loop_count_column(&self) -> Result<()> {
        if !self.has_item_column("loop_count")? {
            self.conn
                .execute(
                    "ALTER TABLE playlist_items ADD COLUMN loop_count INTEGER NOT NULL DEFAULT 1",
                    [],
                )
                .map_err(|e| db_err("migrate loop_count", &e))?;
        }
        Ok(())
    }

    /// Give rows of an older database a stable id, keeping their order. Runs once,
    /// in one transaction, so a failure leaves the old table as it was.
    fn ensure_item_ids(&mut self) -> Result<()> {
        if self.has_item_column("item_id")? {
            return Ok(());
        }
        let tx = self
            .conn
            .transaction()
            .map_err(|e| db_err("migrate item_id", &e))?;
        tx.execute_batch(&format!(
            "{}
             INSERT INTO playlist_items_v2 (playlist_id, position, path, subtrack, loop_count)
                 SELECT playlist_id, position, path, subtrack, loop_count FROM playlist_items
                 WHERE playlist_id IN (SELECT id FROM playlists)
                 ORDER BY playlist_id, position;
             DROP TABLE playlist_items;
             ALTER TABLE playlist_items_v2 RENAME TO playlist_items;",
            items_table_sql("playlist_items_v2")
        ))
        .map_err(|e| db_err("migrate item_id", &e))?;
        tx.commit().map_err(|e| db_err("migrate item_id", &e))
    }

    /// List all playlists in position order.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn list(&self) -> Result<Vec<Playlist>> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, title, is_current, position FROM playlists ORDER BY position, id")
            .map_err(|e| db_err("list playlists", &e))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(Playlist {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    is_current: row.get::<_, i64>(2)? != 0,
                    position: row.get(3)?,
                })
            })
            .map_err(|e| db_err("list playlists", &e))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| db_err("list playlists", &e))
    }

    /// Create a new, empty playlist with `title`, appended after existing ones.
    /// If `set_current` is true it also becomes the current playlist. Returns the
    /// new playlist's id.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn create(&mut self, title: &str, set_current: bool) -> Result<i64> {
        let id = Self::insert_playlist(&self.conn, title)?;
        if set_current {
            self.set_current(id)?;
        }
        Ok(id)
    }

    fn insert_playlist(conn: &Connection, title: &str) -> Result<i64> {
        conn.execute(
            "INSERT INTO playlists (title, is_current, position)
             SELECT ?1, 0, COALESCE(MAX(position) + 1, 0) FROM playlists",
            params![title],
        )
        .map_err(|e| db_err("create playlist", &e))?;
        Ok(conn.last_insert_rowid())
    }

    /// Remove a playlist and all of its items.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn remove(&mut self, id: i64) -> Result<()> {
        self.conn
            .execute("DELETE FROM playlists WHERE id = ?1", params![id])
            .map_err(|e| db_err("remove playlist", &e))?;
        Ok(())
    }

    /// Rename a playlist.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn rename(&mut self, id: i64, title: &str) -> Result<()> {
        self.conn
            .execute(
                "UPDATE playlists SET title = ?2 WHERE id = ?1",
                params![id, title],
            )
            .map_err(|e| db_err("rename playlist", &e))?;
        Ok(())
    }

    /// Make `id` the current playlist (clearing the flag on all others).
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error, or
    /// [`LyraError::InvalidState`] if `id` does not exist.
    pub fn set_current(&mut self, id: i64) -> Result<()> {
        let tx = self
            .conn
            .transaction()
            .map_err(|e| db_err("set current", &e))?;
        let exists: bool = tx
            .query_row("SELECT 1 FROM playlists WHERE id = ?1", params![id], |_| {
                Ok(())
            })
            .is_ok();
        if !exists {
            return Err(LyraError::InvalidState(format!("no playlist with id {id}")));
        }
        tx.execute("UPDATE playlists SET is_current = 0", [])
            .map_err(|e| db_err("set current", &e))?;
        tx.execute(
            "UPDATE playlists SET is_current = 1 WHERE id = ?1",
            params![id],
        )
        .map_err(|e| db_err("set current", &e))?;
        tx.commit().map_err(|e| db_err("set current", &e))
    }

    /// The id of the current playlist, if one is set.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn current(&self) -> Result<Option<i64>> {
        self.conn
            .query_row(
                "SELECT id FROM playlists WHERE is_current = 1 ORDER BY position, id LIMIT 1",
                [],
                |r| r.get(0),
            )
            .map(Some)
            .or_else(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => Ok(None),
                other => Err(db_err("current playlist", &other)),
            })
    }

    /// Ensure the Default Playlist exists, returning `(id, item_count)`.
    ///
    /// Idempotent: calling it repeatedly returns the same id and never duplicates
    /// the playlist. It does not empty the playlist — the startup-clear policy lives
    /// in the UI, which calls [`clear`](Self::clear) when its rule says to.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn ensure_default(&mut self) -> Result<(i64, usize)> {
        self.dedupe_default_titles()?;
        let existing: Option<i64> = self
            .conn
            .query_row(
                "SELECT id FROM playlists WHERE title = ?1 ORDER BY position, id LIMIT 1",
                params![DEFAULT_PLAYLIST_TITLE],
                |r| r.get(0),
            )
            .map(Some)
            .or_else(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => Ok(None),
                other => Err(db_err("ensure default", &other)),
            })?;
        let id = match existing {
            Some(id) => id,
            None => self.create(DEFAULT_PLAYLIST_TITLE, false)?,
        };
        let count = self.item_count(id)?;
        Ok((id, count))
    }

    /// Remove only empty legacy copies, preserving the first exact default.
    /// A matching name alone cannot identify a disposable playlist.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn dedupe_default_titles(&mut self) -> Result<usize> {
        let rows: Vec<(i64, String)> = {
            let mut stmt = self
                .conn
                .prepare("SELECT id, title FROM playlists ORDER BY position, id")
                .map_err(|e| db_err("dedupe default", &e))?;
            let it = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(|e| db_err("dedupe default", &e))?;
            it.collect::<std::result::Result<_, _>>()
                .map_err(|e| db_err("dedupe default", &e))?
        };
        let mut kept = false;
        let mut removed = 0;
        for (id, title) in rows {
            if title == DEFAULT_PLAYLIST_TITLE && !kept {
                kept = true;
            } else if title == DEFAULT_PLAYLIST_TITLE || is_stray_default_copy(&title) {
                removed += self
                    .conn
                    .execute(
                        "DELETE FROM playlists WHERE id = ?1
                     AND NOT EXISTS (SELECT 1 FROM playlist_items WHERE playlist_id = ?1)",
                        params![id],
                    )
                    .map_err(|e| db_err("dedupe default", &e))?;
            }
        }
        Ok(removed)
    }

    /// Every row of a playlist in playback order, with its stable id and whether it
    /// can be opened now. Rows are never hidden, so their order does not depend on
    /// which drives are present; drive availability is read once for this call.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn rows(&self, id: i64) -> Result<Vec<PlaylistRow>> {
        self.rows_with(id, &mut EntryPaths::default())
    }

    fn rows_with(&self, id: i64, paths: &mut EntryPaths) -> Result<Vec<PlaylistRow>> {
        let mut rows = self.stored_rows(id)?;
        for row in &mut rows {
            row.available = paths.allows(Path::new(&row.track.path));
        }
        Ok(rows)
    }

    /// The stored rows without checking any drive (`available` is `false`).
    fn stored_rows(&self, id: i64) -> Result<Vec<PlaylistRow>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT item_id, path, subtrack, loop_count FROM playlist_items
                 WHERE playlist_id = ?1 ORDER BY position",
            )
            .map_err(|e| db_err("read items", &e))?;
        let rows = stmt
            .query_map(params![id], |row| {
                let subtrack: Option<i64> = row.get(2)?;
                let loops: i64 = row.get::<_, i64>(3).unwrap_or(1);
                Ok(PlaylistRow {
                    item_id: row.get(0)?,
                    track: TrackRef {
                        path: row.get(1)?,
                        subtrack: subtrack.map(|s| s as u32),
                    },
                    loop_count: loops.clamp(1, 99) as u32,
                    available: false,
                })
            })
            .map_err(|e| db_err("read items", &e))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| db_err("read items", &e))
    }

    /// The items of a playlist, in playback order. This reads the stored rows only;
    /// it does not check whether their drives are present.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn items(&self, id: i64) -> Result<Vec<TrackRef>> {
        Ok(self
            .stored_rows(id)?
            .into_iter()
            .map(|row| row.track)
            .collect())
    }

    /// Set the loop count (`1..=99`) of the row `item_id`. Returns `false` when
    /// the playlist has no such row.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn set_row_loop(&mut self, id: i64, item_id: i64, loop_count: u32) -> Result<bool> {
        let clamped = i64::from(loop_count.clamp(1, 99));
        let changed = self
            .conn
            .execute(
                "UPDATE playlist_items SET loop_count = ?3 WHERE playlist_id = ?1 AND item_id = ?2",
                params![id, item_id, clamped],
            )
            .map_err(|e| db_err("set item loop", &e))?;
        Ok(changed > 0)
    }

    /// Number of items in a playlist.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn item_count(&self, id: i64) -> Result<usize> {
        let n: i64 = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM playlist_items WHERE playlist_id = ?1",
                params![id],
                |r| r.get(0),
            )
            .map_err(|e| db_err("count items", &e))?;
        Ok(usize::try_from(n).unwrap_or(0))
    }

    /// Remove the rows with these ids and renumber the rest. Ids that are not in
    /// this playlist are ignored. Returns how many rows were removed.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn remove_rows(&mut self, id: i64, item_ids: &[i64]) -> Result<usize> {
        let drop: std::collections::HashSet<i64> = item_ids.iter().copied().collect();
        let mut rows = self.stored_rows(id)?;
        let before = rows.len();
        rows.retain(|row| !drop.contains(&row.item_id));
        let removed = before - rows.len();
        if removed > 0 {
            self.rewrite_rows(id, &rows)?;
        }
        Ok(removed)
    }

    /// Move the row `item_id` in front of the row `before`, or to the end when
    /// `before` is `None`. Returns `false` and changes nothing when either row is
    /// not in this playlist.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn move_row(&mut self, id: i64, item_id: i64, before: Option<i64>) -> Result<bool> {
        let mut rows = self.stored_rows(id)?;
        let Some(from) = rows.iter().position(|row| row.item_id == item_id) else {
            return Ok(false);
        };
        if before == Some(item_id) {
            return Ok(false);
        }
        let moved = rows.remove(from);
        let to = match before {
            None => rows.len(),
            Some(anchor) => match rows.iter().position(|row| row.item_id == anchor) {
                Some(at) => at,
                None => return Ok(false),
            },
        };
        rows.insert(to, moved);
        if to != from {
            self.rewrite_rows(id, &rows)?;
        }
        Ok(true)
    }

    /// Put the rows in the order of `item_ids`, which must name every row of the
    /// playlist exactly once. A stale order (a row added or removed meanwhile) is
    /// not applied and returns `false`. Loop counts follow their rows.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn sort_rows(&mut self, id: i64, item_ids: &[i64]) -> Result<bool> {
        let rows = self.stored_rows(id)?;
        if rows.len() != item_ids.len() {
            return Ok(false);
        }
        let mut by_id: std::collections::HashMap<i64, PlaylistRow> =
            rows.into_iter().map(|row| (row.item_id, row)).collect();
        let mut sorted = Vec::with_capacity(item_ids.len());
        for item_id in item_ids {
            match by_id.remove(item_id) {
                Some(row) => sorted.push(row),
                None => return Ok(false),
            }
        }
        self.rewrite_rows(id, &sorted)?;
        Ok(true)
    }

    /// Append items to the end of a playlist.
    ///
    /// # Errors
    /// Returns [`LyraError::UnsupportedFormat`] for a non-local entry or
    /// [`LyraError::Io`] on a database error.
    pub fn add_items(&mut self, id: i64, items: &[TrackRef]) -> Result<()> {
        let mut paths = EntryPaths::default();
        if items
            .iter()
            .any(|item| !paths.allows(Path::new(&item.path)))
        {
            return Err(LyraError::UnsupportedFormat(
                "Expected a local playlist path".into(),
            ));
        }
        let tx = self
            .conn
            .transaction()
            .map_err(|e| db_err("add items", &e))?;
        let next: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(position) + 1, 0) FROM playlist_items WHERE playlist_id = ?1",
                params![id],
                |r| r.get(0),
            )
            .map_err(|e| db_err("add items", &e))?;
        Self::insert_items(&tx, id, next, items)?;
        tx.commit().map_err(|e| db_err("add items", &e))
    }

    fn insert_items(conn: &Connection, id: i64, start: i64, items: &[TrackRef]) -> Result<()> {
        let mut stmt = conn.prepare(
            "INSERT INTO playlist_items (playlist_id, position, path, subtrack) VALUES (?1, ?2, ?3, ?4)",
        ).map_err(|e| db_err("add items", &e))?;
        for (offset, item) in items.iter().enumerate() {
            stmt.execute(params![
                id,
                start + offset as i64,
                item.path,
                item.subtrack.map(i64::from)
            ])
            .map_err(|e| db_err("add items", &e))?;
        }
        Ok(())
    }

    /// Remove all items from a playlist (keeps the playlist itself).
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] on a database error.
    pub fn clear(&mut self, id: i64) -> Result<()> {
        self.conn
            .execute(
                "DELETE FROM playlist_items WHERE playlist_id = ?1",
                params![id],
            )
            .map_err(|e| db_err("clear playlist", &e))?;
        Ok(())
    }

    /// Store `rows` as the playlist's items in this order, renumbering positions
    /// from 0 and keeping every row's id and loop count.
    fn rewrite_rows(&mut self, id: i64, rows: &[PlaylistRow]) -> Result<()> {
        let tx = self
            .conn
            .transaction()
            .map_err(|e| db_err("rewrite items", &e))?;
        tx.execute(
            "DELETE FROM playlist_items WHERE playlist_id = ?1",
            params![id],
        )
        .map_err(|e| db_err("rewrite items", &e))?;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO playlist_items (item_id, playlist_id, position, path, subtrack, loop_count)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .map_err(|e| db_err("rewrite items", &e))?;
            for (pos, row) in rows.iter().enumerate() {
                stmt.execute(params![
                    row.item_id,
                    id,
                    pos as i64,
                    row.track.path,
                    row.track.subtrack.map(i64::from),
                    i64::from(row.loop_count.clamp(1, 99)),
                ])
                .map_err(|e| db_err("rewrite items", &e))?;
            }
        }
        tx.commit().map_err(|e| db_err("rewrite items", &e))
    }

    /// Import an `.m3u`/`.m3u8` playlist as a new playlist named after the file,
    /// returning its id. Relative entries are resolved against the file's directory;
    /// non-local entries and `#`-comment lines (including `#EXTINF`) are ignored.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] if the file cannot be read or a database error
    /// occurs.
    pub fn import_m3u(&mut self, path: &Path) -> Result<i64> {
        let bytes = std::fs::read(path).map_err(|e| {
            applog::applog!(
                error,
                CRT_LIB_PL,
                1,
                "cannot read m3u",
                P2("path", path.display().to_string()),
                P2("error", e.to_string())
            );
            LyraError::Io(format!("reading m3u {}: {e}", path.display()))
        })?;
        let items = parse_m3u(&bytes, path.parent());
        let title = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Imported Playlist")
            .to_string();
        let id = self.store_import(&title, items, 0)?.playlist_id;
        applog::applog!(
            info,
            CRT_LIB_PL,
            2,
            "m3u stored",
            P2("playlist", id),
            P2("title", &title)
        );
        Ok(id)
    }

    /// Export a playlist to an `.m3u8` file (UTF-8, `#EXTM3U` header, one path per
    /// line). Sub-track indices are not representable in m3u and are omitted.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] if the file cannot be written or a database error
    /// occurs.
    pub fn export_m3u(&self, id: i64, path: &Path) -> Result<()> {
        let items = self.items(id)?;
        let mut out = String::from("#EXTM3U\n");
        for item in &items {
            out.push_str(&item.path);
            out.push('\n');
        }
        std::fs::write(path, out)
            .map_err(|e| LyraError::Io(format!("writing m3u {}: {e}", path.display())))
    }

    /// Import a foobar2000 playlist, dispatching on the file extension:
    /// `.fplite` (v2 text format) → [`import_fplite`](Self::import_fplite),
    /// `.fpl` (classic binary) → [`import_fpl`](Self::import_fpl). Returns the new
    /// playlist's id.
    ///
    /// # Errors
    /// Returns [`LyraError::UnsupportedFormat`] for any other extension, or the
    /// underlying importer's error.
    pub fn import_foobar_playlist(&mut self, path: &Path) -> Result<i64> {
        match path
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("fplite") => self.import_fplite(path),
            Some("fpl") => self.import_fpl(path),
            _ => Err(LyraError::UnsupportedFormat(format!(
                "not a foobar2000 playlist (expected .fplite or .fpl): {}",
                path.display()
            ))),
        }
    }

    /// Import a foobar2000 **v2** `.fplite` playlist, returning the new playlist id.
    ///
    /// The playlist is named after the file stem. See
    /// [`import_fplite_report`](Self::import_fplite_report) for the skipped-entry
    /// count.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] if the file cannot be read or a database error
    /// occurs, or [`LyraError::UnsupportedFormat`] if the file is a SQLite database
    /// rather than the expected text format.
    pub fn import_fplite(&mut self, path: &Path) -> Result<i64> {
        self.import_fplite_report(path).map(|s| s.playlist_id)
    }

    /// Import a `.fplite` playlist and report how many entries were imported vs
    /// skipped. Best-effort: unresolvable lines are skipped, never fatal.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] if the file cannot be read or a database error
    /// occurs, or [`LyraError::UnsupportedFormat`] if the file carries the SQLite
    /// magic instead of the expected text format.
    pub fn import_fplite_report(&mut self, path: &Path) -> Result<ImportSummary> {
        let title = fplite_title(path);
        self.import_fplite_with_title(path, &title)
    }

    /// Import a `.fplite` playlist under an explicit `title` (used by migration so
    /// the title comes from `index.txt`, not the GUID file name).
    fn import_fplite_with_title(&mut self, path: &Path, title: &str) -> Result<ImportSummary> {
        let bytes = std::fs::read(path)
            .map_err(|e| LyraError::Io(format!("reading fplite {}: {e}", path.display())))?;
        if bytes.starts_with(SQLITE_MAGIC) {
            return Err(LyraError::UnsupportedFormat(format!(
                ".fplite is a SQLite database, not the expected text format \
                 (schema unknown, not guessing): {}",
                path.display()
            )));
        }
        let (items, skipped) = parse_fplite_text(&bytes);
        self.store_import(title, items, skipped)
    }

    /// Best-effort import of a classic binary `.fpl` (foobar2000 v1.x). The format
    /// is undocumented; this scans the bytes for embedded `file://` UTF-8 location
    /// strings in order. Returns the new playlist id.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] if the file cannot be read or a database error
    /// occurs.
    pub fn import_fpl(&mut self, path: &Path) -> Result<i64> {
        self.import_fpl_report(path).map(|s| s.playlist_id)
    }

    /// Best-effort `.fpl` import, reporting imported vs skipped counts.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] if the file cannot be read or a database error
    /// occurs.
    pub fn import_fpl_report(&mut self, path: &Path) -> Result<ImportSummary> {
        let bytes = std::fs::read(path)
            .map_err(|e| LyraError::Io(format!("reading fpl {}: {e}", path.display())))?;
        let title = fplite_title(path);
        let (items, skipped) = scan_fpl_locations(&bytes);
        self.store_import(&title, items, skipped)
    }

    /// Create a playlist named `title` and append `items`, returning a summary.
    fn store_import(
        &mut self,
        title: &str,
        items: Vec<TrackRef>,
        skipped: usize,
    ) -> Result<ImportSummary> {
        let imported = items.len();
        let tx = self.conn.transaction().map_err(|e| db_err("import", &e))?;
        let id = Self::insert_playlist(&tx, title)?;
        Self::insert_items(&tx, id, 0, &items)?;
        tx.commit().map_err(|e| db_err("import", &e))?;
        Ok(ImportSummary {
            playlist_id: id,
            imported,
            skipped,
        })
    }

    /// Migrate every foobar2000 **v2** playlist from a profile directory.
    ///
    /// Reads `<profile_dir>/playlists-v2.0/index.txt` (lines `GUID:title`, in
    /// playlist order) and imports each `playlist-<GUID>.fplite` in that order,
    /// naming it from `index.txt`. Returns one `(title, result)` pair per playlist
    /// so per-playlist failures are **reported, not guessed** (a missing or
    /// unparseable file fails only its own entry). The profile is only ever read.
    ///
    /// Intended to be run once by the caller; this function performs the import but
    /// keeps no "already migrated" state of its own.
    ///
    /// # Errors
    /// Returns [`LyraError::Io`] if `playlists-v2.0\index.txt` cannot be read. A
    /// per-playlist import error is carried in the returned vector, not propagated.
    pub fn migrate_foobar_playlists(
        &mut self,
        profile_dir: &Path,
    ) -> Result<Vec<(String, std::result::Result<ImportSummary, LyraError>)>> {
        let dir = profile_dir.join("playlists-v2.0");
        let index = dir.join("index.txt");
        let bytes = std::fs::read(&index)
            .map_err(|e| LyraError::Io(format!("reading {}: {e}", index.display())))?;
        let mut out = Vec::new();
        for (guid, title) in parse_index(&bytes) {
            let file = dir.join(format!("playlist-{guid}.fplite"));
            // foobar2000's scratch playlist must not become a second "Default Playlist".
            let title = if is_default_title(&title) {
                IMPORTED_DEFAULT_TITLE.to_string()
            } else {
                title
            };
            let result = if file.exists() {
                self.import_fplite_with_title(&file, &title)
            } else {
                Err(LyraError::Io(format!(
                    "missing playlist file {}",
                    file.display()
                )))
            };
            out.push((title, result));
        }
        Ok(out)
    }
}

/// Parse m3u/m3u8 bytes into track references.
///
/// Decodes UTF-8 lossily, strips a leading BOM, ignores blank and `#`-prefixed
/// lines, and resolves relative paths against `base_dir` when one is given.
fn parse_m3u(bytes: &[u8], base_dir: Option<&Path>) -> Vec<TrackRef> {
    let mut paths = EntryPaths::default();
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let text = String::from_utf8_lossy(body);
    let mut items = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(path) = paths.resolve(base_dir, line) {
            items.push(TrackRef::file(path.to_string_lossy().into_owned()));
        }
    }
    items
}

/// The first 16 bytes of every SQLite 3 database file.
const SQLITE_MAGIC: &[u8] = b"SQLite format 3\0";

/// A UTF-8 byte-order mark.
const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];

/// Derive a playlist title from a `.fplite`/`.fpl` path's file stem.
fn fplite_title(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Imported Playlist")
        .to_string()
}

/// Parse foobar2000 v2 `.fplite` text bytes into `(items, skipped)`.
///
/// Strips a leading UTF-8 BOM, then treats each non-empty line as a location
/// string (see [`location_to_path`]). Blank lines are ignored; lines that resolve
/// to nothing (e.g. a bare `file://`) are counted as skipped.
fn parse_fplite_text(bytes: &[u8]) -> (Vec<TrackRef>, usize) {
    let mut paths = EntryPaths::default();
    let body = bytes.strip_prefix(UTF8_BOM).unwrap_or(bytes);
    let text = String::from_utf8_lossy(body);
    let mut items = Vec::new();
    let mut skipped = 0;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        match location_to_path(&mut paths, line) {
            Some(path) => items.push(TrackRef::file(path)),
            None => skipped += 1,
        }
    }
    (items, skipped)
}

/// Best-effort scan of a classic binary `.fpl` for `file://` location strings.
///
/// Returns `(items, skipped)` in file order. Each `file://` occurrence is read up
/// to the next control byte (`< 0x20`, e.g. NUL/newline) and decoded as UTF-8;
/// segments that are not valid UTF-8 or resolve to nothing are counted as skipped.
fn scan_fpl_locations(bytes: &[u8]) -> (Vec<TrackRef>, usize) {
    let mut paths = EntryPaths::default();
    const NEEDLE: &[u8] = b"file://";
    let mut items = Vec::new();
    let mut skipped = 0;
    let mut i = 0;
    while let Some(rel) = find_subslice(&bytes[i..], NEEDLE) {
        let start = i + rel;
        let mut end = start;
        while end < bytes.len() && bytes[end] >= 0x20 {
            end += 1;
        }
        match std::str::from_utf8(&bytes[start..end]) {
            Ok(seg) => match location_to_path(&mut paths, seg) {
                Some(path) => items.push(TrackRef::file(path)),
                None => skipped += 1,
            },
            Err(_) => skipped += 1,
        }
        i = if end > start {
            end
        } else {
            start + NEEDLE.len()
        };
    }
    (items, skipped)
}

/// Turn a foobar2000 location string into a filesystem path, or `None` to skip.
///
/// A `file://` prefix is stripped (foobar2000 writes `file://C:\...`, so the
/// Windows path with backslashes is returned verbatim). Only local files are kept.
/// Sub-song indices are not represented in the v2 text format, so every item is a
/// whole-file reference.
fn location_to_path(paths: &mut EntryPaths, loc: &str) -> Option<String> {
    let loc = loc.trim();
    let path = if let Some(rest) = loc.strip_prefix("file://") {
        let rest = rest.trim();
        if !matches!(rest.as_bytes(), [d, b':', b'/' | b'\\', ..] if d.is_ascii_alphabetic()) {
            return None;
        }
        rest
    } else {
        loc
    };
    paths.allows(Path::new(path)).then(|| path.to_owned())
}

/// Parse `index.txt` into `(guid, title)` pairs in file order.
///
/// Each line is `GUID:title`; the split is on the first `:` so a title may itself
/// contain colons. Blank lines are ignored.
fn parse_index(bytes: &[u8]) -> Vec<(String, String)> {
    let body = bytes.strip_prefix(UTF8_BOM).unwrap_or(bytes);
    let text = String::from_utf8_lossy(body);
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some((guid, title)) = line.split_once(':') {
            out.push((guid.trim().to_string(), title.trim().to_string()));
        }
    }
    out
}

/// Find the first occurrence of `needle` in `hay`, byte-for-byte.
fn find_subslice(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Wrap a `rusqlite` error as a [`LyraError::Io`] with a context message.
fn db_err(context: &str, e: &rusqlite::Error) -> LyraError {
    LyraError::Io(format!("playlist store ({context}): {e}"))
}

#[cfg(test)]
mod default_title_tests {
    use super::*;

    #[test]
    fn extra_default_copies_are_removed_and_one_default_remains() {
        let dir = std::env::temp_dir().join(format!("lyra-dedupe-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("p.sqlite");
        let _ = std::fs::remove_file(&db);
        let mut store = Playlists::open(&db).unwrap();
        let a = store.create(DEFAULT_PLAYLIST_TITLE, false).unwrap();
        store.create(DEFAULT_PLAYLIST_TITLE, false).unwrap();
        store.create("Default Playlist (2)", false).unwrap();
        store.create(IMPORTED_DEFAULT_TITLE, false).unwrap();
        let keep = store.create("hoai-test", false).unwrap();
        let mine = store.create("Default Playlist (live)", false).unwrap();
        let (id, _) = store.ensure_default().unwrap();
        assert_eq!(id, a);
        let ids: Vec<i64> = store.list().unwrap().into_iter().map(|p| p.id).collect();
        assert_eq!(ids, vec![a, keep, mine]);
        assert!(is_default_title("Default") && is_default_title(" default playlist "));
        assert!(!is_stray_default_copy("Default Playlist (live)"));
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem() -> Playlists {
        Playlists::open(Path::new(":memory:")).unwrap()
    }

    fn refs(paths: &[&str]) -> Vec<TrackRef> {
        paths.iter().map(|p| TrackRef::file(*p)).collect()
    }

    #[test]
    fn crud_and_current() {
        let mut pl = mem();
        let a = pl.create("A", false).unwrap();
        let b = pl.create("B", true).unwrap();
        let list = pl.list().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(pl.current().unwrap(), Some(b));
        assert!(list.iter().find(|p| p.id == b).unwrap().is_current);

        pl.rename(a, "A2").unwrap();
        assert_eq!(pl.list().unwrap()[0].title, "A2");

        pl.set_current(a).unwrap();
        assert_eq!(pl.current().unwrap(), Some(a));
        assert!(
            !pl.list()
                .unwrap()
                .iter()
                .find(|p| p.id == b)
                .unwrap()
                .is_current
        );

        pl.remove(b).unwrap();
        assert_eq!(pl.list().unwrap().len(), 1);
    }

    #[test]
    fn set_current_rejects_unknown() {
        let mut pl = mem();
        let err = pl.set_current(999).unwrap_err();
        assert!(matches!(err, LyraError::InvalidState(_)), "got {err:?}");
    }

    #[test]
    fn add_remove_reorder_items() {
        let mut pl = mem();
        let id = pl.create("P", false).unwrap();
        pl.add_items(id, &refs(&["a", "b", "c", "d"])).unwrap();
        assert_eq!(paths(&pl, id), ["a", "b", "c", "d"]);
        let [a, b, c, d] = row_ids(&pl, id)[..] else {
            panic!("four rows")
        };

        // Remove "b" and "d" by row id.
        assert_eq!(pl.remove_rows(id, &[b, d]).unwrap(), 2);
        assert_eq!(paths(&pl, id), ["a", "c"]);

        // Append more and move "a" to the end.
        pl.add_items(id, &refs(&["e"])).unwrap();
        assert_eq!(paths(&pl, id), ["a", "c", "e"]);
        assert!(pl.move_row(id, a, None).unwrap());
        assert_eq!(paths(&pl, id), ["c", "e", "a"]);
        let ids = row_ids(&pl, id);
        assert_eq!((ids[0], ids[2]), (c, a), "moved rows keep their ids");

        pl.clear(id).unwrap();
        assert_eq!(pl.item_count(id).unwrap(), 0);
    }

    #[test]
    fn edits_find_rows_by_id_and_ignore_missing_rows() {
        let mut pl = mem();
        let id = pl.create("P", false).unwrap();
        pl.add_items(id, &refs(&["a", "b", "c"])).unwrap();
        let [a, b, c] = row_ids(&pl, id)[..] else {
            panic!("three rows")
        };

        assert!(pl.move_row(id, c, Some(a)).unwrap());
        assert_eq!(paths(&pl, id), ["c", "a", "b"]);
        assert!(pl.set_row_loop(id, b, 5).unwrap());
        assert!(pl.sort_rows(id, &[b, a, c]).unwrap());
        assert_eq!(paths(&pl, id), ["b", "a", "c"]);
        assert_eq!(
            pl.rows(id).unwrap()[0].loop_count,
            5,
            "loop count follows its row"
        );

        // Rows that no longer exist leave the playlist unchanged.
        let gone = a + b + c + 100;
        assert_eq!(pl.remove_rows(id, &[gone]).unwrap(), 0);
        assert!(!pl.move_row(id, gone, None).unwrap());
        assert!(!pl.move_row(id, a, Some(gone)).unwrap());
        assert!(!pl.set_row_loop(id, gone, 3).unwrap());
        assert!(
            !pl.sort_rows(id, &[a, b]).unwrap(),
            "a stale sort is not applied"
        );
        assert!(!pl.sort_rows(id, &[a, a, b]).unwrap());
        assert!(!pl.sort_rows(id, &[a, b, gone]).unwrap());
        assert_eq!(paths(&pl, id), ["b", "a", "c"]);
        assert_eq!(row_ids(&pl, id), [b, a, c]);

        // A row of another playlist is not touched through this one.
        let other = pl.create("Q", false).unwrap();
        pl.add_items(other, &refs(&["x"])).unwrap();
        let x = row_ids(&pl, other)[0];
        assert_eq!(pl.remove_rows(id, &[x]).unwrap(), 0);
        assert!(!pl.move_row(id, x, None).unwrap());
        assert_eq!(paths(&pl, other), ["x"]);
    }

    #[test]
    fn row_ids_are_not_reused() {
        let mut pl = mem();
        let id = pl.create("P", false).unwrap();
        pl.add_items(id, &refs(&["a", "b"])).unwrap();
        let b = row_ids(&pl, id)[1];
        pl.remove_rows(id, &[b]).unwrap();
        pl.add_items(id, &refs(&["c"])).unwrap();
        assert!(
            !row_ids(&pl, id).contains(&b),
            "a removed row's id must not come back"
        );
    }

    /// The H-1 case: the list was read while a drive was present and is acted on
    /// after it disappeared. Rows stay in place, so the row the user saw is the row
    /// that is played or removed.
    #[cfg(windows)]
    #[test]
    fn rows_keep_their_place_when_a_drive_changes() {
        let mut store = mem();
        let id = store.create("usb", false).unwrap();
        let tracks = refs(&[r"Z:\a.flac", r"C:\b.flac", r"C:\c.flac"]);
        Playlists::insert_items(&store.conn, id, 0, &tracks).unwrap();
        let seen = store
            .rows_with(id, &mut EntryPaths::with_drive(b'Z', true))
            .unwrap();
        let unplugged = store
            .rows_with(id, &mut EntryPaths::with_drive(b'Z', false))
            .unwrap();

        let ids = |rows: &[PlaylistRow]| rows.iter().map(|r| r.item_id).collect::<Vec<_>>();
        assert_eq!(ids(&seen), ids(&unplugged));
        assert_eq!(
            seen.iter().map(|r| r.available).collect::<Vec<_>>(),
            [true; 3]
        );
        assert_eq!(
            unplugged.iter().map(|r| r.available).collect::<Vec<_>>(),
            [false, true, true]
        );
        let queue: Vec<_> = unplugged.iter().filter(|r| r.available).collect();
        let picked = queue.iter().find(|r| r.item_id == seen[1].item_id).unwrap();
        assert_eq!(
            picked.track.path, r"C:\b.flac",
            "play-at plays the row the user saw"
        );

        assert_eq!(store.remove_rows(id, &[seen[1].item_id]).unwrap(), 1);
        assert_eq!(paths(&store, id), [r"Z:\a.flac", r"C:\c.flac"]);
    }

    #[test]
    fn old_databases_get_row_ids_in_playlist_order() {
        let dir = tmp_dir("row_id_migration");
        let db = dir.join("old.sqlite");
        let _ = std::fs::remove_file(&db);
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
                     is_current INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL);
                 CREATE TABLE playlist_items (playlist_id INTEGER NOT NULL, position INTEGER NOT NULL,
                     path TEXT NOT NULL, subtrack INTEGER, loop_count INTEGER NOT NULL DEFAULT 1,
                     PRIMARY KEY (playlist_id, position),
                     FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE);
                 INSERT INTO playlists VALUES (1, 'old', 1, 0);
                 INSERT INTO playlist_items VALUES (1, 2, 'c.flac', NULL, 1);
                 INSERT INTO playlist_items VALUES (1, 0, 'a.flac', 3, 7);
                 INSERT INTO playlist_items VALUES (1, 1, 'b.flac', NULL, 1);",
            )
            .unwrap();
        }
        let first = {
            let store = Playlists::open(&db).unwrap();
            let rows = store.rows(1).unwrap();
            let got: Vec<_> = rows
                .iter()
                .map(|r| (r.track.path.as_str(), r.track.subtrack, r.loop_count))
                .collect();
            assert_eq!(
                got,
                [
                    ("a.flac", Some(3), 7),
                    ("b.flac", None, 1),
                    ("c.flac", None, 1)
                ]
            );
            let ids: Vec<i64> = rows.iter().map(|r| r.item_id).collect();
            assert_eq!(
                ids.iter().collect::<std::collections::HashSet<_>>().len(),
                3
            );
            ids
        };
        let again = Playlists::open(&db).unwrap();
        assert_eq!(row_ids(&again, 1), first, "ids survive a reopen");
        drop(again);

        // A row whose playlist no longer exists cannot block the migration (it was
        // never shown, and it would break the foreign key in the new table).
        let orphan_db = dir.join("orphan.sqlite");
        let _ = std::fs::remove_file(&orphan_db);
        {
            let conn = Connection::open(&orphan_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
                     is_current INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL);
                 CREATE TABLE playlist_items (playlist_id INTEGER NOT NULL, position INTEGER NOT NULL,
                     path TEXT NOT NULL, subtrack INTEGER, loop_count INTEGER NOT NULL DEFAULT 1,
                     PRIMARY KEY (playlist_id, position));
                 INSERT INTO playlists VALUES (1, 'kept', 0, 0);
                 INSERT INTO playlist_items VALUES (1, 0, 'a.flac', NULL, 1);
                 INSERT INTO playlist_items VALUES (9, 0, 'orphan.flac', NULL, 1);",
            )
            .unwrap();
        }
        let migrated = Playlists::open(&orphan_db).expect("an orphan row must not block opening");
        assert_eq!(paths(&migrated, 1), ["a.flac"]);
        drop(migrated);

        let mut again = Playlists::open(&db).unwrap();
        again.remove(1).unwrap();
        assert_eq!(
            again.item_count(1).unwrap(),
            0,
            "items still follow their playlist"
        );
        drop(again);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn oldest_databases_gain_loop_counts_then_row_ids() {
        let dir = tmp_dir("loop_count_migration");
        let db = dir.join("oldest.sqlite");
        let _ = std::fs::remove_file(&db);
        {
            // The first schema: no loop_count, no item_id.
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
                     is_current INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL);
                 CREATE TABLE playlist_items (playlist_id INTEGER NOT NULL, position INTEGER NOT NULL,
                     path TEXT NOT NULL, subtrack INTEGER, PRIMARY KEY (playlist_id, position));
                 INSERT INTO playlists VALUES (1, 'first', 0, 0);
                 INSERT INTO playlist_items VALUES (1, 1, 'b.flac', NULL);
                 INSERT INTO playlist_items VALUES (1, 0, 'a.flac', 2);",
            )
            .unwrap();
        }
        let store = Playlists::open(&db).unwrap();
        let got: Vec<_> = store
            .rows(1)
            .unwrap()
            .iter()
            .map(|r| (r.track.path.clone(), r.track.subtrack, r.loop_count))
            .collect();
        assert_eq!(
            got,
            [
                ("a.flac".to_string(), Some(2), 1),
                ("b.flac".to_string(), None, 1)
            ]
        );
        assert!(
            store.has_item_column("loop_count").unwrap()
                && store.has_item_column("item_id").unwrap()
        );
        drop(store);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn subtrack_round_trips_in_store() {
        let mut pl = mem();
        let id = pl.create("P", false).unwrap();
        pl.add_items(
            id,
            &[
                TrackRef {
                    path: "album.flac".into(),
                    subtrack: Some(2),
                },
                TrackRef::file("single.flac"),
            ],
        )
        .unwrap();
        let items = pl.items(id).unwrap();
        assert_eq!(items[0].subtrack, Some(2));
        assert_eq!(items[1].subtrack, None);
    }

    #[test]
    fn ensure_default_is_idempotent_and_clear_empties() {
        let mut pl = mem();
        let (id1, count1) = pl.ensure_default().unwrap();
        assert_eq!(count1, 0);
        pl.add_items(id1, &refs(&["x", "y"])).unwrap();

        let (id2, count2) = pl.ensure_default().unwrap();
        assert_eq!(id2, id1, "ensure_default must not duplicate");
        assert_eq!(count2, 2);
        // Only one Default Playlist exists.
        let defaults = pl
            .list()
            .unwrap()
            .into_iter()
            .filter(|p| p.title == DEFAULT_PLAYLIST_TITLE)
            .count();
        assert_eq!(defaults, 1);

        pl.clear(id1).unwrap();
        assert_eq!(pl.ensure_default().unwrap().1, 0);
    }

    #[test]
    fn failed_import_rolls_back_playlist_and_partial_items() {
        let mut store = mem();
        store
            .conn
            .execute_batch(
                "CREATE TRIGGER fail_second BEFORE INSERT ON playlist_items WHEN NEW.position = 1
             BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;",
            )
            .unwrap();
        assert!(store.store_import("album", refs(&["a", "b"]), 0).is_err());
        assert!(store.list().unwrap().is_empty());
    }

    #[test]
    fn populated_default_copies_survive_listing_and_repair() {
        let mut store = mem();
        let (first, _) = store.ensure_default().unwrap();
        let tracks = vec![TrackRef::file("keep.flac")];
        for title in [
            DEFAULT_PLAYLIST_TITLE,
            "Default Playlist (2)",
            IMPORTED_DEFAULT_TITLE,
        ] {
            let id = store.create(title, false).unwrap();
            store.add_items(id, &tracks).unwrap();
            assert_eq!(store.ensure_default().unwrap().0, first);
            assert!(store.list().unwrap().iter().any(|p| p.id == id));
            assert_eq!(store.items(id).unwrap(), tracks);
        }
    }

    #[test]
    fn remove_playlist_cascades_items() {
        let mut pl = mem();
        let id = pl.create("P", false).unwrap();
        pl.add_items(id, &refs(&["a", "b"])).unwrap();
        pl.remove(id).unwrap();
        // The items table no longer has rows for the removed playlist.
        assert_eq!(pl.item_count(id).unwrap(), 0);
    }

    /// Build a `.fplite` byte blob: optional BOM + `file://`/raw lines (LF).
    fn fplite_bytes(with_bom: bool, lines: &[&str]) -> Vec<u8> {
        let mut v = Vec::new();
        if with_bom {
            v.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        }
        for l in lines {
            v.extend_from_slice(l.as_bytes());
            v.push(b'\n');
        }
        v
    }

    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("lyra_{tag}_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn fplite_imports_in_order_and_strips_file_scheme() {
        let dir = tmp_dir("fplite_order");
        let path = dir.join("playlist-ABC.fplite");
        // Non-ASCII path (mirrors the real profile) plus a bare file:// (skipped)
        // and a stream URL (skipped).
        let bytes = fplite_bytes(
            true,
            &[
                "file://C:\\Users\\LENOVO\\Downloads\\Saint-Saëns Mélodie.mp3",
                "file://C:\\Music\\two.flac",
                "file://",
                "http://radio.example/stream",
            ],
        );
        std::fs::write(&path, &bytes).unwrap();

        let mut pl = mem();
        let summary = pl.import_fplite_report(&path).unwrap();
        assert_eq!(summary.imported, 2);
        assert_eq!(summary.skipped, 2);

        let got = paths(&pl, summary.playlist_id);
        assert_eq!(
            got,
            vec![
                "C:\\Users\\LENOVO\\Downloads\\Saint-Saëns Mélodie.mp3".to_string(),
                "C:\\Music\\two.flac".to_string(),
            ]
        );
        // Named after the file stem.
        assert_eq!(pl.list().unwrap()[0].title, "playlist-ABC");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn fplite_sqlite_magic_is_reported_not_guessed() {
        let dir = tmp_dir("fplite_sqlite");
        let path = dir.join("playlist-SQL.fplite");
        std::fs::write(&path, b"SQLite format 3\0rest-of-header").unwrap();
        let mut pl = mem();
        let err = pl.import_fplite(&path).unwrap_err();
        assert!(
            matches!(err, LyraError::UnsupportedFormat(_)),
            "got {err:?}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn fpl_binary_best_effort_scans_embedded_paths() {
        // Classic .fpl blob: header junk, two valid file:// paths separated by NUL
        // records, a file:// followed by invalid UTF-8 (skipped), then trailing junk.
        let mut blob: Vec<u8> = Vec::new();
        blob.extend_from_slice(&[0x01, 0x02, 0x00, 0x00]);
        blob.extend_from_slice(b"file://C:\\Music\\a.flac");
        blob.push(0x00);
        blob.extend_from_slice(b"file://C:\\Music\\b.flac");
        blob.push(0x00);
        blob.extend_from_slice(b"file://");
        blob.extend_from_slice(&[0xFF, 0xFE]); // invalid UTF-8 after the scheme
        blob.push(0x00);
        blob.extend_from_slice(&[0x10, 0x11]);

        let dir = tmp_dir("fpl_bin");
        let path = dir.join("legacy.fpl");
        std::fs::write(&path, &blob).unwrap();

        let mut pl = mem();
        let summary = pl.import_fpl_report(&path).unwrap();
        assert_eq!(summary.imported, 2);
        assert_eq!(summary.skipped, 1);
        assert_eq!(
            paths(&pl, summary.playlist_id),
            vec![
                "C:\\Music\\a.flac".to_string(),
                "C:\\Music\\b.flac".to_string()
            ]
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn import_foobar_playlist_dispatches_by_extension() {
        let mut pl = mem();
        let err = pl.import_foobar_playlist(Path::new("x.txt")).unwrap_err();
        assert!(
            matches!(err, LyraError::UnsupportedFormat(_)),
            "got {err:?}"
        );
    }

    #[test]
    fn migrate_reads_index_order_and_reports_missing() {
        let profile = tmp_dir("fb2k_profile");
        let dir = profile.join("playlists-v2.0");
        std::fs::create_dir_all(&dir).unwrap();
        // Two playlists in index order; the second file is intentionally absent.
        std::fs::write(
            dir.join("index.txt"),
            "GUID-1:Default Playlist\nGUID-2:hoai-test\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("playlist-GUID-1.fplite"),
            fplite_bytes(true, &["file://C:\\one.flac", "file://C:\\two.flac"]),
        )
        .unwrap();

        let mut pl = mem();
        let report = pl.migrate_foobar_playlists(&profile).unwrap();
        assert_eq!(report.len(), 2);
        // foobar2000's scratch playlist is imported under a distinct title so it
        // never duplicates Lyra's own "Default Playlist".
        assert_eq!(report[0].0, IMPORTED_DEFAULT_TITLE);
        let s = report[0].1.as_ref().unwrap();
        assert_eq!(s.imported, 2);
        assert_eq!(pl.list().unwrap()[0].title, IMPORTED_DEFAULT_TITLE);
        // Second playlist's file is missing: reported as an error, not guessed.
        assert_eq!(report[1].0, "hoai-test");
        assert!(report[1].1.is_err());

        std::fs::remove_dir_all(&profile).ok();
    }

    #[test]
    fn index_parse_splits_on_first_colon() {
        let got = parse_index(b"\xEF\xBB\xBFABC-123:Title: With Colon\n\nDEF:Plain\n");
        assert_eq!(
            got,
            vec![
                ("ABC-123".to_string(), "Title: With Colon".to_string()),
                ("DEF".to_string(), "Plain".to_string()),
            ]
        );
    }

    #[test]
    fn entry_paths_m3u_keeps_local_files_in_order() {
        let text = r#"one.flac
\\example.invalid\share\two.flac
//example.invalid/share/three.flac
\/example.invalid/share/four.flac
\\?\UNC\example.invalid\share\five.flac
\\.\pipe\test
\\?\GLOBALROOT\Device\test
file://example.invalid/share/six.flac
https://example.invalid/seven.flac
C:\Music\eight.flac"#;
        let base = Path::new(r"C:\Music");
        let items = parse_m3u(text.as_bytes(), Some(base));
        assert_eq!(items.len(), 2);
        assert_eq!(Path::new(&items[0].path), base.join("one.flac"));
        assert_eq!(items[1].path, r"C:\Music\eight.flac");
        assert!(parse_m3u(b"song.flac", Some(Path::new(r"\\example.invalid\share"))).is_empty());
    }

    #[test]
    fn entry_paths_foobar_imports_count_skips() {
        let bytes = b"file://C:\\Music\\one.flac\nfile://\\\\example.invalid\\share\\two.flac\nfile://example.invalid/share/three.flac\n";
        for (items, skipped) in [parse_fplite_text(bytes), scan_fpl_locations(bytes)] {
            assert_eq!(skipped, 2);
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].path, r"C:\Music\one.flac");
        }
    }

    #[test]
    fn entry_paths_saved_network_rows_stay_listed_but_unavailable() {
        let mut store = mem();
        let id = store.create("saved", false).unwrap();
        let rows = refs(&[
            "one.flac",
            r"\\example.invalid\share\two.flac",
            "three.flac",
        ]);
        Playlists::insert_items(&store.conn, id, 0, &rows).unwrap();
        let listed = store.rows(id).unwrap();
        assert_eq!(
            listed.iter().map(|r| r.available).collect::<Vec<_>>(),
            [true, false, true]
        );
        assert_eq!(store.item_count(id).unwrap(), 3);
        let [one, two, three] = row_ids(&store, id)[..] else {
            panic!("three rows")
        };
        assert!(store.set_row_loop(id, three, 4).unwrap());
        assert!(store.move_row(id, three, Some(one)).unwrap());
        assert_eq!(
            paths(&store, id),
            ["three.flac", "one.flac", rows[1].path.as_str()]
        );
        assert!(store.sort_rows(id, &[one, two, three]).unwrap());
        assert_eq!(store.remove_rows(id, &[one]).unwrap(), 1);
        assert_eq!(paths(&store, id), [rows[1].path.as_str(), "three.flac"]);
        assert_eq!(store.rows(id).unwrap()[1].loop_count, 4);
        assert!(store.add_items(id, &rows).is_err());
        assert_eq!(store.item_count(id).unwrap(), 2);
    }

    #[test]
    fn m3u_parse_resolves_relative_and_skips_comments() {
        let m3u = b"#EXTM3U\n#EXTINF:123,Artist - Title\nsong.flac\n\nC:\\abs\\track.flac\n";
        let base = Path::new("C:\\music\\album");
        let items = parse_m3u(m3u, base.parent());
        // base.parent() of "C:\music\album" is "C:\music"
        assert_eq!(items.len(), 2);
        assert!(items[0].path.ends_with("song.flac"));
        assert!(items[0].path.contains("music"));
        assert_eq!(items[1].path, "C:\\abs\\track.flac");
    }

    #[test]
    fn m3u_round_trip_preserves_order() {
        let dir = std::env::temp_dir().join(format!("lyra_m3u_rt_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let m3u_path = dir.join("list.m3u8");

        // Use absolute paths so resolution is a no-op and the round trip is exact.
        let p1 = dir.join("one.flac");
        let p2 = dir.join("two.flac");
        let originals = vec![
            TrackRef::file(p1.to_string_lossy().into_owned()),
            TrackRef::file(p2.to_string_lossy().into_owned()),
        ];

        let mut src = mem();
        let sid = src.create("src", false).unwrap();
        src.add_items(sid, &originals).unwrap();
        src.export_m3u(sid, &m3u_path).unwrap();

        // Import into a fresh database.
        let mut dst = mem();
        let did = dst.import_m3u(&m3u_path).unwrap();
        let imported = dst.items(did).unwrap();

        let want: Vec<&str> = originals.iter().map(|t| t.path.as_str()).collect();
        let got: Vec<&str> = imported.iter().map(|t| t.path.as_str()).collect();
        assert_eq!(got, want);
        // The imported playlist is named after the file stem.
        assert_eq!(dst.list().unwrap()[0].title, "list");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn items_persist_across_reopen() {
        // Add tracks, drop the store (closes the connection), re-open the SAME file:
        // the tracks must still be there (the user adds tracks, restarts the app, and
        // the playlist is unchanged). Guards against a data-loss regression (R20/hw-002
        // flagged the symptom; this proves the store layer persists).
        let dir = std::env::temp_dir().join(format!("lyra_persist_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("playlists.sqlite");

        let id = {
            let mut pl = Playlists::open(&db).unwrap();
            let id = pl.create("Default Playlist", false).unwrap();
            pl.add_items(id, &refs(&["a.flac", "b.flac", "c.flac"]))
                .unwrap();
            assert_eq!(pl.items(id).unwrap().len(), 3);
            id
        }; // store dropped here → connection closed

        let pl2 = Playlists::open(&db).unwrap();
        assert_eq!(
            pl2.list().unwrap().len(),
            1,
            "the playlist survives a reopen"
        );
        assert_eq!(
            pl2.items(id)
                .unwrap()
                .iter()
                .map(|t| t.path.clone())
                .collect::<Vec<_>>(),
            ["a.flac", "b.flac", "c.flac"],
            "the added tracks survive a reopen (no data loss on restart)"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    fn loops(pl: &Playlists, id: i64) -> Vec<(String, u32)> {
        pl.rows(id)
            .unwrap()
            .into_iter()
            .map(|r| (r.track.path, r.loop_count))
            .collect()
    }

    #[test]
    fn item_loops_persist_and_follow_reorder_and_remove() {
        let mut pl = mem();
        let id = pl.create("Loop Test", false).unwrap();
        pl.add_items(id, &refs(&["a.flac", "b.flac", "c.flac"]))
            .unwrap();
        let [a, b, c] = row_ids(&pl, id)[..] else {
            panic!("three rows")
        };
        pl.set_row_loop(id, c, 4).unwrap();
        pl.set_row_loop(id, a, 200).unwrap(); // clamped to 99
        pl.set_row_loop(id, b, 0).unwrap(); // clamped to 1

        let got: Vec<u32> = loops(&pl, id).into_iter().map(|(_, l)| l).collect();
        assert_eq!(got, [99, 1, 4]);

        pl.move_row(id, c, Some(a)).unwrap(); // c (4) moves to the top
        pl.remove_rows(id, &[b]).unwrap(); // b (1) dropped
        assert_eq!(
            loops(&pl, id),
            [("c.flac".to_string(), 4), ("a.flac".to_string(), 99)]
        );
    }

    #[test]
    fn sort_rows_preserves_loops() {
        let mut pl = mem();
        let id = pl.create("Sort Test", false).unwrap();
        pl.add_items(id, &refs(&["a.flac", "b.flac", "c.flac"]))
            .unwrap();
        let [a, b, c] = row_ids(&pl, id)[..] else {
            panic!("three rows")
        };
        pl.set_row_loop(id, a, 2).unwrap();
        pl.set_row_loop(id, c, 5).unwrap();

        assert!(pl.sort_rows(id, &[c, a, b]).unwrap());
        assert_eq!(
            loops(&pl, id),
            [
                ("c.flac".to_string(), 5),
                ("a.flac".to_string(), 2),
                ("b.flac".to_string(), 1),
            ]
        );
    }

    fn paths(pl: &Playlists, id: i64) -> Vec<String> {
        pl.items(id).unwrap().into_iter().map(|t| t.path).collect()
    }

    fn row_ids(pl: &Playlists, id: i64) -> Vec<i64> {
        pl.rows(id)
            .unwrap()
            .into_iter()
            .map(|r| r.item_id)
            .collect()
    }

    #[test]
    fn foobar_dispatch_imports_both_formats_and_unreadable_files_are_io_errors() {
        let dir = tmp_dir("fb_dispatch");
        let mut pl = mem();

        let lite = dir.join("Road Trip.FPLITE");
        std::fs::write(
            &lite,
            "file://C:\\Music\\a.flac\nfile://C:\\Music\\b.flac\n",
        )
        .unwrap();
        let id = pl.import_foobar_playlist(&lite).unwrap();
        assert_eq!(paths(&pl, id), ["C:\\Music\\a.flac", "C:\\Music\\b.flac"]);

        let mut blob = vec![0x01, 0x00];
        blob.extend_from_slice(b"file://C:\\Music\\c.flac");
        blob.push(0x00);
        let fpl = dir.join("old.fpl");
        std::fs::write(&fpl, &blob).unwrap();
        let id = pl.import_foobar_playlist(&fpl).unwrap();
        assert_eq!(paths(&pl, id), ["C:\\Music\\c.flac"]);
        let titles: Vec<String> = pl.list().unwrap().into_iter().map(|p| p.title).collect();
        assert!(titles.contains(&"old".to_string()), "{titles:?}");

        let io = |r: Result<i64>, what: &str| match r {
            Err(LyraError::Io(m)) => assert!(m.contains(what), "{m}"),
            other => panic!("expected an Io error for {what}, got {other:?}"),
        };
        io(pl.import_m3u(&dir.join("missing.m3u")), "reading m3u");
        io(
            pl.import_foobar_playlist(&dir.join("missing.fplite")),
            "reading fplite",
        );
        io(
            pl.import_foobar_playlist(&dir.join("missing.fpl")),
            "reading fpl",
        );
        // Writing over a directory fails with an Io error, not a panic.
        let err = pl.export_m3u(id, &dir).unwrap_err();
        assert!(
            matches!(&err, LyraError::Io(m) if m.contains("writing m3u")),
            "{err:?}"
        );
        // A profile without playlists-v2.0\index.txt is an Io error.
        assert!(matches!(
            pl.migrate_foobar_playlists(&dir.join("no-profile")),
            Err(LyraError::Io(_))
        ));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Opt-in: migrate the real foobar2000-v2 profile (read-only).
    ///
    /// Ignored by default because the profile may be absent or locked in CI. Run
    /// with `cargo test -p lyra-library -- --ignored --nocapture`; set
    /// `LYRA_FB2K_PROFILE` to override the default `%APPDATA%\foobar2000-v2` path.
    /// Prints each playlist's title, imported/skipped counts and first items so QA
    /// can compare them with Beefweb.
    #[test]
    #[ignore = "reads the real foobar2000 profile; opt-in"]
    fn migrate_real_profile_opt_in() {
        let profile = std::env::var_os("LYRA_FB2K_PROFILE")
            .map(std::path::PathBuf::from)
            .or_else(|| std::env::var_os("APPDATA").map(|a| Path::new(&a).join("foobar2000-v2")))
            .expect("no profile path");
        eprintln!("migrating {}", profile.display());
        let mut pl = mem();
        let report = pl.migrate_foobar_playlists(&profile).expect("migrate");
        for (title, result) in &report {
            match result {
                Ok(s) => {
                    eprintln!(
                        "OK   {title:?}: {} imported, {} skipped",
                        s.imported, s.skipped
                    );
                    for item in pl.items(s.playlist_id).unwrap().iter().take(3) {
                        eprintln!("       - {}", item.path);
                    }
                }
                Err(e) => eprintln!("FAIL {title:?}: {e}"),
            }
        }
    }
}

/// Database failures are reported as `Io` errors that name the operation, never a
/// panic. Failures are injected through the store's own connection: dropped tables,
/// triggers that refuse writes, an already-open transaction, wrongly typed values,
/// a file that is not a database, and an old schema whose items table is a view.
#[cfg(test)]
mod db_error_tests {
    use super::*;

    fn io_msg<T: std::fmt::Debug>(r: Result<T>) -> String {
        match r {
            Err(LyraError::Io(m)) => m,
            other => panic!("expected an Io error, got {other:?}"),
        }
    }

    fn named(msg: &str, ctx: &str) {
        assert!(
            msg.contains(&format!("playlist store ({ctx})")),
            "{ctx}: {msg}"
        );
    }

    fn store_with_rows() -> (Playlists, i64, Vec<i64>) {
        let mut s = Playlists::open(Path::new(":memory:")).unwrap();
        let id = s.create("P", false).unwrap();
        s.add_items(
            id,
            &[
                TrackRef::file(r"C:\m\a.flac"),
                TrackRef::file(r"C:\m\b.flac"),
                TrackRef::file(r"C:\m\c.flac"),
            ],
        )
        .unwrap();
        let ids = s.rows(id).unwrap().iter().map(|r| r.item_id).collect();
        (s, id, ids)
    }

    #[test]
    fn missing_tables_fail_every_query_with_its_operation_name() {
        let (mut s, id, ids) = store_with_rows();
        s.conn
            .execute_batch("DROP TABLE playlist_items; DROP TABLE playlists;")
            .unwrap();
        named(&io_msg(s.list()), "list playlists");
        named(&io_msg(s.create("Q", false)), "create playlist");
        named(&io_msg(s.remove(id)), "remove playlist");
        named(&io_msg(s.rename(id, "R")), "rename playlist");
        named(&io_msg(s.current()), "current playlist");
        named(&io_msg(s.dedupe_default_titles()), "dedupe default");
        named(&io_msg(s.ensure_default()), "dedupe default");
        named(&io_msg(s.items(id)), "read items");
        named(&io_msg(s.set_row_loop(id, ids[0], 2)), "set item loop");
        named(&io_msg(s.item_count(id)), "count items");
        named(
            &io_msg(s.add_items(id, &[TrackRef::file(r"C:\m\d.flac")])),
            "add items",
        );
        named(&io_msg(s.clear(id)), "clear playlist");
    }

    #[test]
    fn refused_writes_and_an_open_transaction_are_reported_not_applied() {
        let (mut s, id, ids) = store_with_rows();
        // A transaction already open on the connection: every write path that starts
        // its own transaction fails up front and leaves the rows as they were.
        s.conn.execute_batch("BEGIN").unwrap();
        named(&io_msg(s.set_current(id)), "set current");
        named(
            &io_msg(s.add_items(id, &[TrackRef::file(r"C:\m\d.flac")])),
            "add items",
        );
        named(&io_msg(s.remove_rows(id, &[ids[0]])), "rewrite items");
        s.conn.execute_batch("ROLLBACK").unwrap();
        assert_eq!(s.item_count(id).unwrap(), 3);

        // Triggers that refuse writes.
        s.conn
            .execute_batch(
                "CREATE TRIGGER no_flag BEFORE UPDATE ON playlists BEGIN SELECT RAISE(ABORT, 'refused'); END;
                 CREATE TRIGGER no_del BEFORE DELETE ON playlist_items BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            )
            .unwrap();
        named(&io_msg(s.set_current(id)), "set current");
        assert_eq!(s.current().unwrap(), None);
        named(&io_msg(s.move_row(id, ids[0], None)), "rewrite items");
        s.conn
            .execute_batch(
                "DROP TRIGGER no_del;
                 CREATE TRIGGER no_add BEFORE INSERT ON playlist_items BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            )
            .unwrap();
        named(
            &io_msg(s.sort_rows(id, &[ids[2], ids[1], ids[0]])),
            "rewrite items",
        );
        named(
            &io_msg(s.add_items(id, &[TrackRef::file(r"C:\m\d.flac")])),
            "add items",
        );
        // The failed rewrite rolled back: order and count are unchanged.
        let now: Vec<i64> = s.rows(id).unwrap().iter().map(|r| r.item_id).collect();
        assert_eq!(now, ids);

        // An empty stray default copy that cannot be deleted.
        s.conn
            .execute_batch(
                "DROP TRIGGER no_flag;
                 INSERT INTO playlists (title, is_current, position) VALUES ('Default Playlist', 0, 5), ('Default Playlist', 0, 6);
                 CREATE TRIGGER no_drop BEFORE DELETE ON playlists BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            )
            .unwrap();
        named(&io_msg(s.dedupe_default_titles()), "dedupe default");
    }

    #[test]
    fn wrongly_typed_values_fail_the_read_instead_of_panicking() {
        let (s, id, _) = store_with_rows();
        s.conn
            .execute_batch(
                "UPDATE playlists SET title = x'00ff';
                 UPDATE playlist_items SET path = x'00ff';",
            )
            .unwrap();
        named(&io_msg(s.list()), "list playlists");
        named(&io_msg(s.items(id)), "read items");
        let mut s = s;
        named(&io_msg(s.dedupe_default_titles()), "dedupe default");
    }

    #[test]
    fn a_file_that_is_not_a_database_and_an_unmigratable_schema_fail_to_open() {
        let dir = std::env::temp_dir().join(format!("lyra-pl-dberr-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let junk = dir.join("junk.sqlite");
        std::fs::write(&junk, vec![b'x'; 4096]).unwrap();
        match Playlists::open(&junk) {
            Err(LyraError::Io(m)) => named(&m, "create schema"),
            Err(e) => panic!("expected an Io error, got {e:?}"),
            Ok(_) => panic!("a non-database file must not open"),
        }

        // An old store whose items "table" is a view: neither migration can alter it.
        let view = |name: &str, cols: &str| {
            let p = dir.join(name);
            let c = Connection::open(&p).unwrap();
            c.execute_batch(&format!(
                "CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
                     is_current INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL);
                 CREATE VIEW playlist_items AS SELECT {cols};"
            ))
            .unwrap();
            drop(c);
            p
        };
        let no_loop = view(
            "no_loop.sqlite",
            "1 AS playlist_id, 0 AS position, 'C:\\a.flac' AS path, NULL AS subtrack",
        );
        match Playlists::open(&no_loop) {
            Err(LyraError::Io(m)) => named(&m, "migrate loop_count"),
            other => panic!("expected an Io error, got {:?}", other.err()),
        }
        let no_ids = view(
            "no_ids.sqlite",
            "1 AS playlist_id, 0 AS position, 'C:\\a.flac' AS path, NULL AS subtrack, 1 AS loop_count",
        );
        match Playlists::open(&no_ids) {
            Err(LyraError::Io(m)) => named(&m, "migrate item_id"),
            other => panic!("expected an Io error, got {:?}", other.err()),
        }
        // The failed migration rolled back: the old view is still there.
        let c = Connection::open(&no_ids).unwrap();
        let kind: String = c
            .query_row(
                "SELECT type FROM sqlite_master WHERE name = 'playlist_items'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kind, "view");
        drop(c);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn moves_onto_themselves_or_into_place_change_nothing() {
        let (mut s, id, ids) = store_with_rows();
        // Any rewrite would now fail (it deletes the rows first), so these calls
        // succeed only because they do not rewrite.
        s.conn
            .execute_batch(
                "CREATE TRIGGER no_del BEFORE DELETE ON playlist_items BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            )
            .unwrap();
        assert!(!s.move_row(id, ids[1], Some(ids[1])).unwrap());
        // Moving the first row in front of the second keeps the order: no rewrite.
        assert!(s.move_row(id, ids[0], Some(ids[1])).unwrap());
        // A real move does rewrite, and is refused here: proof the trigger bites.
        assert!(s.move_row(id, ids[0], None).is_err());
        let now: Vec<i64> = s.rows(id).unwrap().iter().map(|r| r.item_id).collect();
        assert_eq!(now, ids);
    }

    #[test]
    fn blank_lines_and_index_lines_without_a_colon_are_skipped() {
        let (items, skipped) =
            parse_fplite_text(b"file://C:\\m\\a.flac\n\n  \nfile://C:\\m\\b.flac\n");
        assert_eq!(items.len(), 2);
        assert_eq!(skipped, 0);
        let index = parse_index(b"guid-1:First: with colon\nno colon here\n\nguid-2:Second\n");
        assert_eq!(
            index,
            vec![
                ("guid-1".to_string(), "First: with colon".to_string()),
                ("guid-2".to_string(), "Second".to_string()),
            ]
        );
    }
}
