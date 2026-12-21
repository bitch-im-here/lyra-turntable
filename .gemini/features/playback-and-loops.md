# Flow: Playback Pipeline & Per-Track Loops

## Key Files
- Frontend contracts & backend hook: `src/entities/playback/{types.ts,nativeMappers.ts,useNativePlaylists.ts,NativeBackend.ts,FoobarBackend.ts}`
- Tauri IPC seam: `src-tauri/src/engine/{mod.rs,events.rs,devices.rs}`
- Core Rust queue & transport state: `crates/lyra-core/src/{command.rs,event.rs}`, `crates/lyra-engine/src/control.rs`
- SQLite loop persistence: `crates/lyra-library/src/playlists.rs`, `src-tauri/src/library.rs`

## Playback Sequence
1. **Queue load without tag reads:** Rows are named by their stable `rowId` (SQLite `item_id`), taken from the list on screen at the click; never by position. When double-clicking a track or calling `playRowIn(id, rowId)`, `useNativePlaylists.queueSpecOf(id)` invokes `playlists_queue` (one store read: `{ rowIds, paths, loops }` of the *available* rows; never opening audio files) and finds the row's queue index. An unavailable row (drive missing, network location) is skipped to the next available row; a row that no longer exists plays nothing and the list reloads. `NativeBackend` keeps `queueRows` parallel to the engine queue and tracks the playing row by id, then calls:
   - `setQueue` → `EngineCommand::SetQueue`
   - `setQueueLoops` → `EngineCommand::SetQueueLoops`
   - `playAt` → `EngineCommand::PlayAtPlaylistRow` (maps playlist row to expanded `.cue` subtrack index via `playlist_rows` in `Control`).
2. **Engine events:** `src-tauri/src/engine/mod.rs` forwards `EngineEvent` from `lyra_engine::Engine` onto Tauri event channel `engine://event` as camelCase `EnginePayload` variants (`state`, `position`, `track`, `format`, `meter`, `loopPass`, `deviceFallback`, `deviceLost`, `deviceReturned`, `deviceOpened`, `error`).
3. **Active playlist edits:**
   - Adding/removing/clearing items triggers `syncQueue` in `NativeBackend.ts`, sending `UiCommand::UpdateQueue` (`EngineCommand::UpdateQueue`) so uninterrupted playback keeps running if the playing track remains in the queue.
   - Drag/sort reordering updates SQLite (`playlists_reorder { rowId, beforeRowId }` / `playlists_reorder_list { rowIds }`) and sends `UiCommand::SyncQueueOrder` with `{ paths, loops, currentIndex }`, updating `Control::index`, `sources`, `playlist_rows`, and expanded `loops` live.

## Per-Track Loop Counts (`1×–99×`)
- Each track row stores `loop_count` (`1..=99`, default `1`) in SQLite `playlist_items.loop_count`.
- Editing a loop count updates local UI state optimistically, persists via `playlists_set_loop { rowId, loopCount }`, and pushes `UiCommand::SetTrackLoop { index, loops }` (the row's engine-queue index) to the running engine.
- `Control` tracks `pass` (1-based) alongside `loops`:
  - `Next` / automatic gapless advance increments `pass` while `pass < current_loops()` before advancing `index`.
  - `Prev` steps backward through `pass > 1` before jumping to the previous track.
  - `EngineEvent::LoopPass { index, pass, total }` updates `loopPass` so the playlist row displays `pass/total` (`e.g. 2/3`).

## Hot-Plug Device Recovery
- Missing saved output devices fall back via `resolve_device` + `apply_resolved_device` (forcing safe PCM instead of unverified DoP on fallback endpoints).
- `NativeBackend` coordinates `manuallyPaused`, `autoPausedByLoss`, and `reopenWhenPlaying` so unplugging pauses without losing position and replugging restores playback on the preferred DAC.
