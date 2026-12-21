# Changelog

All notable changes to Lyra Turntable are documented here.
This project follows [Semantic Versioning](https://semver.org/).

## 1.1.9

### Fixed
- On Windows, Lyra stops the previous Soulseek helper before applying sharing
  changes and closes the helper when Lyra exits. If you used Soulseek before
  updating, restart Windows once. Select the folders you want to share for
  this session and choose **Apply**. Keep using your existing Soulseek account.
  Lyra supplies fresh local sign-in details each time the helper starts.
- Native playlists and cue sheets play local files on fixed and removable
  drives, optical drives, mounted ISO images and RAM disks. Lyra skips network
  locations, mapped network drives and streams: they are not added, and such
  tracks already in a playlist stay in the list but do not play. For music on a NAS, copy the tracks locally and update the
  paths before importing.
- Playlist rows keep their place when a USB drive or memory card is plugged in
  or removed while the list is open. Playing, removing, moving, sorting and
  loop counts always act on the row you clicked. Tracks on a drive that is not
  connected stay in the list and are skipped.
- Turning Soulseek on or off, or saving the Soulseek login, no longer freezes
  the window while Soulseek is starting at launch. Turning it off is saved at
  once.
- Soulseek checks its listen port before starting and picks another one when
  the port is reserved by Windows or used by another program. If the helper
  stops while starting, Lyra reports it at once and tries once more instead of
  waiting 20 seconds.
- Quality scans continue past tracks that cannot be measured and check for
  incomplete audio. Run any interrupted scan again to check the remaining tracks.
- Use the system file picker to open or save M3U and M3U8 playlists and to
  import AutoEQ presets. Choose a UTF-8 TXT preset up to 64 KiB. Lyra also
  limits which resources the player window can load.
- A cue sheet with an impossibly large time no longer gives wrong track positions; the time counts as malformed and
  adds a warning, like other bad times.

### Developer tools, never shipped
- The file parsers (DSF, DFF, cue, M3U, fplite, fpl, FLAC tags) are fuzzed with `cargo-fuzz` in CI, on Linux only
  (`fuzz/`, `.github/workflows/fuzz.yml`). On Windows, `tools/lyra-fuzz` still does this job.

## 1.1.8

### Changed
- **Tauri updated 2.12 → 2.13** (the framework that runs the app window), together with its dialog plugin
  (2.8.4 → 2.9.0) and HTTP plugin (2.9.0 → 2.10.0), in both the Rust and the npm packages. `serde` 1.0.229 → 1.0.230.

### Developer tools, never shipped
- `@playwright/test` 1.65.1 → 1.66.0, `jsdom` 31.0.1 → 31.3.0, `@testing-library/user-event` 14.6.13 → 14.6.15.
- The component tests always replace the Pointer Capture API with no-ops, because jsdom 31.3 rejects simulated pointers.

## 1.1.7

No change to the app. This release changes test tools only: no app source or Rust code changed, and the web UI
that goes into the installer builds byte-identical before and after the upgrade (same 14 files, same SHA-256). It
is published because the release workflow treats any change to `package.json` / `package-lock.json` as an app change.

### Security (developer tools, never shipped)
- **`vitest` upgraded 2.1.9 → 5.1.2.** `npm audit` reported 6 vulnerable packages (3 critical, 3 moderate), all
  pulled in by Vitest 2 for running tests: `vitest`, `@vitest/mocker`, `tinypool`, `vite-node`, and Vitest's own
  older copies of `vite` (5.4.21) and `esbuild` (0.21.5). Examples: GHSA-5xrq-8626-4rwp (vitest),
  GHSA-5gmw-xhrv-c9v3 and GHSA-85c8-ppgw-ccpr (tinypool), GHSA-p4f5-76q4-ffq7 (vite),
  GHSA-82fw-gwwq-j7x9 and GHSA-qxg6-89mg-rqv8 (`@vitest/mocker`), GHSA-67mh-4wv8-2f99 (esbuild).
  Vitest 5 uses the project's own `vite` 6.4.6 and no longer needs `vite-node` or `tinypool`. `npm audit` now
  reports 0, as does `npm audit --omit=dev` (which was already 0: none of these packages were in the installer).
  The `vite` that builds the UI, React and Tauri are unchanged.

### Changed (developer-facing)
- Three `LedMeter` component tests install their `matchMedia` stub with `vi.stubGlobal` instead of `vi.spyOn`,
  because Vitest 5 cannot spy on a function that jsdom does not have. Same assertions; still 221 component and 24
  smoke tests.
- The Node.js requirement for building and testing is unchanged (22.22.2 or newer, or 24.15+).
- When Vitest 5 detects an AI coding agent (for example `CLAUDECODE=1`), it prints a short summary: no per-file
  counts and no console output from passing tests. CI and a normal terminal still get the full default output. For
  the full output in an agent session, add `-- --reporter=default --silent=false` to `npm run test:ui` or `test:ui:smoke`.

## 1.1.6

### Security
- **`zip` upgraded 2.6.1 → 9.10.0.** This fixes six published advisories: RUSTSEC-2026-0367
  (SUID/SGID bits kept during extraction), -0368 (`ZipArchive::extract` creates symbolic links that
  point outside the destination folder), -0369 (`extract()` applies Unix permissions through
  symlinks), -0429 (`extract` aborts the process on a symlink entry with a large declared size),
  -0545 (AES entries returned without checking their authentication code) and -0548 (`ZipStreamReader`
  uses local-header names that can differ from the central directory). Who was affected: Lyra only
  uses `zip` to unpack the slskd engine that the Soulseek plugin downloads (SHA-256-pinned), and it
  never used the affected parts: it unpacks with its own loop, not `ZipArchive::extract` or
  `ZipStreamReader`, and AES support is not compiled in (deflate only), so no known exploit path existed. It is updated anyway.
- **The slskd unpacker now refuses any archive that contains a symbolic link.**
- **`serde_json` upgraded 1.0.154 → 1.0.157.** This fixes RUSTSEC-2026-0649 (deserializing a
  `RawValue` from a map skips JSON validation), -0650 (parsing a `Value` from untrusted input can
  overflow the stack) and -0659 (deserializing a `bool` map key can produce a non-UTF-8 error message).

### Changed (developer-facing)
- CI now runs `cargo clippy --workspace --locked -- -D warnings` before the Rust tests, and the four
  existing clippy warnings are fixed (no behaviour change).
- Added `SECURITY.md` (how to report a vulnerability) and `CONTRIBUTING.md` (build, test and pull
  request steps), both linked from the README.
- README: the "Current version" line, installer file name, Node requirement and build output path
  no longer name stale versions or paths.

## 1.1.5 — 2026-12-20

No user-visible change in the GitHub installer. This release added Microsoft Store packaging only:
`PRIVACY.md`, an MSIX build script (`packaging/msix/`), and a build option that leaves the Soulseek
plugin out of the Store build. The default build (what the GitHub installer uses) still includes
Soulseek, unchanged.

## 1.1.4 — 2026-12-19

### Added
- **Live foobar2000 meters.** When the legacy foobar2000 backend is playing, the VU/LED meters now
  follow the real output level read from Windows Core Audio instead of staying idle.
- **Turntable finishes.** The Turntable deck has a redesign with two finishes, **Walnut & Brass** and
  **Obsidian & Silver**, chosen in Settings.

### Changed
- The LED meter scale is recalibrated.

## 1.1.3 — 2026-12-18

### Added
- **Log file.** Lyra now writes a log to `%APPDATA%\com.hoai.turntable\logs\app.<date>.log` (engine,
  device switching, Soulseek, window and UI events, plus errors from the decode, DSD, library,
  analysis and output crates). Set `level=debug` in `%APPDATA%\com.hoai.turntable\applog.conf` (one folder above `logs`) for more detail. See
  `docs/APPLOG.md`.

### Fixed
- **Soulseek search filters were re-sent on every screen redraw** (1,722 times in 90 seconds in the
  first log run); they are now sent only when they change.
- **Window centering was rejected** by a missing permission; it is now allowed.

### Changed
- The UI screenshots in the docs were replaced with the Cassette and Dark Walnut showcases.

## 1.1.2 — 2026-12-18

### UI Enhancement & Architecture Refactor (`ui-enhance`, 2026-12-18)
- **Feature-Sliced Design (FSD) & Rust modularization:** Reorganized the frontend under
  `src/{app,entities,features,shared}` with `AGENTS.md` boundary rules, and split monolithic
  `engine.rs` / `soulseek.rs` into focused submodules (`src-tauri/src/engine/`, `soulseek/`,
  `paths.rs`, `foobar.rs`, `window_aspect.rs`).
- **Cassette Deck redesign & Light/Dark Walnut polish:** Scoped SVG `<defs>` IDs with `useId()`
  so Cassette visuals stay consistent across all panels (including Equalizer), enlarged the shell
  proportionally with a Burgundy & cream tape finish and redesigned tape bridge, and aligned
  design tokens across Light and Dark Walnut themes.
- **Per-track repeat counts (`1×–99×`):** Added inline per-track loop inputs persisted in SQLite
  (`playlists_set_loop` + engine `SetQueueLoops`/`SetTrackLoop`), with Next/Prev stepping cleanly
  through repeat passes before advancing.
- **Playlist search & sort:** Added live search (insensitive to case, spaces, and diacritics across
  title and artist) and persisted sorting by Title, Artist, or Duration (`playlists_reorder_list` +
  `SyncQueueOrder`) without interrupting active playback.
- **Soulseek Downloads & folder reveal:** Prevented resolved local files from staying stuck on
  `"Importing…"` and added an **Open folder** button (`soulseek_open_folder`) to reveal
  downloaded files in Explorer.
- **Adaptive window sizing, rounded corners & universal collapse:** Startup window dimensions now
  adapt dynamically to monitor work-area bounds, edges/corners resize proportionally via Win32
  `WM_SIZING` with a TitleBar Maximize/Restore button and `20px` rounded frame corners, and the
  `‹`/`›` collapse control works on every screen with flush dock alignment in compact solo-deck mode.

## 1.1.1 — 2026-12-18

### Fixed (Ponytail audit, 2026-12-16 – 12-17)
- **Playlists:** a failed import no longer leaves a half-filled playlist (it is rolled back); the
  startup repair of extra "Default Playlist" copies no longer deletes a copy that holds tracks (only
  empty copies are removed); adding tracks skips ones already in the playlist, and the add now reports
  how many were added and where the track is.
- **Settings:** the Settings panel now saves only the fields it changed, and every settings save
  (EQ, crossfeed, ReplayGain, DSD per-device choices and the rest) is serialized, so one panel no
  longer overwrites changes saved by another. The file is written atomically, and an unreadable
  settings file no longer lets startup clear the Default Playlist. Old "ASIO" settings open as WASAPI
  exclusive.
- **DoP volume restore:** if restoring the DAC volume after a DoP test fails (for example the DAC is
  unplugged), the record is kept and retried at the next start or exit instead of being dropped, and a
  new test can no longer overwrite it.
- **Playlist loading:** tags are read through the tag cache, and playback paths can be fetched
  without opening the audio files.
- ASIO is hidden because it is not supported; a scan that fails is now reported as inconclusive
  instead of as a verdict.
- A shared audio-file helper replaces two copies of the same code, and four follow-up fixes found
  after rebasing a branch were applied; Soulseek import works with the rebased playlist helper.

### Changed (build)
- Every merge into `main` that changes the app now builds and publishes the Windows installer as a
  GitHub Release, after the tests pass.

### Soulseek polish (slsk-polish, 2026-12-16)
- **Share picker lists your library roots.** Settings → Shared folders now offers the folders Lyra's
  Library scan has used and the folders your playlists point at, **unchecked and read-only** (default
  stays: nothing shared). Checking one shares it; "+ Add a folder…" still works. Lyra never writes
  into a shared folder. (R70)
- **Default downloads folder is your Music folder.** New downloads default to
  `…\Music\Lyra Soulseek` (created on first enable) instead of a hidden AppData folder, and your
  chosen folder is now remembered across restarts. An empty old default is migrated automatically;
  one that already holds files is left untouched. (R73)
- **"Show in Library" lands on the downloaded file.** It now opens the Default Playlist (where the
  download was added) and selects/scrolls to that track, instead of opening the quality analyzer.
  "Play" plays that exact local file. (R72)
- **Clearer Play button on finished downloads.** A finished row with a known local file shows a
  normal **Play** button; until the file is ready it shows **"Importing…"** instead of a faded,
  dead-looking button. (R71)

## 1.1.0 — 2026-12-16

### Added (slsk-ui — Soulseek plugin, off by default, 2026-12-16)
- **Soulseek plugin.** A new **Soulseek** button in the bottom dock opens one self-contained screen
  (same full-width right column as Playlists / Settings) with three tabs — **Search · Downloads ·
  Settings**. The plugin is **off by default** and does nothing until you enable it; nothing Soulseek
  goes into the app's global Settings.
- **First-run setup.** While Soulseek is off (or has no account) a short setup view replaces the
  tabs: what it does, that enabling downloads the slskd engine (~55 MB) once, that Soulseek is a
  sharing community, and that it's off by default — plus a username + password (saved in the Windows
  Credential Manager, never shown again) and one **Enable Soulseek** button that shows a live
  download → verify → start progress strip. Clear errors for a wrong password, a busy port
  (auto-bumped) or a failed download (with Retry).
- **Search.** Query + quality filter chips (FLAC, DSD dsf/dff, Lossless only, ≥ bit-depth, ≥ sample
  rate), a live "Searching… N files · M users" counter whose spinner stops when the search finishes,
  and results grouped by user → folder → file with format badges (lossless green, DSD gold, lossy
  grey). Download a single file or a whole folder.
- **Downloads.** One row per transfer — downloading (%, speed, Cancel), queued (place in line,
  Cancel), succeeded ("Added to library", Play, Show in Library), failed (reason, Retry, Clear) —
  with a live active+queued badge on the tab, "Clear finished", and a footer showing the downloads
  folder and total speed. A completed file is added to your library/playlist; **your audio files are
  never modified.**
- **Soulseek Settings tab.** Enable toggle, change account, downloads folder, a share-folder picker
  (default **nothing shared**; library roots offered as **read-only** shares, unchecked), ports (web
  auto + listen) and greyed "Coming soon" upload slots / speed limit — with the app's usual
  Apply / Cancel + "Unsaved changes" (applying restarts the Soulseek engine with the new config).
- Backend: `soulseek://enable` progress events (download bytes/phase), `soulseek_clear_finished`
  (removes completed transfers so cleared rows don't reappear). slskd is bundled only as a downloaded
  AGPL-3.0 sidecar (see `THIRD-PARTY.md`); Lyra ships no Soulseek account.

### Fixed (slsk-ui-3 — Soulseek live-use bugs, 2026-12-16)
- **Search result rows render correctly (R67).** On real searches every per-file row was broken — the
  download button stretched across the whole row, hiding the filename, pushing the format badge behind
  it and wrapping the details one word per line, and the folder "Download folder" button was too wide
  and clipped. Fixed: the file name now sits on the first line (with an ellipsis), the format badge and
  details on the second, and a small square download button on the right; the folder button shows its
  full label. (Cause: the results list picked up an app-wide button rule and the folder button could
  shrink below its own text.)
- **Clear feedback while searching and when nothing is found (R68).** From pressing Search until the
  first results arrive you now see a **"Searching the network…"** state (with the query and a spinner)
  instead of a blank. A finished search with no results shows **"No results for <query>"** with a hint;
  if your quality filters hide everything it shows **"No files match these filters"** with a **Clear
  filters** button; a search error shows a clear "Search failed" message.
- **Results survive a tab switch (R69).** Switching to Downloads and back to Search no longer loses your
  results, query and filters — they stay put and live updates keep arriving while you're on another tab.
  Only a brand-new search clears them.

### Fixed (slsk-ui-2b — Soulseek live-use bugs, 2026-12-16)
- **Soulseek stays set up across restarts (R61).** The plugin's on/off choice is now persisted. If it
  was on and your account is saved, Lyra starts the Soulseek engine in the background at launch
  (never slowing startup) and opens straight on the tabs with a "Connected" status. The first-run
  setup now shows **only** when no account is stored; with an account saved but the plugin off, the
  tabs show with a "Turn on"/"Start it" prompt. Your stored username is shown on Settings → Account
  (the password is never shown).
- **Instant search typing (R62).** Typing in the search box no longer lags — the input is isolated
  from the results list, so each keystroke is immediate and a search runs only when you press Enter or
  the button (the deck, VU meters and playlist never re-render while you type).
- **Quality chips actually filter (R63).** FLAC / DSD / Lossless-only / ≥ bit-depth / ≥ sample-rate
  now filter the current results **instantly** when toggled — no new search — and apply to live
  results as they arrive. Un-toggling brings filtered-out files back; a "N of M files match" line
  shows how many passed.
- **Fast results, no horizontal scrollbar (R64).** Large results (tens of thousands of files) are
  windowed to a small number of rows with a "Show more" button, so scrolling stays smooth; long
  names/paths truncate with a tooltip and the list uses the app's thin themed scrollbar (the stray
  horizontal scrollbar is gone).

### Fixed (mem-002 — Soulseek quality filters now see the whole result, 2026-12-16)
- **Quality chips filter the whole result, not just the first 2,000 files (R66).** After mem-001 the
  Search chips (FLAC, DSD, Lossless, ≥ bit-depth, ≥ sample-rate) filtered only the 2,000 files the app
  had loaded, so a broad query (say "taylor", mostly MP3) could show nothing when you turned FLAC on
  even though plenty of FLAC files existed further down. Filtering now happens on the **full** result
  before the list is trimmed, so turning a filter on surfaces every matching file. The counter reads
  "showing N of M matching files — refine your search", toggling a chip is instant (no new search), and
  memory stays just as low as before.

### Fixed (mem-001 — Soulseek search memory, 2026-12-16)
- **A big Soulseek search no longer bloats memory (R65).** After searching ~15.6k files the WebView2
  renderer could climb to ~966 MB. The backend was shipping the entire result set (~5 MB) to the UI on
  every poll, and the rapid parsing outran the browser's garbage collector. Lyra now sends only the
  first 2,000 files to the list (the counter still shows the true total, with a "showing the first N —
  refine your search" hint) and stops re-sending an unchanged set, cutting the renderer's peak during a
  large search by ~75% (back into the normal ~100–250 MB range). No change to what you download or how
  results look for a normal search.

### Changed (ux-008, 2026-12-16)
- **Every feature panel is now full-width.** Settings, EQ, Crossfeed, ReplayGain, Signal path,
  Quality and Library now fill the exact same column as the playlist drawer — same left and right
  edges, running to the tight window margin instead of stopping ~190 px short with a big empty band
  on the right. The panel content reflows wider (EQ faders spread out, Settings rows widen). The
  deck column does not move.
- **The menu is fixed to the Bottom dock.** The "MENU STYLE" chooser (Header icon bar / Bottom
  dock / Side rail) is removed from Settings → Appearance; the app always uses the bottom dock. The
  old header-bar and side-rail layouts (and their code/styles) are gone; a profile that had saved
  one of them loads as the bottom dock with no error.

### Added (ui-007, 2026-12-16)
- **Transport moved into the Now-playing card.** PREV · PLAY/PAUSE · NEXT now sit on the right of
  the title row in the Now-playing card (same cream-key look, keyboard focus rings, aria-labels and
  shortcuts). The card gets **no extra height**; a long title truncates with an ellipsis. The keys
  were removed from the deck plinth.
- **Deck “E Q / ON” key removed.** The Equalizer is opened only from the side-rail / header **EQ**
  button (the plinth key was a duplicate). The freed lower-left corner now holds the 33/45 speed
  switch + POWER lamp; nothing else on the deck moved.
- **New Player style: Cassette deck.** Settings → **Player** lets you pick the left-column player:
  **Turntable** (default) or **Cassette**, with a **Colour** (Orange — default — / Black + red, shown
  only for Cassette) and **Meters** (Needle VU / Segmented LED; LED is the default when Cassette is
  chosen). All three follow the Apply / Cancel flow and are persisted. The cassette is **original
  art** — a flat 1980s-style deck with a charcoal shell, a white index strip (the handwritten track
  title), a bold orange (or black) band and our own **LYRA / C-90** lettering; no real brand name or
  logo. Reels spin only while playing and freeze on pause. It is a **cosmetic skin** — the decode →
  output path and the bit-perfect badge are unchanged.
- **Segmented LED meters** (green → amber → red, peak-hold) as an alternative to the needle VU,
  driven by the same level data. Both the reels and the LED meter honour `prefers-reduced-motion`.

### Fixed (ux-007, 2026-12-16)
- **The window now wraps the composition (no more empty side bands).** The fixed window was 1180×760
  but the composition is only ~916 logical px wide, so there were ~150 px empty cream bands on the
  left and right. The window is now **948×760**, so the side margins are **~16 logical px** on both
  sides — matching the already-tight top and bottom. All three menu styles (M1/M2/M3), with the
  playlist open or collapsed, wrap at the same tight margin. The turntable, VU meters and panels are
  **unchanged** — only the window width and margins changed. The playlist drawer, collapsed, still
  shows the turntable centred as a focus view. The window stays a fixed size (not resizable /
  maximizable, no zoom) with the same shrink-to-fit on a small screen.
  - Side effect: the **M1 header menu is now icon-only** (with tooltips + the 1–7 keys) at the fixed
    width — eight labelled buttons no longer fit next to the window controls in the narrower bar.

### Fixed (ux-006, 2026-12-15)
- **File menu is visible again (R47).** Clicking **File** used to show only a thin line — the
  dropdown was clipped by the title bar and sat under the scaled stage. Menus, dropdowns, tooltips
  and toasts now render in a window-level portal **above all content, at every size and zoom, with
  any panel open**, staying fully on screen (flipping/shifting when near an edge) and fully keyboard
  navigable. In-stage dropdowns (playlist / device / EQ preset) now flip up when near the window
  bottom so a long list is never clipped.
- **Fixed window size (R48, Hoai's decision 2026-12-15 22:01).** The window is now ONE fixed size
  (1180×760 logical): not resizable, not maximizable, with no zoom (Ctrl +/- / wheel do nothing)
  and no maximize button. On a small screen the whole composition shrinks uniformly once at startup
  to fit the monitor work area. (This replaces the earlier wide-window / zoom-to-fit work, which is
  dropped.) The playlist drawer still collapses/expands and the menu styles M1/M2/M3 stay.
- **Signal path tells the truth about the output stage (R49).** In WASAPI **shared** mode the Output
  step and the overall verdict no longer claim "bit-perfect" / "exclusive · no dither" — the Windows
  mixer owns the samples, so it reads **"WASAPI shared · Windows mixer"** and the path is marked
  processed. Exclusive mode still reads "exclusive · no dither" only when it is genuinely bit-perfect.
- **Pause/resume is instant (R50).** Pause used to keep playing for ~2-3 s (the deep decode buffer
  drained) and resume lagged the same. Pause now **stops the audio device** with a short click-free
  fade, so sound stops within ~tens of ms and the exact position is kept; resume starts it again
  seamlessly. Bit-perfect playback (no DSP) is unchanged.

### Added
- **Crossfeed, ReplayGain and Signal path panels (dsp-ui-001, design-004).** The three "coming
  soon" feature entries are now real panels wired to the engine (ADR-020/021/022).
  **Crossfeed**: a headphone stage (Bauer / Chu Moy) with presets **Natural / Classic / Strong /
  Custom**, cut-frequency + feed-level faders, a head diagram and a cross-channel response curve,
  remembered **per output** (on for headphones, off for speakers); off keeps the path bit-perfect
  (green), on turns it amber. **ReplayGain** (option B, Hoai 2026-12-15): modes **Off / Track /
  Album / Auto**, tagged + untagged preamp, prevent-clipping, applied as **digital gain in the
  64-bit-float DSP stage** — the deck badge turns amber and the signal path shows `digital gain
  −X dB` while on (bit-perfect leveling via device volume is planned/backlog). A **Scan** measures
  loudness into Lyra's library **read-only** (your audio files are never changed); a separate
  **"Write tags to files…"** action writes `REPLAYGAIN_*` tags only behind a confirmation that
  names the files — never implicit. **Signal path**: a live Roon-style chain (Source → Decoder →
  DSP → Output → Device) with the one green/amber/grey colour story and a "what changed vs the
  file" summary; it updates as DSP toggles change. The feature-menu amber dot now follows crossfeed
  (per active output) and ReplayGain (mode ≠ off).
- **Proportional scaling at every window size (ux-005 #1/#2).** The whole app is now one fixed
  design composition scaled uniformly to fit the window (`scale = min(w/W, h/H)`) and centred,
  with the extra space as an even margin in the app's own background. Elements never reflow,
  overlap or change position relative to each other at any size or zoom — for every screen, every
  menu style (M1/M2/M3) and the drawer open or collapsed. The old single-column / short-window /
  compact-menu reflow is gone (a narrow window now shows a smaller WHOLE layout). The **turntable
  + VU meters dominate the left column** (~0.80 of the stack) as in the design; the Now-playing
  card is secondary. The **window title bar spans the full window width** with the minimize /
  maximize / close controls at the window's own top-right corner (it is window chrome, not part of
  the scaled canvas). Minimum window **800×680** (the app renders at ~0.77× there). **Zoom**: Ctrl
  +/−/0 enlarge or shrink the whole app but only up to the point it still FILLS the window — never a
  crop, scrollbar or reflow (Hoai's decision, option A).
- **Quality verdict tags on the playlist (ux-005 #3).** Each playlist row whose file has a cached
  quality verdict shows a small colour-coded pill (same palette as the Library legend) before the
  duration, with the reason as its tooltip; no pill for a not-yet-analysed file. Rows never wrap
  more because of it.
- **Device loss / return behaviour (ux-005 #4).** Unplugging the output device mid-play PAUSES
  keeping your place; pressing Play while it is gone plays on an available device; plugging the
  chosen device back switches to it and keeps playing / resumes. The Windows default is never
  changed.
- **Feature menu + Quality UI + Settings-as-a-panel (menu-001, design-005).** A user-selectable
  **feature menu** reaches Equalizer, Crossfeed, ReplayGain, Signal path, Quality, Library,
  Playlists and Settings; its style is chosen in Settings → Appearance — **M1 header icon bar**
  (default), **M2 bottom dock** or **M3 side rail** — and switches instantly. Opening a feature
  swaps the right panel while the deck column stays; an amber dot marks a feature that is on (EQ);
  keyboard shortcuts `1`–`7` and `,` work when no text field is focused, `Esc` returns to the
  playlist. The window controls now live in **one fixed title bar** shared with the menu (R19).
  **Settings** moved from a modal to a right **panel** with a pending-until-**Apply** flow (R14):
  an unsaved badge, Apply disabled until something changes, a confirmation toast, and a guard
  when leaving with unsaved changes; Appearance (menu + chart styles) applies instantly. The
  **Quality UI** is wired to the `quality_*` commands — a per-track panel (A3 frequency+bit ruler
  summary over a selectable A1 spectrogram / A2 average-spectrum hero) and a Library mode (B1
  verdict donut + B3 worst-first list, selectable B2 scatter) with scan progress + cancel, cached
  results and **read-only** on the files. (Crossfeed / ReplayGain / Signal path opened a "coming
  soon" panel in menu-001; they are now real panels — see the dsp-ui-001 entry above.) Empty
  states are **useful**, not blank: the Quality
  panel with nothing playing explains what analysis finds and offers "Scan library"; the empty
  playlist shows a drop zone + Add files / Add folder / Open playlist actions. The per-track
  panel leads with a **Declared (tags) vs Detected (signal)** card and a verdict pill; the
  library donut headlines the "% verified lossless". (menu-001 round 1: drawer handle attached
  to the panel edge, VU never cropped when a panel is open, hint-text contrast meets WCAG AA.
  Round 2: the Equalizer no longer covers the fixed title bar (window controls stay in the one
  title bar, incl. maximize, for every panel); the Quality verdict is **honest when content stops
  far below full bandwidth** — a band-limited/HF-light clip reads **Inconclusive** with low
  confidence, not a false "Verified lossless", and the spectrum chart no longer spikes at low
  frequencies; the EQ panel fills tall windows under the new scale-to-fit frame. Round 3: the EQ
  now fits entirely below the one fixed title bar at every window size — its header and
  Graphic/Parametric tabs stay visible, no internal scrollbar — and the main deck column fills
  its height (large turntable, full-width Now-playing card) with the drawer tab on the card edge.
  Round 4: the EQ view is fully opaque (no ghost of the main view showing through), the
  Graphic/Parametric tabs are always present at every window size, and the left column never
  clips the Now-playing card at a high zoom.)
- **Features engine: ReplayGain, Crossfeed, Signal path, Album library (ADR-020…023 — no UI
  yet).** The engine / library / command layer for the four design-004 features, so a later UI
  run wires them.
  - **ReplayGain (option C).** A scan measures track/album loudness (reusing the analyzer's EBU
    R128 pass) and stores gain + peak in Lyra's own DB (`replaygain.sqlite`, keyed
    path+size+mtime) — **never in the audio file by default**. Modes Off/Track/Album/Auto
    (album when the queue is a full album in order); tagged/untagged preamp (default −6 dB
    untagged); clipping prevention by the peak. An attenuation is applied through the **device
    endpoint volume** when possible, so the samples stay bit-perfect; otherwise a **digital**
    gain (32-bit float + dither). A separate **"Write tags to files…"** action can write
    `REPLAYGAIN_*` tags, but it is never run by a scan and refuses the read-only music corpus.
  - **Crossfeed (headphones).** A Bauer/bs2b-style crossfeed in the DSP stage (with the EQ),
    presets Natural (default, 700 Hz/−4 dB) / Classic / Strong / Custom, **off by default** and
    remembered per output. A centred (mono) signal passes through perfectly flat; off = byte-
    identical to the bit-perfect path.
  - **Signal path.** A live source → decoder → DSP → output → device chain with a green/amber/
    grey dot per stage (green = untouched to the DAC, including ReplayGain via device volume),
    emitted on every change for the panel.
  - **Album library.** Albums grouped from tags (NFC-normalised, so Vietnamese NFD tags group
    with their NFC twin; missing tags → Unknown), with format tiers (DSD/Hi-Res/CD/Lossy),
    quality-verdict join, a filter rail (format / resolution / verdict), search over
    title/artist/composer, sort, pagination, and cover-art cached into the app folder only.
- **Audio-quality analysis engine (ADR-019, Phase B part 1 — no UI yet).** A new
  `lyra-analysis` crate decodes a track off the audio thread and measures, in one streaming
  read-only pass: a spectrogram matrix and average spectrum, the content **cutoff** vs the
  source Nyquist (upsampling), **effective bit depth** (bit-padding), a **lossy brick-wall
  fingerprint** (transcodes), the **DR** crest, **EBU R128** integrated loudness, a 4× **true
  peak**, the sample peak and clipped-sample count — then a **verdict** (Genuine / Upsampled /
  Bit-padded / Lossy transcode / Unknown) with a plain-language reason. Exposed to the app as
  `quality_analyze_track` (fast first-30-seconds pass or full track) and `quality_scan_library`
  (background scan with progress events, cancellable), results cached in `analysis.sqlite` keyed
  by path+size+mtime. **Never modifies the audio file** (proven by a byte-identity test).
  Verdicts scored **18/18 (100 %)** on a labelled synthetic + real-transcode set; loudness and
  true peak match ffmpeg within 0.2 LU / 0.1 dB. The quality UI (charts, library view) lands in
  a later part once the chart style (design-005) is chosen.
- **Stereo VU meters + a reworked deck column (feat-ui-002).** Every screen that shows the
  deck now has the shared left column, top to bottom: a **stereo VU meter panel** with live
  needles, the deck, and a **"Now playing" card** (title/artist, a real click-and-drag seek
  bar, elapsed · format · total, and **Up next**). The needles follow the real playback
  level per channel with VU ballistics (~300 ms). Metering only **reads** the PCM going to
  the device, so the bit-perfect path is untouched; the needles rest when paused/stopped and
  for native/DoP DSD. Turn the meters off in **Settings → VU meters**.
- **Per-device DSD delivery with a safe Test DoP flow (design-003).** The DSD setting is now
  per output device (**Convert to PCM**, the safe default, or **DoP**; the ASIO row is hidden
  until ASIO ships). DoP is only ever enabled after a **Test DoP** that lowers the endpoint
  volume, plays a near-silent DSD64 signal with DoP on the device, and asks you to confirm the
  DAC showed "DSD". A failed or cancelled test (or an unplugged DAC) keeps PCM; changing the
  DAC or driver prompts a re-test. Badges read **Native DSD · DSD64 via DoP ✓** or
  **DSD64 → PCM 176.4 kHz**. "Convert to PCM" is now genuinely forced even on a DoP-capable
  DAC (new `force_pcm` engine path).
- **Duplicate adds are de-duplicated.** Adding a track already in a playlist (or dropping the
  same folder twice) no longer creates duplicate rows.
- **Equalizer (ADR-018).** A 64-bit float equalizer with a **Graphic** 10-band mode
  (31 Hz … 16 kHz) and a **Parametric** mode (peak, low/high shelf, low/high pass, each
  with its own Q and a draggable curve node). Opens from the engraved **E Q** key on the
  deck or a mirror row in Settings. Presets: Flat, Bass boost, Vocal, Classical, Late
  night, plus **Save as…**; an **A/B compare** button; a **preamp** with an **auto
  headroom** meter that lowers the level so a boosted curve cannot clip.
- **Honest badge.** With EQ off the badge stays green and the output is **byte-for-byte
  identical** to the bit-perfect path. With EQ on it turns amber and says exactly what is
  happening — `Processed · EQ (64-bit float)`, or `Processed · EQ · DSD64 → PCM 176.4 kHz`
  when a DSD track is converted so the EQ can run. One click on **Bypass** restores the
  green, bit-perfect badge.
- **AutoEQ import.** Load your headphone correction with **Import ParametricEq.txt…**
  (AutoEq's own export). No profiles are bundled — the AutoEq code is MIT but its result
  files derive from third-party measurements with mixed licences, so Lyra imports yours
  rather than shipping them.

### Notes
- The EQ runs on the decode worker thread, off the real-time feeder: coefficients are
  computed off the audio path and the feeder only copies already-processed bytes. Filter
  state and dither reset at a seek. Live EQ changes apply without stopping playback (a DSD
  track reloads to re-route; a PCM track swaps its filter bank in place).
- Audio-quality detection (the task's Phase B) is **not** in this release yet — see the
  backlog.

## 1.0.2 — never released separately (included in 1.1.0)

### Fixed
- **Device change now moves the sound + four UI fixes (ux-004).** Bugs Hoai hit re-testing the
  ux-003 build:
  - **Changing the output device applies immediately (A1/R29).** Picking a device (or mode / DSD
    delivery) in Settings and pressing Apply now **re-opens the audio stream on the new endpoint
    right away, keeping the current track and position** — the engine used to open its device once
    at start, so a change only took effect on the next restart and sound stayed on the old device.
    **"Default device"** follows the Windows default live, and a chosen device that disappears falls
    back and **returns to it** when it reappears. The Windows default is never changed. Matches
    foobar2000.
  - **The side rail / bottom dock no longer covers panel content (A2/R30).** With the Equalizer open
    and the M3 side rail (or M2 dock), the menu overlapped the VU meter, turntable and Now-playing
    card. Every panel now clears the rail/dock at every size and zoom.
  - **The Settings footer is always visible (A3/R31).** Reset / Apply are never clipped by the
    bottom edge — the panel body scrolls under a sticky footer.
  - **The active menu item matches what is shown (A4/R32).** Collapsing the playlist card
    deactivates Playlists; clicking it re-opens and re-activates it.
  - **Test fixtures are real encoded audio (A5/R33).** Non-WAV test files now show real durations.
- **Six real-use bugs + a test-strategy overhaul (fix-ux-003).** Bugs Hoai hit that the fixed-screen
  gates missed because they never tested real user sequences, every menu style, or real folders:
  - **Add a folder adds its files, not the folder (B4/B5/R26/R27).** "Add folder…", a folder
    drag-drop, or a mixed files+folders drop now expands each folder into the audio files inside it
    (recursive, supported formats only, natural sort, non-audio skipped, de-duplicated). A folder is
    never added as one unplayable item, so playing never shows the raw "Access is denied (os error 5)"
    toast. File errors are humanised everywhere (access denied / missing / is-a-directory / generic);
    the engine already skips to the next track.
  - **Library scan results survive a panel switch and restart (B3/R25).** Verdicts cached in
    `analysis.sqlite` are reloaded when the Library panel opens, so switching to Playlists and back,
    or restarting, no longer drops you to the empty "Scan your music" state. Read-only on your files.
  - **Playlist count matches the list (B6/R28).** The picker's "Title · N" count stays in step with
    the rows after an add (it could read "· 0" while a row was listed).
  - **Menu rail / collapsed card layout (B1/B2/R23/R24).** With the M3 side rail, the playlist card
    no longer slides under the rail at narrow widths, and when the card is collapsed the drawer pull-
    tab stays fully inside the frame (never cut by the border) with no one-sided empty band.
  - **New test layer — user journeys (`npm run test:journeys`).** A seeded model-based random walk
    ("monkey"), a pairwise settings matrix, and directed B1–B6 journeys run the real UI across menu
    styles M1/M2/M3 × sizes × zoom, checking after every action that nothing is clipped/covered/off-
    window, the drawer is inside, counts == rows, and no raw OS error ever shows. See
    `docs/USER-JOURNEYS-TEST.md` and `docs/UI-REGRESSIONS.md` R23–R28.
- **Responsive UI overhaul (fix-ux-001).** The window can be resized, maximized and zoomed
  without the layout breaking. One opaque rounded app frame with a fixed title bar (File menu,
  status, window controls top-right) at every size; a tidy single column on narrow windows.
  - **Fills large windows by scaling up (R8/R21).** On a big or maximized window (1920×1080,
    2560×1440) the whole UI scales up proportionally so the app fills the window — bigger deck,
    text and hit targets — instead of a small panel floating in empty desktop. Below the design
    size the responsive layout is unchanged; the playlist scrolls inside its card.
  - **No playlist data loss on restart (R5).** The "keep my Default Playlist" flag is now stored
    next to the playlist database (not in the webview cache), so clearing the cache or resetting the
    webview profile can no longer wipe a playlist you filled. A manually-added playlist survives a
    restart; the transient "Open with" scratch list still clears as before.
  - A per-column empty-area check, a window-size + zoom matrix (min → 1920×1080), real-drag
    tests (volume knob, EQ faders, seek) and a device-unplug path run against the real window.
  - **Crash-safe Test DoP volume (R20).** The per-device DSD "Test DoP" lowers the DAC volume
    for an ear-safe test; it now persists the pre-test volume to disk and restores it on the next
    start or on exit, so closing or crashing mid-test can no longer leave the DAC turned down.
- **The underrun counter no longer counts silence while paused or stopped.** In WASAPI
  exclusive mode the device keeps running even when playback is paused or stopped, and Lyra
  was scoring every empty buffer as an underrun — a single 5-second pause-then-stop booked
  ~390 "underruns" on a track that never actually glitched. Lyra now counts an underrun only
  while it is actively feeding the device, so the number reflects real, audible glitches.
  Honest raw/suppressed counts are still tracked internally. (ADR-017 Part 1.)
- **DSD→PCM tracks no longer tick at the very start.** On a device without DSD support (e.g.
  the laptop's built-in codec) the first fraction of a second of a DSD track used to click a
  few times. The output now fills a full 250 ms cushion of real audio and pre-rolls the
  device buffer with music **before** starting the stream, so the driver's start-up burst
  draws from queued audio instead of an empty buffer. Measured: DSD DFF/DSF start went from
  3–4 ticks to **0**, with and without a heavy CPU load; start latency grows by the prime
  time but stays ~130 ms (well under the old target). (ADR-017 Part 2.)
- **Skipping to/from a DSD track is clean, even under load.** Lyra now caches the device's
  capabilities instead of probing the audio device twice on every DSD load (probes went from
  2 to 1, and are much faster), and the decode worker runs at a higher scheduling priority
  (MMCSS "Audio"), so a busy CPU can no longer starve the DSD conversion. A PCM→DSD→PCM skip
  went from 4–6 glitches (10–25 under heavy load) to **0**.
- Steady playback, same-spec seek/next/previous and natural gapless joins remain **0
  underruns** and bit-perfect, as before.

Not in this release: releasing the audio device on Stop (so other apps regain it and the
idle stream stops clocking silence entirely). It needs a UX decision on the brief re-open
delay when you press play again, and is tracked for a later version.

## 1.0.1 — 2026-11-27

### Fixed
- **Track length now shows and the seek bar works** with the Lyra engine (all formats, incl. DSD). The engine event fields went to the UI in snake_case (`duration_seconds`, `bit_perfect`, …) while the UI reads camelCase, so the length stayed 0:00, the seek bar and needle drop were disabled, and the bit-perfect flag was not read. Fixed with `rename_all_fields`; regression test added.
- The playlist picker count (Default Playlist · N) now updates when the list changes.
- **MP3 (and AAC/M4A, ALAC, Ogg Vorbis, AIFF) now play** in the Lyra engine. In 1.0.0 only
  FLAC/WAV/DSD decoded, so choosing an MP3 did nothing and showed no error. These formats
  are decoded by symphonia to float and quantised once to 24-bit integers (peak and RMS match ffmpeg to 0.001 dB on a test MP3). Their full parity tests against foobar2000 (P1b) are still pending; MP3 encoder delay/padding is not trimmed yet (~20-40 ms of extra silence at the start).
- Switching to the foobar2000 backend and back no longer breaks playback ("PlayAt(i) out of range"): the queue is reloaded before every play, and PLAY / NEXT / PREV on a freshly restarted engine reload the queue and play the intended track.
- A playback error (e.g. a file the engine cannot decode) now shows as a toast instead of
  failing silently.
- **Lyra no longer imports foobar2000's playlists.** Lyra is a standalone app with its own
  playlists; foobar2000's playlists show up only when you switch to the legacy foobar2000
  backend (read live). Extra "Default Playlist" copies left by the old import (incl.
  "Default Playlist (foobar2000)" / "(2)") are removed automatically; other playlists are kept.
- **Delete playlist** (🗑 next to ＋ in the playlist card, click twice to confirm). Removes
  the playlist and its items from Lyra's own store only; the Default Playlist cannot be
  deleted, and foobar2000's playlists are never touched.

## 1.0.0 — 2026-11-27

**Lyra is now a standalone high-end audio engine.** It decodes and plays FLAC, WAV and
DSD (DSF/DFF) bit-perfect over WASAPI exclusive / ASIO, and **no longer requires
foobar2000**. foobar2000 remains only as an optional, hidden legacy backend.

### Added
- **Native Lyra Engine** (Rust, one crate per service): the default and only normal
  backend. Installing Lyra alone gives bit-perfect playback.
  - **FLAC + WAV** decoding, **bit-identical to libFLAC** across the test corpus.
  - Bit-perfect output to the **WASAPI exclusive / ASIO** API boundary, with no
    resampling, mixing or digital volume along the way.
  - **DSD (DSF/DFF, uncompressed)** playback. DSD→PCM works on any device; **native DSD
    over ASIO** and **DoP over WASAPI** are implemented and unit-tested (see Pending).
  - **Gapless** playback and **cue sheet** support.
  - **Metadata, embedded artwork and playlist** parity with the previous foobar2000 path.
- **Bit-perfect badge** on the turntable showing the exact path (e.g.
  `FLAC 24/96 → 24/96 ✓`, `DSD64 → DoP ✓`, `→ shared 48k ✗`), green for bit-perfect,
  amber for a device-forced conversion. Also surfaces output underruns.
- **Settings panel** (⚙): backend, output device, output mode (exclusive / shared /
  ASIO) and DSD routing (auto / DoP / native / PCM).
- **Volume knob = device (endpoint) volume** through Windows; applied after Lyra hands over
  the samples, so the stream stays bit-perfect.
- **Playlist card**: click / Ctrl / Shift select, double-click or Enter to play, Delete to
  remove, drag to reorder (Lyra backend).
- **English UI** throughout (song titles shown as tagged), app-drawn dropdowns (native
  `<select>` popups do not open in the transparent window).
- *(Removed in 1.0.1)* **One-time, read-only import** of foobar2000 v2 playlists on first native startup, so
  returning users keep their lists. foobar2000 files are never modified.
- Single string table (`src/strings.ts`) with English (active) and Vietnamese entries,
  ready for a language toggle.
- **Output ring re-priming** on device open, seek, track change and queue reload, plus
  coalescing of back-to-back navigation (reduces underruns; see Known issues).

### Changed
- **foobar2000 cutover (P8.4):** the native engine is the default and only path a fresh
  user lands on. foobar2000 is now a hidden **Advanced / Legacy** backend; Lyra never
  launches or requires it, and launches it only when the legacy backend is explicitly
  selected and foobar2000 is actually installed.
- Switching backends always **stops the backend being left first**, so two players never
  produce sound at once.
- README rewritten around the standalone 1.0 story; requirements, install, bit-perfect
  guide and supported-format list updated to 1.0 scope.
- Version bumped to **1.0.0** (`src-tauri/tauri.conf.json`, `turntable` crate).

### Preserved (unchanged behaviour)
- *Default Playlist* rules (emptied on startup unless you added to it or it is playing;
  *Open with* and File › Open always route there and start playing).
- *Open-with* registration (HKCU only; never changes the default app) and its launch
  debounce.
- Legacy foobar2000 lifecycle: started hidden if Lyra started it, shared and left running
  if it was already open.

### Scope (1.0)
- **Formats in 1.0:** FLAC, WAV, DSF, DFF. ALAC, AIFF, MP3, AAC, Vorbis, Opus, WavPack
  and APE, plus loading foobar2000 components as an optional bridge, are **post-1.0** and
  only play through the legacy backend for now.
- **Platform:** Windows 10/11 x64 only.
- For faithful playback, keep Windows audio enhancements and spatial sound (e.g. Dolby
  Atmos) **off** on the output device (ADR-010).

### Known issues
- **DSD→PCM start-up underrun (ADR-015).** On a device **without DSD support** (e.g. the
  development laptop's built-in Senary codec), starting a DSD track through the DSD→PCM
  path produces **4–6 output underruns during roughly the first 0.5 s** of the track.
  This affects **start-up only**: once playback is running, DSD→PCM is clean, and
  **FLAC and WAV are not affected** by this one. A fix is planned for **1.0.2**.
- **Underruns on track change / seek (ADR-016).** Jumps (next/previous, seek, new queue)
  flush and refill the output ring; on the real device the refill can lag for a moment.
  30-minute real-device soak: **460 underruns over 823 transitions** (from ~3,000 before
  the 1.0 fixes). Steady playback is clean and bit-perfect; a short tick can be heard at a
  jump. Root-cause fix planned for **1.0.2**.

### Pending — hardware
Built and unit-tested, but not yet verified on real hardware because the development
laptop (built-in Senary codec) has no DSD-capable DAC:
- **Native DSD over ASIO** end-to-end on a DSD DAC.
- **DoP over WASAPI exclusive** end-to-end on a DoP DAC.
- **DAC sample-rate / DSD indicator** confirmation across rates.

### Pending — human verification
- **Loopback A/B** capture comparing Lyra's output to a reference, device-side.
- **Two weeks of daily listening** for real-world stability.

These pending items are tracked for a post-release hardware pass; they do not affect
FLAC/WAV/DSD→PCM playback, which is verified on this machine.
