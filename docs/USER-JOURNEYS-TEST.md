# User-journey test catalog (fix-ux-003)

Why this exists: all 7 gate rounds before fix-ux-003 were green, yet Hoai's re-test found 6 bugs
(B1–B6). The gap was that the gates checked a few **fixed screens** with the **default settings** and
a **fixture playlist** — never the real sequences a user performs, nor every menu style, nor real
folders. This catalog enumerates the user actions and the invariants that must hold **after every
action**, for **every menu style (M1/M2/M3)** and **every panel**, across the window-size matrix and
zoom levels. It is enforced by `npm run test:journeys` (T2 monkey walk + T3 pairwise matrix + B1–B6
directed journeys) and is part of the Release gate.

## How it runs (layers)

| Layer | What | Where |
|---|---|---|
| **T1** | This catalog: actions + invariants | this file |
| **T2** | Seeded model-based random walk ("monkey"): 160+ actions/seed across menu styles × sizes × zoom; invariants after each step; a failure prints the minimal reproducing sequence + a screenshot; seeds that ever fail are kept as fixed regressions | `tests/ui/e2e/journeys.spec.ts` |
| **T3** | Pairwise combinatorial matrix over the layout-affecting settings (menu style × chart style × VU × EQ × size × zoom): every pair covered at least once, full invariants + screenshot | `tests/ui/e2e/journeys.spec.ts` |
| **T4** | Real-folder fixtures (nested folders, mixed formats flac/wav/mp3/m4a/dsf, non-audio, Unicode/Vietnamese names, read-only file, empty folder); in the browser via the mock expand/dialog, and in the REAL exe through the real IPC + the real webview drag-drop event; folder expansion also proven byte-exactly by Rust `library::expand_tests` | `tests/ui/e2e` mocks; `tests/ui/real-app/journeys.spec.ts`; Rust unit tests |
| **T5** | Regression rows R23–R28 (one per bug), each with an automated check, run for every menu style and panel | `docs/UI-REGRESSIONS.md` |

Two layers run the SAME invariants (`tests/ui/real-app/layout-checks.ts`):
- **Browser** (`npm run test:journeys`): the mocked Vite build in Edge/Chromium (real CSS, close to
  WebView2; mocked Tauri IPC) — fast, deterministic, part of `test:e2e`.
- **Real exe** (`npm run test:journeys:real`, part of `test:real-app`): the built production exe over
  CDP, where Hoai's bugs actually happened. The monkey (seeds 1/7/42/100/200, one menu style per seed
  covering M1/M2/M3) walks the real window across sizes (min, 1280×800, 1920×1080) and zoom; folders
  are added through the real IPC (`playlists_add` → the real Rust `expand_paths`) and the real webview
  `tauri://drag-drop` event (the "Add folder…" menu opens a native OS dialog that can't be driven over
  CDP); Hoai's three exact sequences (scan→switch→back→restart, add-folder, M3 rail) are directed
  tests. The real layer caught a bug the browser layer could not: the B3 cache restore failed under
  `React.StrictMode` (main.tsx) because a persisted ref guard skipped the second strict-mode effect
  run — fixed by removing the guard.

## Actions (the model)

Every one of these is a state transition a normal user makes. The monkey draws from this set; the
directed journeys exercise the bug-specific ones.

- **Navigate:** switch to each panel/menu item (Playlists, Equalizer, Crossfeed, ReplayGain, Signal
  path, Quality, Library, Settings) via click, the `1`–`7`/`,` keys, and `Esc`-to-playlists.
- **Drawer:** open/close the playlist drawer (collapse/expand the card).
- **Transport:** play / pause / next / prev / seek / volume up+down — rapidly and repeatedly.
- **Playlist edit:** add files; add a folder; drag-drop files / folders / mixed; remove a row; clear;
  **re-add the same folder/track (must dedup — no duplicate rows)**; create / rename / delete / switch
  playlist; reorder by drag.
- **Library:** scan a folder; cancel a scan; switch away and back (results must persist); restart.
- **Window:** resize across the matrix; maximize / restore; zoom in / out / reset (0.8/1/1.25/1.5).
- **Settings:** change menu style (M1/M2/M3); change chart style; toggle VU; change device / mode /
  DSD / EQ with the pending → Apply / Cancel flow.
- **Device:** unplug / replug the output device (friendly fallback, auto-return).
- **Lifecycle:** restart the app (state must be preserved).

## Invariants (checked after EVERY action)

A step passes only when all of these hold (helper in parentheses):

1. **No clipped / covered / off-window control or text.** No horizontal scroll (`noHorizontalScroll`);
   nothing past the viewport (`noViewportOverflow`); the title bar + window controls are inside and
   hit-testable (`titleControlsHittable`); no deck/card content under the M3 rail (`notCoveredByMenu`),
   and the M2 dock keeps list clearance (`dockClearance`); the deck column never clips (`noClip`);
   titles ≤ 2 lines (`atMostLines`); the card never collapses to a sliver (`cardWidthAtLeast`).
2. **Drawer handle fully inside the window** at any size/menu style (`drawerInsideWindow`).
3. **State preserved across panel switches and restart** — playlist items, selected playlist, scan
   results (B3), settings. (Directed journeys assert the specific cases.)
4. **Counts == rows** — the picker's "Title · N" equals the rows shown (`countsMatchRows`).
5. **No raw OS/Rust/endpoint error** in any toast or status (`noRawError`); **no console error**
   (`noConsoleErrors`).
6. **Audio files byte-identical** — every library/quality/playlist/settings action is app-side only;
   proven separately by the Rust read-only corpus tests and the analysis-cache read-only tests (the
   default path never writes, retags, renames or re-encodes a user file).

## Bug → journey map (R23–R28)

| Bug | Journey | Invariant that now catches it |
|---|---|---|
| B1 | collapse the card with the M3 rail at 1280×800 | `drawerInsideWindow`, `notCoveredByMenu`, no empty band |
| B2 | narrow window with M1/M2/M3 | `notCoveredByMenu` (rail), `dockClearance` (dock), no h-scroll |
| B3 | scan → switch panel → back → restart | Library shows "Scanned N files", not the empty state |
| B4 | Add folder / drag folder | files added (not the folder), natural sort, dedup |
| B5 | play a folder item / unreadable file | `noRawError`; humanised message; engine skips to next |
| B6 | after any add/remove/clear/folder-add | `countsMatchRows` |

## Maintenance

- Every new UI bug gets a new R-row in `docs/UI-REGRESSIONS.md` **and** a new action/invariant here
  the same day, with an automated check that runs for every menu style and panel.
- A monkey seed that ever fails is pinned as a fixed-sequence regression test.
