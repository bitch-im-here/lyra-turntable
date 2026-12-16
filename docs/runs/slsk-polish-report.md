# slsk-polish — Soulseek open items after v1.1.0

**Run id:** slsk-polish · **Branch:** `fix/slsk-polish` (from `main` 3ec6d3d, v1.1.0) · **Date:** 2026-12-16

## Status
`done`. All five open items are implemented, tested and documented; the release installer built
cleanly. Commit on branch (do not push; controller merges).

## What changed
Commit `26386ac` — *fix(soulseek): share picker roots, Music downloads default, Show-in-Library, Play chip (slsk-polish R70-R73)*.

| # | Item | What was done |
|---|---|---|
| 1 | Share picker lists library roots (R70) | New Tauri command `soulseek_library_roots` returns the folders the Library scan has used (now persisted in `settings.library_roots` on every `quality_scan_library`) ∪ the parent folders of all playlist files (`library::all_playlist_paths`), de-duplicated and collapsed so a folder never sits next to its own subfolder (`collapse_roots`), filtered to existing dirs. `src/features/soulseek/io.ts` now invokes it instead of the hard-coded `[]`. Settings → Shared folders shows them **unchecked, read-only** (default: nothing shared); checking adds to `EnableConfig.shares`. Lyra never writes into a shared folder. |
| 2 | "Show in Library" lands on the file (R72) | The download is added to the **Default Playlist** (`importDownloadedFile`), so "Show in Library" calls `showDownloadedInLibrary(path)` in `App.tsx`: navigate to Playlists → select the Default Playlist → an effect selects + scrolls the matching row into view (matched by normalized path). "Play" plays that exact local path (`openPaths([path])`). |
| 3 | Default downloads → Music folder (R73) | `decide_downloads_dir` (pure, unit-tested) resolves the folder: explicit Settings choice wins; a stored choice is kept (an empty old AppData default migrates to `<Music>\Lyra Soulseek`); first enable uses the Music default unless the old default already holds files. Persisted in `settings.soulseek_downloads_dir` so it survives relaunch (autostart previously reset it every launch). Music base from `app.path().audio_dir()`, overridable by `LYRA_SLSK_MUSIC_DIR` so automated runs never touch the real Music folder. The folder is created on first enable by the supervisor's `ensure_dirs`. |
| 4 | Play button on finished rows (R71) | `TransferRow` shows a normal primary **Play** + **Show in Library** when the local path is known, and an **"Importing…"** chip (`S.slskImporting`, `.slsk-dl-importing`) until it is — never a faded, dead button. |
| 5 | Results windowing (task 5) | **Kept the cap.** The results DOM is already bounded by the backend's 2000-file emit cap (≈≤2600 light rows at the extreme after many "Show more"). True fixed-row-height windowing is **not cheap** for a nested, heterogeneous (user → folder → file), variable-height list and would risk the approved look, so it is deferred with a note in `docs/BACKLOG-polish.md` (item 10). |

**Files:** `src-tauri/src/{soulseek,settings,quality,library,lib}.rs`, `src/App.tsx`,
`src/features/soulseek/{SlskDownloads.tsx,io.ts}`, `src/strings.ts`, `src/styles.css`;
tests `tests/ui/component/soulseek.test.tsx`, `tests/ui/e2e/install-mocks.ts`,
`tests/ui/e2e/slsk-polish-shots.spec.ts`; docs `CHANGELOG.md`, `README.md`,
`docs/{FIX-LOG,UI-REGRESSIONS,BACKLOG-polish}.md`. (`Cargo.lock`/`package-lock.json` only version-sync
1.0.x→1.1.0.)

## Evidence

### Rust (touched modules)
`cargo test -p turntable soulseek::` → **8 passed, 0 failed** (incl. the 4 new tests):
`collapse_roots_dedups_and_drops_subfolders`, `collapse_roots_keeps_scan_root_order_first`,
`parent_dir_of_skips_urls_and_returns_folder`, `decide_downloads_dir_rules`.
`cargo check -p turntable` → clean.
Raw log: run console (background task `b9f6qlbuh`).

### Component tests
`npm run test:ui` → **16 files, 197 passed, 0 failed**. Includes the updated/added Soulseek tests:
- "renders all four transfer states…" now also asserts the Play button is `disabled === false`.
- new "a finished row shows 'Importing…' … until its local path is known (task 4)".
- new "Show in Library passes the imported local path up (task 2)".
- existing "offers the library roots as unchecked read-only shares" (task 1 UI).

### Browser e2e (mocked IPC — no network/slskd/credentials)
- `tests/ui/e2e/soulseek-rows.spec.ts` → 3 passed (row geometry + feedback screenshots).
- `tests/ui/e2e/mem-heap.spec.ts` → 2 passed (JS-heap guard: <12% accum over 10 searches, >40% released on close).
- `tests/ui/e2e/soulseek.spec.ts` → 3 passed (layout fixed + small-work-area; screenshots).
- **new** `tests/ui/e2e/slsk-polish-shots.spec.ts` → 3 passed; writes the deliverable screenshots and asserts the behaviour.

### Deliverable screenshots (948×760, mocked) — `target/cc-runs/slsk-polish/`
- `settings-library-roots.png` — Settings → Shared folders listing 3 library roots, unchecked, read-only; Downloads folder = `C:\Users\You\Music\Lyra Soulseek`.
- `downloads-play-vs-importing.png` — a finished row with a normal red **▶ Play** + **Show in Library**, and a second finished row showing **Importing…**.
- `show-in-library.png` — after "Show in Library": Playlists panel, Default Playlist selected, the downloaded row selected/highlighted.

### Typecheck
`npx tsc --noEmit` → clean.

### Installer (built last)
`npm run tauri build` → **exit 0**, release profile finished in 3m 25s, NSIS bundle produced:
`target/release/bundle/nsis/Lyra Turntable_1.1.0_x64-setup.exe` (4.85 MiB / 5,081,320 bytes).
**Not installed** — Hoai installs builds herself (CLAUDE.md §3). (The bundle keeps the 1.1.0 version
string; CHANGELOG marks these changes as `1.1.1 — unreleased` pending the controller's version bump.)

## Not verified
- **Real Soulseek network / real slskd / real login** — forbidden in automated runs (hard rules); the
  download→import→playlist path and share config are exercised only through the mocked IPC + unit tests.
- **Real `<Music>\Lyra Soulseek` creation** — the folder is created by the supervisor on a real enable
  only; automated tests use the pure `decide_downloads_dir` (no filesystem writes) and never touch the
  real Music folder.
- **Per-format audio benchmark** — not applicable (no audio-path change; bit-perfect path untouched).

## Next
1. Controller: review the three screenshots + FIX-LOG, then merge `fix/slsk-polish` and push.
2. Optional: real-run smoke on the laptop (enable Soulseek, confirm downloads land in
   `…\Music\Lyra Soulseek`, a finished file's Play/Show-in-Library work).
3. Backlog item 10: revisit true results windowing only if slow scrolling is ever reported.
