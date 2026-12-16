# ux-008 — bottom dock only + full-width panels — report

**Status:** `done`. Both changes implemented, tested (browser + real exe), installer built. Not pushed (as instructed).

Base: `main` 7d245b2. Branch: `fix/ux-008`. Commit: `f5eea88`.

## What changed

### Part 1 — menu fixed to the Bottom dock (M2)
- **Removed the "MENU STYLE" control** (Header icon bar / Bottom dock / Side rail) from Settings → Appearance (`src/settings/SettingsPanel.tsx`).
- **Dropped the dead M1/M3 code and styles:** `menu` removed from the `Appearance` type/defaults/load-save (`src/appearance.ts`); `FeatureMenu` no longer takes a `style` prop and always renders the dock (`src/menu/FeatureMenu.tsx`); App always uses `menu-m2` — removed the M1 and M3 render branches, `menuCompact`, and the `menu` arg to `stageSize` (`src/App.tsx`); deleted the `.featmenu-m1` / `.featmenu-m3` / `menu-m3` CSS and the menu-style strings (`src/styles.css`, `src/strings.ts`).
- **Migration:** the legacy `tt.menuStyle` localStorage key is simply ignored — a saved `m1`/`m3` loads as the bottom dock with **no error** (the app always renders M2).

### Part 2 — every right-hand panel is as wide as the playlist panel
- `.shell.feature` third grid track `428px` → `minmax(0, 1fr)` (`src/styles.css`), **identical to the playlist shell** (`560px 24px minmax(0,1fr)`). Settings, EQ, Crossfeed, ReplayGain, Signal path, Quality and Library now share the playlist card's left edge, right edge and top/bottom; content reflows to the wider column. The deck does not move — `stageSize` still reserves the (now notional) `railW` width and the dock height, so the deck, fit scale and ~16 px stage margins are byte-identical to ux-007; only the panel grew.
- Measured at 948×760: playlist card right edge **919 px** (left **484 px**); Settings/Crossfeed/ReplayGain/Signal path/Quality/Library/EQ all right edge **919 px** — aligned within 0 px. Was: feature panels right edge ~820 px (≈100 logical / ~190 visual px short → the empty band Hoai saw).

Files: `src/App.tsx`, `src/appearance.ts`, `src/menu/FeatureMenu.tsx`, `src/settings/SettingsPanel.tsx`, `src/strings.ts`, `src/styles.css`. Tests + docs below. Commit `f5eea88`.

## Evidence

### Component tests — `npm run test:ui`
**151 passed / 151** (14 files). Includes:
- `settings-panel.test.tsx` — new test "the MENU STYLE control is gone" (no "Menu style" group, no Header icon bar / Bottom dock / Side rail radios).
- `appearance.test.ts` (new) — a stored `tt.menuStyle` of `m1`/`m3`/`m2`/garbage loads with **no error** and leaks no `menu` field (renders as M2); defaults are `{trackChart:a2, libChart:b1}`.
- `feature-menu.test.tsx` — FeatureMenu renders `.featmenu.featmenu-m2`, emits no `.featmenu-m1/-m3`.
- Raw log: console output above; command `npm run test:ui`.

### Browser fixed-size layout — `npm run test:responsive` + `proportional.spec.ts`
All green (Edge, mocked IPC), at the fixed 948×760 **and** small-work-area 820×658:
- `proportional.spec.ts` (12 tests): relative-geometry invariant for main + collapsed + eq + settings + quality + library + crossfeed + replaygain + signalpath (bottom dock); deck stays put across screens; **new** "panels fill the playlist column (same right edge)" @ fixed and @ small-work-area — asserts every panel's right edge lines up with the playlist card within 2 px and sits in a tight window margin (new `panelRightEdgeAligned` check). Includes `tightSideMargins`, no-overlap/clip/under-dock (`expectFramesStable`), and `overlaysOnTop` (File menu + playlist dropdown).
- `responsive.spec.ts` (18 tests): main + EQ at both sizes, Vietnamese fonts, zoom-disabled, device-missing. (Fixed a stale EQ opener — ui-007 removed the deck EQ key; EQ opens from the dock now.)
- `menu-screens.spec.ts` (4), `overlays.spec.ts`, `panels-menu.spec.ts` — green (updated to bottom dock only).

### Real exe — `tests/ui/real-app/proportional-real.spec.ts`
Built `lyra.exe` and drove the **real Tauri window over CDP** — CDP was **not** blocked here. **12 passed / 12**: relative-geometry for every screen (main/collapsed/eq/settings/quality/library/crossfeed/replaygain/signalpath) at the fixed + small-work-area sizes × zoom, deck-stable-across-screens, window-is-fixed (not resizable/maximizable, no zoom, no maximize button), small-work-area fallback — all with the bottom dock. Threw-away profiles; only test-spawned processes were started/killed (by handle). No stray `lyra.exe` left; Hoai's app untouched.

### Screenshots (948×760) — `target/cc-runs/ux-008/`
- `panel-settings-948x760.png`, `panel-eq-948x760.png`, `panel-signalpath-948x760.png`, `panel-library-948x760.png` — each panel fills to the right edge, aligned with the deck/dock; no MENU STYLE control; bottom dock present. Visually reviewed: **no clipping / overlap / cropping**. (The Library/Signal-path pre-scan states have content-driven empty space below the content — unchanged by ux-008, not a width issue.)
- Regenerated `docs/benchmarks/img/{main,eq}-{fixed,small-work-area}.png` and `docs/benchmarks/img/panels/m2-*.png` reflect the new bottom-dock default.

### Installer
Built last, after the gates above: `target/release/bundle/nsis/Lyra Turntable_1.0.1_x64-setup.exe` (4.65 MiB) and `target/release/lyra.exe`. Release Rust build finished in 5m38s, exit 0 (`target/cc-runs/ux-008/tauri-build.log`). **Not installed over Hoai's app; not pushed.**

## Docs updated
- `docs/FIX-LOG.md` — ux-008 panel-width + menu-removal entry, and the responsive EQ-opener tooling fix.
- `docs/UI-REGRESSIONS.md` — R55 (panels fill the playlist column) + R56 (menu fixed to bottom dock; M1/M3 retired).
- `CHANGELOG.md` — ux-008 under 1.1.0 unreleased.

## Not verified / notes
- **Full release gate NOT run** (per CLAUDE.md "Test scope" — this is a targeted change). Ran only the suites the change touches: component, browser layout, and the real-exe layout spec.
- **`visual-regression` baselines are now stale** (`main-*`, `eq-panel`) because the **default menu changed m1→m2**. They need a *reviewed* refresh before a real release — not done here (the ux-008 screenshots are the evidence). Recorded in R56 + FIX-LOG.
- Pre-existing stale test fixed: `menu-screens.spec.ts` expected `>= 4` window controls; the window has 3 (ux-006 removed maximize). Corrected to `>= 3`.
- The `railW` LAYOUT constant is now "notional" (kept only to preserve the deck geometry/margins); documented in `App.tsx`.

## Next (≤3)
1. Controller: review the 4 panel screenshots + regenerate/approve the `visual-regression` baselines (main/eq) for the bottom-dock default, then push `fix/ux-008`.
2. Optional: hand the installer (`Lyra Turntable_1.0.1_x64-setup.exe`) to Hoai to confirm the panels in her real install.
3. Optional cleanup: remove the now-orphaned `docs/benchmarks/img/panels/m1-*.png` / `m3-*.png` evidence shots (no longer regenerated).
