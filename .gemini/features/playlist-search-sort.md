# Flow: Playlist Management, Search & Persisted Sort

## Key Files
- UI & hooks: `src/features/playlist/{PlaylistPanel.tsx,playlistFilter.ts,usePlaylistManager.ts,playlist.css,index.ts}`
- Backend persistence: `crates/lyra-library/src/playlists.rs`, `src-tauri/src/library.rs`
- Playback queue sync: `src/entities/playback/{useNativePlaylists.ts,NativeBackend.ts}`

## Features & Behavior
1. **Default Playlist lifecycle (`usePlaylistManager.ts`):**
   - Controlled by `default_touched_get` / `default_touched_set` stored in `settings.json` (`LYRA_CONFIG_DIR`-isolated).
   - A scratch Default Playlist is only cleared when `touched === false`; missing/corrupt settings initialize safely without wiping tracks.
   - `Open file…` (`openPaths`) and `Add files…` (`addPaths`) use `playlists_add`, returning `{ firstRowId, added }` so already-present tracks jump to their existing row without creating duplicates (`dedup_new_items`).
2. **Forgiving Search (`playlistFilter.ts`):**
   - Filters visible tracks in real time by `title`, `artist`, or `album` (`trackMatchesQuery`).
   - `normalizeSearchText` performs Unicode NFD decomposition, strips combining diacritics, folds `đ`/`Đ` → `d`, and ignores case and whitespace differences (so `"first love"` matches `"FirstLove"`, and accented Vietnamese/Unicode titles match plain queries).
3. **Persisted Sort (`playlists_reorder_list`):**
   - Dropdown options (`PLAYLIST_SORT_OPTIONS`): `Title · A–Z / Z–A`, `Artist · A–Z / Z–A`, `Duration · Short / Long` (with natural numeric collation via `Intl.Collator`).
   - Sorting turns the index permutation `order: number[]` from `backend.sortItems(order)` into row ids from the list on screen → `playlists_reorder_list { rowIds }` → `Playlists::sort_rows` in SQLite (preserving each track's `loop_count`; a stale order that does not name every row exactly once is not applied) and pushes `SyncQueueOrder` so playback never glitches or loses position.
   - Search active-filtering disables drag-to-reorder and sort-permutation drift cleanly by mapping indices safely.
4. **M3U Import / Export & Track Reveal:**
   - Native mode imports `.m3u` / `.m3u8` via `playlists_import_m3u` (and exports via `playlists_export_m3u` with toast error reporting on failure).
   - `showDownloadedInLibrary(path)` navigates back to Playlists, selects Default Playlist, selects the matching row, and scrolls it into view.
