# slsk-ui — Soulseek frontend — report

**Status:** `done`. Branch `feat/slsk-ui`, 5 local commits (**not pushed** — the controller pushes).
UI, backend gaps, tests, screenshots, docs complete and green; the installer built last and was
**not installed**: `target/release/bundle/nsis/Lyra Turntable_1.0.1_x64-setup.exe` (4.82 MiB).

Built the approved design-007 (Hoai approved 2026-12-16 10:35): one self-contained Soulseek screen
opened from the bottom dock, with Search · Downloads · Settings tabs and a first-run setup in place
of the tabs. Plugin is **off by default**; no network / slskd / credentials were used in any
automated step (hard rules honoured).

---

## What changed

### Frontend (new `src/features/soulseek/`)
- `types.ts` — payload types (mirror the backend), the injectable `SlskIo` seam, and pure helpers
  (`badgeKind`, `activeCount`, `needsSetup`, state predicates, human size/speed/length).
- `io.ts` — the real `SlskIo` (wraps Tauri `invoke` / `listen` / the folder picker).
- `SoulseekPanel.tsx` — the screen: status polling, enable/disable orchestration (with the
  `soulseek://enable` progress strip + error classification), live `soulseek://transfer` snapshot,
  `soulseek://import` handling, the On/Off header toggle, and the Search/Downloads/Settings tabs vs
  the first-run setup gate.
- `SlskSetup.tsx` — 4 points, username/password, Enable button → phase strip, error states, AGPL note.
- `SlskSearch.tsx` — query + filter chips, live counter + spinner (stops on `finished`), results
  grouped user→folder→file, format badges, per-file + whole-folder download, empty/no-results/
  not-running states.
- `SlskDownloads.tsx` — the four transfer states, live count badge, Clear finished, Cancel/Retry/
  Clear, Play/Show-in-Library (via the imported local path), folder+speed footer.
- `SlskSettings.tsx` — engine toggle, account (Change…), downloads folder, read-only share picker
  (default none; library roots unchecked), ports, greyed "Coming soon" uploads, Apply/Cancel +
  "Unsaved changes" (Apply restarts slskd with the new config).
- Wiring: new dock button (`src/menu/features.ts`, `src/menu/icons.tsx` — original two-peers→tray
  icon, no brand logo), `src/App.tsx` (panel branch, `importDownloadedFile`, unsaved-nav guard),
  `src/strings.ts` (all strings centralised), `src/styles.css` (the `slsk-*` section).

### Backend gaps closed (small)
- **Enable progress** — `soulseek://enable` events with phases `downloading` (bytes/total streamed),
  `verifying`, `starting`, `ready`, `error{kind,message}` (`src-tauri/src/soulseek.rs`;
  `crates/lyra-soulseek/src/install.rs` adds `http_download_with_progress` + `ensure_slskd_reporting`).
- **Clear finished** — new `soulseek_clear_finished` command → `remove_completed_downloads`
  (`DELETE /transfers/downloads/all/completed`) so cleared rows don't reappear
  (`client.rs`, `soulseek.rs`, registered in `lib.rs`).
- **Retry** — no new command (by design): the UI re-issues `soulseek_download({ user,
  files:[{filename,size}] })` straight from the failed transfer's own fields (documented).
- **Apply of ports/downloads/shares** — re-runs `soulseek_enable` with the new `EnableConfig`
  (restart), surfaced as "Restarting…"; `soulseek_set_credentials` already restarts on its own.

### Commits (local, newest first)
See `git log feat/slsk-ui`. All work is committed in small commits on this branch; none pushed.

---

## Evidence

All commands run in this worktree (`C:\Users\LENOVO\code\turntable-wt\feat-slsk-ui`).

| Check | Command | Result |
|---|---|---|
| Rust — soulseek crate | `cargo test -p lyra-soulseek --lib --test contract` | **47 lib + 12 contract passed**, 0 failed |
| Rust — app seam | `cargo test -p turntable --lib soulseek` | **2 passed** (classify_enable_error, EnableProgress camelCase) |
| Clippy — soulseek crate | `cargo clippy -p lyra-soulseek --all-targets` | **clean** (0 warnings) |
| Clippy — app | `cargo clippy -p turntable --lib` | **clean** (0 warnings) |
| Component tests | `npm run test:ui` | **173 passed** (15 files), incl. **22 new Soulseek tests** + updated feature-menu |
| Smoke tests | `npm run test:ui:smoke` | **24 passed** (2 files) |
| Types | `tsc --noEmit` | **0 errors** |
| Browser layout + screenshots | `playwright … soulseek` | **3 passed** (layout @ 948×760 + small-work-area; 4 screenshots) |
| Dock didn't break others | `playwright … proportional panels-menu` | **20 passed** (9-button dock fits every screen) |
| Installer (built last) | `npm run tauri build` | **built** `Lyra Turntable_1.0.1_x64-setup.exe` (4.82 MiB); NOT installed |

### Screenshots (948×760, mocked data) — `target/cc-runs/slsk-ui/`
- `slsk-setup.png` — first-run setup (off), 4 points + fields + Enable.
- `slsk-search.png` — search with results (grouped, FLAC green / DSF gold badges, "Found 112 files
  · 31 users · search complete").
- `slsk-downloads.png` — all four states (downloading 64%, queued #2, succeeded "Added to library"
  + Play/Show, failed + Retry/Clear), live "2" badge, footer.
- `slsk-settings.png` — engine card, account, downloads folder, shares (default none), ports,
  greyed "Coming soon" uploads, Apply/Cancel + "All changes saved".

These were compared side-by-side with the design-007 artboards (`SlskSetup.png`, `SlskSearch.png`,
`SlskTransfers.png`, `SlskSettings.png`): layout, colours, copy and states match. (Note: the live
app shows the downloads path under the app-config dir and an empty Shared-folders list by default —
both correct; see Not verified.)

### What the tests prove
- **Gating:** setup shows while `!enabled || !hasCredentials`; the three tabs show only once enabled
  AND credentialed; nothing Soulseek is in the app's global Settings.
- **Enable:** credentials stored then enable; the strip shows `downloading 49%` → `verifying`; the
  auth error shows "Sign-in failed" + Retry; the port-busy error is a warning with no Retry.
- **Search:** grouped user→folder→file; FLAC badge `rgb(47,107,58)` (green), DSF `rgb(176,132,0)`
  (gold); spinner replaced by "search complete" on `finished`; FLAC+lossless filters passed to the
  call; single-file + whole-folder download call shapes.
- **Downloads:** four state lines; live active+queued badge (=2); Retry re-issues `soulseek_download`
  with the row's user/filename/size; Cancel → `soulseek_cancel(id)`; Clear finished →
  `soulseek_clear_finished`; Play uses the **imported local path** (never the remote filename).
- **Settings:** unsaved badge on edit, Apply re-runs enable with the new `webPort`/`shares` (restart),
  Cancel reverts; library roots offered unchecked read-only; uploads greyed "Coming soon".
- **Backend:** `remove_completed_downloads` hits `DELETE …/all/completed`; `ensure_slskd_reporting`
  emits Verifying before refusing a corrupt download (and skips phases when already installed);
  `classify_enable_error` buckets messages; `EnableProgress` serialises camelCase.

---

## Not verified

- **Live Soulseek network** (real login, real search, real FLAC/DSD download→play, real upload/share):
  out of scope for an unattended run and forbidden by the task — needs Hoai's own account. See the
  live-network check list below.
- **Real `soulseek_enable` through the running app** (actual ~55 MB download + boot + the real
  `soulseek://enable` byte progress): the install→verify→start pipeline is unit-/contract-tested and
  the app compiles + clippy-clean, but the command was not driven end-to-end through a desktop
  session this run. The progress wiring is proven by the component test (events → strip) and the Rust
  install tests (phases), not by a live download.
- **Real-app CDP layer** (`npm run test:real-app`): not run this round — it needs a desktop session
  and a full real-exe launch. The browser layer (Vite + mocked IPC) covered the Soulseek layout
  matrix (fixed + small-work-area). Recommend a real-app pass once a desktop session is available.
- **Library roots as offered shares:** no backend command lists the user's library roots yet, so the
  real `io.libraryRoots()` returns `[]` (the Settings tab shows the "Default is no shared folders"
  notice and offers "+ Add a folder to share…" via the native picker). The design's pre-listed roots
  need a small backend addition (surface the album-library roots) — left as a documented backlog item.
- **"Show in Library"** switches to the Library (album) panel; a downloaded file is added to the
  Default Playlist on `soulseek://import`, but scanning the downloads folder into the album library is
  not wired (no such command) — backlog.

---

## Live-network check list for Hoai (you type your own account)

1. Open **Soulseek** in the dock → the first-run setup shows. Type your **Soulseek username +
   password**, click **Enable Soulseek**. Watch the strip: it should go Downloading (~55 MB, with a
   %), verifying, starting, then flip to the three tabs. (Wrong password → "Sign-in failed"; a busy
   5030 → it auto-bumps and the strip continues.)
2. **Search** a real artist/album. Try the FLAC / DSD / Lossless / ≥bit-depth / ≥sample-rate chips.
   The counter should climb then stop ("Found N files · M users · search complete").
3. Download a **single file** and a **whole folder** from a user with a free slot. Switch to
   **Downloads** — watch progress %, speed, the queue place; try **Cancel**. When one finishes it
   should say "Added to library" with **Play** and **Show in Library**; **Play** should play the
   downloaded file. Check the file landed in the downloads folder and is byte-unchanged.
4. **Retry** a failed row; **Clear** a failed row; **Clear finished** — confirm cleared rows do not
   reappear.
5. **Settings tab:** change the downloads folder / a port / add a read-only share of a library root,
   **Apply** → "Restarting…" then running again on the new config. **Change…** your account and
   confirm it re-logs in. Confirm your audio files are never modified.

---

## Next (≤3)
1. **Real-app pass:** run `npm run test:real-app` for the Soulseek screen on a desktop session
   (size matrix + the real exe), and drive a real `soulseek_enable` once to confirm the live byte
   progress.
2. **Library-root shares + downloads-dir library scan:** add a small backend command to list library
   roots (so the share picker pre-lists them) and to scan the downloads folder into the album library
   (so "Show in Library" lands on the file).
3. **Human live-network tests** (H9.2 parity, H9.3 FLAC + DSD download→play) with Hoai's account.
