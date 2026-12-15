# ux-005 — run report (review-2 complete)

## Status: **done** — all of Hoai's five items + the controller's review-1 and review-2 points are
implemented and tested. The mandatory **Layout & size gate passes the SAME full matrix (6 sizes × 4
zooms × every screen × M1/M2/M3 + drawer open/collapsed + deck-stays-put-across-screens) at ±2
logical px in BOTH the browser AND the real exe**, and inside the random walk. The exploratory
session on the real exe found **0 Critical/High**. The installer is built last:
`target\release\bundle\nsis\Lyra Turntable_1.0.1_x64-setup.exe` (4.64 MB).

Branch `fix/ux-005`; all committed (controller pushes). Installer not committed (large binary).

## Review-2 points (all addressed)
1. **Real-exe matrix = browser matrix.** `proportional-real.spec.ts` now runs the FULL 6 sizes (min
   800×680 / short 1280×600 / 1280×800 / 1520×1080 / 1920×1080 / 2560×1440) × 4 zooms (0.8/1/1.25/1.5)
   × every screen × M1/M2/M3 — **21 tests, same as the browser** (18 within-screen + 3 cross-screen).
   Sizes larger than the monitor are still requested; an OS clamp would be logged and the invariants
   asserted at the actual size (no clamp occurred on this machine).
2. **Resize failure FAILS, not skips.** `proportional-real.spec.ts` + `ux.spec.ts` now
   `expect(ok).toBe(true)` on a refused resize; a missing exe fails a gate run (`LYRA_GATE=1`).
3. **Drawer collapsed × every panel.** New `expectDeckStableAcrossScreens` + `deckInStage`: the deck
   stays at the SAME position (±2 logical px) across main, drawer-collapsed, EQ, Settings, Quality,
   Library, and no panel covers it — in BOTH layers. Fixed the EQ overlay inset (now `10/16/16` + M3
   left 72, matching the shell) so the deck no longer shifts 8–16 px when the EQ opens.
4. **Device case 3** (chosen device plugged in while playing on a fallback → switch + keep playing,
   "Playing on" updates): unit (`devicewatch::tests::chosen_device_plugged_in_while_playing_switches`),
   component (`app-playlist` case 3), real-exe (`device-inject` CASE 3 on two VB-CABLE endpoints).
5. **Exploratory on the real exe** (`exploratory.spec.ts`): 500+ track playlist; long Vietnamese/DSD
   titles; EQ on + processed badge at several sizes; fast screen/menu switching + resize/zoom WHILE
   PLAYING; folder add + library scan — with `frameOk` + no-raw-error + no-console-error throughout.
   **4/4, 0 Critical/High.** (One finding was a TEST-CHECK false positive — a 500+ row list's
   scrolled-off rows counted as "under the dock"; fixed with `onScreen` in the checks; R39 + regression.)
6. **Zoom = option A** (Hoai): zoom-in capped at fit, no crop/scroll/reflow. **Letterbox title bar**:
   full window width, −/□/× at the window's top-right corner (R38).

## Evidence — exact counts per layer (gate run; browser E2E_PORT=5291; real exe `LYRA_REALAPP_EMBEDDED=1 LYRA_GATE=1`)

| Gate | Command | Result |
|---|---|---|
| Rust | `cargo test --workspace` | **EXIT 0** (incl. device case-3 unit; the pre-existing flaky `coalesced_reloads` passed) |
| Component | `npm run test:ui` | **109/109** (adds device case 3) |
| Smoke | `npm run test:ui:smoke` | **24/24** |
| **Layout & size — BROWSER** | `proportional.spec.ts` | **21/21** at ±2 logical px: 18 (every screen × M1/M2/M3 × 6 sizes × 4 zooms) + 3 (deck stays put across main/collapsed/EQ/Settings/Quality/Library) |
| **Layout & size — REAL EXE** | `proportional-real.spec.ts` | **21/21** at ±2 logical px — the SAME matrix (6 sizes × 4 zooms × every screen × M1/M2/M3 + 3 cross-screen) in the real window; a refused resize FAILS |
| Layout & size — random walk | `frameOk` after every step | browser journeys **46**, real journeys:real **18** |
| Browser e2e (all) | `playwright … e2e` | **143/143** (proportional 21, stress 15, journeys 46, responsive 14, menu/ui/panels/eq/controls screens, heuristic-audit 5, visual-regression 4) |
| Real-app suite (all) | `playwright … real-app` | **56 passed, 2 skipped** (proportional-real 21, device-inject 2 incl. case 3, exploratory 4, ux size-matrix 13, journeys:real 18, persistence, device-events, device-switch A1, menu-shots). The 2 skips are the documented **manual-hardware** device-removal and a **VB-CABLE-conditional** — NOT any layout / exploratory / device-seam test, and no `test.skip` was added to pass a gate. |
| Exploratory | `exploratory.spec.ts` (real exe) | **4/4, 0 Critical/High** |
| Heuristic audit | heuristic-audit (axe-core) + visual-regression + `web-design-guidelines` on `src/` | green; web-design-guidelines = **no violations** |
| Visual review | `docs/benchmarks/img/ux-005/contact-sheet.png` (21) + `.../real-app/contact-sheet.png` (32) | **clipping/overlap/cropping list: EMPTY** |
| Installer | `npx tauri build` | `target\release\bundle\nsis\Lyra Turntable_1.0.1_x64-setup.exe` (4.64 MB), built last |

### Snapshots regenerated this round (all = intended layout change, no regression hidden)
- `tests/ui/e2e/visual-regression.spec.ts-snapshots/{main-default,main-wide,eq-panel}-win32.png` —
  review-2 deck art 455 (fits the EQ deck column after the overlay inset was aligned to the shell)
  and the aligned EQ overlay; eyeballed in the contact sheets (list empty).
- `docs/benchmarks/img/ux-005/*` + `docs/benchmarks/img/real-app/*` + `menu-001/*` — same intended changes.

## What changed (key files)
`src/App.tsx` (window-level title bar, stage/zoom, menuCompact), `src/styles.css` (appframe column +
stage-wrap, transparent top-aligned deck, fixed-height now-playing card, EQ overlay inset aligned to
the shell, deck art 455, M3 rail/eq insets), `src/quality/*` + `src/backend/*` (verdict pill, Track
path), `src-tauri/src/{devicewatch,engine,lib}.rs` (DeviceLost, inject seam, case-3 unit),
`tests/ui/real-app/layout-checks.ts` (frameSnapshot/frameOk/expectFramesStable/expectDeckStable/
onScreen), `tests/ui/e2e/proportional.spec.ts` + `tests/ui/real-app/{proportional-real,device-inject,
exploratory}.spec.ts`, `tests/ui/real-app/launch.ts` (embeddedFrontend). Docs: CHANGELOG, FIX-LOG
(flaky, device, review-1, review-2), UI-REGRESSIONS (R34–R39), BACKLOG, memory.

## Not verified / notes
- The real-exe device case-3 assertion needs ≥2 VB-CABLE endpoints (present on this laptop — it ran
  and passed); the unit + component case-3 tests prove it without hardware.
- The manual-hardware device-removal test (`device-switch.spec`) stays a documented manual test.

## Next (≤3)
1. Controller: verify the two contact sheets with Hoai, hand her the installer, push.
2. Clean this worktree's `target` after merge (disk hygiene).
3. If Hoai later wants zoom option B (content enlarges + reflows/scrolls), it is on the backlog.
