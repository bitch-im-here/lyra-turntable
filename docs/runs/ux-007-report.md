# ux-007 — tighten the fixed window to the content (report)

**Status:** `partial` — the fix is implemented and verified in the **browser layer**; the
**real-exe (CDP) layer and its 3 screenshots are BLOCKED** in this run because the Tauri/WebView2
window could not expose a remote-debugging (CDP) endpoint here (no usable desktop session for the
automated harness). The browser layer is the runnable half and is fully green. Per the targeted
scope (controller, 2026-12-16 00:47) I did **not** run the full release gate / cargo / exploratory.

## What changed
- **Window 1180×760 → 948×760** so `window = composition (916 logical px) + 16 px` on each side
  (`src-tauri/tauri.conf.json`, `src/App.tsx` `DEFW`). Not resizable/maximizable, no zoom, same
  small-work-area shrink (recomputed for 948:760).
- **Every menu style renders at the same width** → the same tight margin. The canvas keeps a
  constant `stageW/stageH` ratio, so the height-limited fit width is menu-independent: the base
  width always reserves the M3 rail band, and M2 (taller for its bottom dock) has its width scaled
  up by the same factor. The playlist/feature column is now a `1fr` grid track that absorbs the
  spare width — **no deck/panel is rescaled** (`src/App.tsx stageSize`, `src/styles.css .shell`).
- **Drawer collapsed** stays a centred deck-focus view (symmetric breathing room, R8) — the one
  state not at the tight 16 px.
- **M1 header menu is icon-only at the fixed width** (`menuCompact` threshold 960): eight labelled
  buttons + File + window controls don't fit in 948. Labels are hidden **sr-only** (clip, like the
  M3 rail), not `display:none`, so each icon keeps its accessible name ("Settings"/…) for screen
  readers and name-based tests.
- Updated the fixed-size test matrix to 948×760 + small-work-area 820×658 and added the new
  **`tightSideMargins`** invariant.
- Commits: `e221f4d` (WIP: window + stageSize + ratio + M2-EQ fix + tests + docs),
  `8720fcd` (M1 compact labels sr-only, capture viewport 948×760).

## Evidence

### Old vs new window size
| | width | height |
|---|---|---|
| old (ux-006) | 1180 | 760 |
| **new (ux-007)** | **948** | **760** |

### Measured outer margins per menu style (browser, 948×760; `target/cc-runs/ux-007/measure.mjs`)
| menu | drawer | fit scale | rendered width | left | right | top | bottom |
|---|---|---|---|---|---|---|---|
| M1 | open | 0.833 | 916 | **16** | **16** | 44 (title bar) | 0 |
| M2 | open | 0.780 | 916 | **16** | **16** | 44 | 0 |
| M3 | open | 0.833 | 916 | **16** | **16** | 44 | 0 |
| M1 | collapsed | 0.833 | 559 | 194 | 194 | 44 | 0 | (deck-focus, centred breathing room — R8) |
| M2 | collapsed | 0.780 | 559 | 194 | 194 | 44 | 0 |
| M3 | collapsed | 0.833 | 559 | 194 | 194 | 44 | 0 |

All open states: side margins **16 px, equal** → inside the new 10–20 px invariant. Deck fit scales
are **unchanged from ux-006** (M2 was always 0.78; M1/M3 0.833).

### M2 EQ clip (controller's flagged item) — FIXED
The intermediate "squeeze M2 to M1/M3 height" attempt clipped the M2 EQ deck by ~45 px (dock +
status strip + deck stack didn't fit). The shipped fix keeps M2 at its natural (taller) height and
widens it proportionally instead, so nothing is squeezed: M2 EQ now has **−13 px** overflow (i.e. a
13 px gap, no clip) — same as M1/M3. Measured with `target/cc-runs/ux-007/eqmeasure.mjs`. The check
was **not loosened** and the deck was **not scaled**.

### Targeted browser tests (the fixed-size layout checks for every screen × M1/M2/M3 × open/collapsed)
- `tests/ui/e2e/proportional.spec.ts` — relative-geometry + **new `tightSideMargins`** (10–20 px,
  collapsed exempt as deck-focus) + overlaps/clip (`frameSnapshot`) + overlays-on-top, per screen ×
  menu × drawer × {948×760, 820×658}: **30/30 passed** (clean re-run after the sr-only fix, 2.1 min).
- Re-run of the 10 M1 tests after the sr-only fix: **10/10 passed**.
- `tests/ui/e2e/responsive.spec.ts` (main + EQ at both sizes, + `tightSideMargins`): passed in the
  combined run.
- Screens covered: main, collapsed, eq, settings, quality, library, crossfeed, replaygain, signalpath.

### Screenshots
Real-exe screenshots are **blocked** (see Not verified). Browser-layer stand-ins at the exact
948×760 window (DPR 2) are in `target/cc-runs/ux-007/`:
`browser-m1-main.png`, `browser-m2-eq.png`, `browser-m3-main.png` (visually identical to the exe —
the only code difference since the exe was built is the sr-only a11y fix, which does not change pixels).

## Not verified (blocked)
- **Real-exe fixed-size layout spec + the 3 real-exe screenshots.** Launching the built
  `target/release/lyra.exe` with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port`
  started the process but the CDP endpoint refused connection (`ECONNREFUSED 127.0.0.1:<port>`) —
  WebView2 remote debugging / the window is not reachable from this automated session. The spawned
  process was killed by PID. This is the CLAUDE.md "no desktop session for the real-app layer" case.
  The controller/Hoai should run `npm run test:real-app` (just `proportional-real`) and capture the
  three shots on a real desktop.
- Full release gate, cargo, exploratory — intentionally **not run** (targeted scope).

## Installer
Rebuilt at the end with `npx tauri build` (exit 0) — the production frontend (948×760 + sr-only
fix) is baked in:
`target/release/bundle/nsis/Lyra Turntable_1.0.1_x64-setup.exe` (4.64 MiB, 01:15) and
`target/release/lyra.exe` (01:15). Because the real-exe gate is **blocked here**, the installer is
**built but NOT verified in the real window** — do a real-window check before handing it to Hoai.

## Next
1. On a desktop: `npm run test:real-app` (proportional-real) + capture M1 main / M2 EQ / M3 main.
2. Confirm the installer opens at 948×760 with ~16 px side margins in all three menu styles.
3. If Hoai wants M1 labels back, the window would have to be ≥ ~1120 wide (breaks the ≤20 px margin)
   — a product call.
