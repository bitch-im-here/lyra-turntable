---
name: lyra-user-test
description: Drive the REAL Lyra Turntable window like a user to catch resize/zoom/layout/device bugs the mocked, fixed-size UI gate misses. Use when testing the app's real-window behaviour, reproducing a UX bug Hoai hit, or before reporting any UI feature done.
---

# Lyra real-app user-behaviour testing

The old UI gate ran the Vite build in Edge at ONE fixed size (1040x724) with a mocked
engine and mocked devices, so it never caught the window-resize, zoom, responsive-layout
and missing-device bugs Hoai hit 10 minutes into using the real app (fix-ux-001). This
skill tells you how to test the **real** window so those bugs can't slip through again.

Two layers, run both:

1. **Browser matrix** (`tests/ui/e2e/responsive.spec.ts`) - Vite build + mocked IPC in
   Edge. Playwright CAN set the viewport here, so it sweeps the window-size matrix and
   zoom levels and runs the automatic layout checks + screenshots. Fast, deterministic,
   always runnable: `npm run test:responsive`.
2. **Real-app CDP suite** (`tests/ui/real-app/`) - launches the actual Tauri exe with
   WebView2 remote-debugging open and connects Playwright over CDP, so tests exercise the
   real window, the real engine and real WASAPI devices: `npm run test:real-app`.

The shared automatic layout checks live in `tests/ui/real-app/layout-checks.ts` and are
used by both layers. Anthropic's `webapp-testing` skill is installed alongside this one
(`.claude/skills/webapp-testing/`) for general Python-Playwright patterns.

## Launching the real app over CDP (safely)

Use `launchRealApp()` from `tests/ui/real-app/launch.ts`. It:

- finds the built exe (`target/release/*.exe` preferred, else `target/debug/turntable.exe`;
  build with `npm run tauri build` or `cargo build -p turntable`),
- spawns it with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>`
  and connects with `chromium.connectOverCDP`,
- **isolates everything from Hoai's real profile**: a temp `WEBVIEW2_USER_DATA_FOLDER`,
  temp `APPDATA`/`LOCALAPPDATA`, and `LYRA_CONFIG_DIR=<temp>` (the app honors this for
  settings.json + playlists.sqlite - `APPDATA` alone does NOT redirect Tauri's config dir
  on Windows), and `LYRA_E2E=1` so the app skips the HKCU "Open with" registration.
- Only kill the process you started (the helper's `close()` does this). Never leave a
  window or process running.

`seedSettings` writes a `settings.json` into the temp config dir BEFORE launch - use it to
reproduce "the saved output device is missing at startup" with a bogus `deviceId` without
touching real settings.

> Driving a frameless **transparent** WebView2 window over CDP can be flaky under headless
> or GPU-constrained sessions (the webview target may crash to `chrome-error://`). Prefer a
> real interactive desktop session, and the **release** build, for the real-app layer. The
> browser matrix is the deterministic fallback for the size/zoom/layout checks.

## The matrix

- **Window sizes**: min (380x520), 1040x724, 1280x800, 1440x900, 1920x1080, and maximized
  (`SIZE_MATRIX` in `layout-checks.ts`).
- **Zoom**: 80 / 100 / 125 / 150% (`ZOOM_MATRIX`); apply with Ctrl +/-/0 (the app steps in
  0.1). Also sanity-check Windows display scaling 100/125/150/200% where a display allows.
- At each cell: screenshot every screen (main, EQ graphic, EQ parametric, settings, DSD
  test) and run the automatic checks below.

## Automatic layout checks (from `layout-checks.ts`)

- `noHorizontalScroll` - no horizontal scrollbar anywhere.
- `noOverflowBeyondWindow(sel)` - nothing clipped horizontally by the window (the preset
  box cut off on the right, a panel wider than the window).
- `noOverlap(sel)` - no two boxes overlap (fader value labels "+3.0+2.5..." running
  together, PREAMP/PRESET labels on top of each other). Run on `.eq-fv`, `.eq-fl`,
  `.eq-foot .eq-label`.
- `atMostLines(sel, 2)` - titles truncate to <= 2 lines, never one word per line. Run on
  `.title`, `.np-title`, `.eq-np`.
- `minFontSize(sel, 11)` - curated HTML text >= 11 px at 100% (exclude SVG deck labels,
  which scale with the artwork).

## Real interactions (like a normal user)

Drag the **volume knob** vertically AND circularly, mouse wheel, arrow keys, Shift = fine;
drag **EQ faders** fast; drag the **seek bar**; **double-click** tracks; **rapid next/prev**;
**add a duplicate track** (must de-dupe, no duplicate row); **switch playlists**; switch
engine **foobar2000 <-> Lyra**; open/close **Settings**; **resize while playing**. After
each, assert no stuck value, no wrong track, no stale audio, no crash, and re-run the checks.

## Device events (bug #5)

- **Saved device missing at startup**: `seedSettings` with a bogus `deviceId` + a friendly
  `deviceName`, launch, press Play. Assert a friendly toast ("... isn't connected - playing
  on <default>"), **never a raw endpoint id** (`{0.0.0...}`), and no crash.
- **Device removed during playback**: with the muted Senary endpoint (or a real Walkman),
  play a short file, remove the device. Assert the engine pauses with a friendly message,
  no crash, no raw id; on replug, playback can resume on the saved device.
- Always mute first (`lyra-probe mute on`) and restore in a `finally`. Never leave an
  endpoint muted.

## Long / odd data

Vietnamese diacritics ("Co La Remix Yanbi , Yen Le , T Akayz , DJ DSmall 1"), 200-char
titles, empty playlist, 5,000-track playlist. Assert truncation, no overlap, no slowdown.

## Escalating levels (borrowed from exploratory-test)

1. **Basic**: every control works once at the default size.
2. **Complex**: the size x zoom matrix; playlists edited while playing.
3. **Adversarial**: rapid/continuous input, missing device, huge playlist, odd titles.
4. **Cross-cutting**: resize while playing while an EQ fader drags, etc.

## Reporting

Record PASS/FAIL/PARTIAL per scenario with screenshots in
`docs/benchmarks/<date>-real-app-ux.md` (+ `img/`). A UI feature is **not done** until this
suite passes at every size/zoom with before/after screenshots (see CLAUDE.md "Definition of
done for anything with UI").


## Heuristic audit (run BEFORE reporting any UI done — Round 3)

Beyond the R-catalog rows (docs/UI-REGRESSIONS.md), every UI run must pass a heuristic audit, in
the states users actually see (idle, playing a long/Vietnamese/DSD title, EQ ON + preset + processed
badge, empty + long playlist), at every size incl. short heights (560-720) and ~1500x1080:

- **App shell:** one app frame + one fixed title bar (drag + window controls top-right) at every
  size; controls never move with the panel; transport/now-playing stay in a predictable region.
- **Layout:** shared margins, aligned sibling edges (alignedEdges), consistent gaps; one scroll
  container per region; no element clipped top/bottom by a non-scrolling parent (fullyVisible).
- **Text:** no overflow/clipping (noTextClip), titles <= 2 lines, ellipsis for long text.
- **Controls:** hit targets >= 24px (hitTargets), visible focus/hover, keyboard reachable.
- **Accessibility:** axe-core on every screen (main, EQ graphic+parametric, Settings) — 0
  serious/critical (tests/ui/e2e/heuristic-audit.spec.ts).
- **Visual regression:** Playwright toHaveScreenshot baselines per screen x breakpoint
  (tests/ui/e2e/visual-regression.spec.ts); review any diff, never blind --update-snapshots.
- **Code guideline audit:** run the `web-design-guidelines` skill on src/ and fix violations.
- **Visual review:** after the matrix, open EVERY screenshot (Read the PNG) + the contact sheet
  (docs/benchmarks/img/real-app/contact-sheet.png, built by tools/contact-sheet.mjs) and list any
  clipping/overlap/cropping; the run is NOT done until that list is empty.

Run: `npm run test:responsive` + `npm run test:real-app` + `npx playwright test --config
tests/ui/e2e/playwright.config.ts heuristic-audit visual-regression`.
