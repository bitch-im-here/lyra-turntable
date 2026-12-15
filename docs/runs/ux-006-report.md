# ux-006 — run report

**Branch:** `fix/ux-006` (base `main` baa4aaf). **Not pushed** (per CLAUDE.md the executor never pushes).
Includes the controller's review-1 change of direction (2026-12-15 22:01): the wide-window + zoom work
is dropped for a **fixed window size**.

## Status: `done` — all four fixes implemented and verified in all three layers (browser, engine, real exe); every release gate green; installer built last.

**Installer (built LAST, all gates green):**
`target/release/bundle/nsis/Lyra Turntable_1.0.1_x64-setup.exe` (4.65 MiB). Not installed (Hoai installs
builds herself). Not pushed.

## What changed (commits on `fix/ux-006`, newest last)
- `5ef498f` fix(ux-006 #1c): pause/resume takes effect in ms, not 2-3 s
- `2581da7` fix(ux-006 #1b): signal path tells the truth about the output stage
- `ef2acb3` fix(ux-006): fixed-size window (no resize/zoom) + File menu & popovers on top
- `f3e1096` test(ux-006 #1b/#1c): real-exe shared-mode signal path + VB-CABLE pause loopback
- `c1e8ce7` docs(ux-006): CHANGELOG / FIX-LOG / UI-REGRESSIONS / ROADMAP / README
- `ebf28a2` test(ux-006): fixed-size contact sheets + regenerated visual baselines/images

### The four fixes
1. **File menu hidden → overlays on top (R47).** Root cause: `.titlebar { overflow:hidden }` clipped the
   File dropdown (which extends below the 44 px bar) and the scaled stage's `zoom` stacking context sat
   over it, so only a thin sliver showed. Fix: new `src/Popover.tsx` renders window-level menus in a
   portal (position:fixed, flip/shift on-screen, high z-index) with full keyboard nav; in-stage dropdowns
   (playlist/device/EQ preset) flip UP + cap height so a long list near the bottom stays visible.
   `index.html` declares the app icon (kills a stray `/favicon.ico` 404). New `overlaysOnTop` invariant.
1b. **Signal path output truth in WASAPI shared (R49).** The Output row read "bit-perfect / exclusive · no
   dither" in shared mode (the Windows mixer owns the samples). Fix: the engine records `output_shared`
   and `signalpath::build` marks the Output stage processed + the verdict non-bit-perfect in shared mode
   ("WASAPI shared · Windows mixer"); the frontend derives the chip/table from the real backend detail.
1c. **Pause/resume ≤ 100/150 ms (R50).** Pause only stopped the producer; the ~2 s decode ring drained, so
   audio kept playing 2-3 s. Fix: Pause now fades ~12 ms then `IAudioClient::Stop` (freezes clock+buffers,
   exact position kept); resume `Start`s + fades in. Bit-perfect (no DSP) unchanged.
2 → review-1. **FIXED window size (R48).** The wide-window elastic panel + zoom was built and green, then
   Hoai (22:01) chose a fixed 1180×760 window: not resizable/maximizable, no zoom, small-work-area shrink
   once at startup. Dead zoom/wide-window/resize/maximize code removed.

## Evidence

### 1c — pause/resume latency, real exe, VB-CABLE loopback (10 repeats, both modes)
`target/cc-runs/ux-006/pause-loopback-{shared,exclusive}.json`:
| | before | after (measured) |
|---|---|---|
| **pause → silence** | ~2000 ms (the 2 s decode ring; Hoai saw 2-3 s) | **~44 ms** (shared, bias-corrected; raw median 75 ms − 31 ms VB-CABLE loopback bias) |
| **resume → sound** | laggy (same ring) | **~10 ms** (shared, bias-corrected; raw median 41 ms) |
| **engine position advance over ~250 ms after pause** | — | **0 ms in all 20 cycles** (both shared and exclusive) — the device stops clocking frames within the ~100 ms sample resolution |
Exclusive's acoustic edges were unreliable (the "CABLE In 16 Ch" endpoint opens 16-channel in exclusive,
so a stereo envelope mis-reads it) — the engine position-freeze (0 ms) is the proof there. Both ≤ targets.

### Engine / Rust (cargo)
- `signalpath::tests` 7/7 (incl. `shared_output_is_never_bit_perfect_even_with_dsp`, `exclusive_… no_dither`).
- `lyra-engine` `pause_resume_signals_sink_and_keeps_position`; full `lyra-engine` 57 + `lyra-output` 59.
- `lyra-output` `fade_tests` 6/6 (per-format gain ramp S16/S24/S32/F32, monotonic fade to/from zero).
- `cargo test --workspace`: **41 test binaries, all ok, 0 failed** ; `cargo check --workspace`: **pass**.

### Browser layer (Vite + mocked engine)
- `npm run test:ui` (component): **127 passed** (incl. shared-mode SignalPathView R49; zoom-disabled test).
- `npm run test:ui:smoke`: **24 passed**.
- `npm run test:e2e` (full): **146 passed, 0 failed, 0 flaky** (11.8 min) — proportional (fixed size +
  small fallback × every screen × M1/M2/M3 × drawer, + overlaysOnTop), responsive (incl. zoom-disabled),
  overlays, menu/panels/stress/eq/ui/controls, heuristic-audit, visual-regression (baselines regenerated
  for the fixed size), journeys T1/T2/T3.

### Real exe (CDP, desktop + VB-CABLE available on the laptop)
- overlays: File menu + playlist dropdown on top & clickable at every size (R47 real layer).
- dsp-panels: crossfeed/RG signal path + **shared-mode Output never bit-perfect/exclusive** (R49 real layer).
- pause-latency: the loopback measurement above.
- Core real-app suite (`proportional-real`, `exploratory`, `ux`, `journeys` T2, `device-switch/events/
  inject`, `persistence`, `dsp-contact`, `overlays`): **63 passed, 2 skipped** (hardware-conditional
  device cases), 0 failed (4.7 min). Includes: every screen × M1/M2/M3 × {fixed, small} with
  overlaysOnTop; **window is fixed** (`is_resizable`/`is_maximizable` false, no maximize button,
  Ctrl-zoom/wheel/double-click no-op); the small-work-area composition fits; deck stays put across screens.
- dsp-panels + pause-latency (above) run separately: all passed.

### Visual review
Fixed-size contact sheets, every screen × M1/M2/M3 — **browser** `docs/benchmarks/img/ux-005/contact-sheet.png`
(36 shots) and **real exe** `docs/benchmarks/img/ux-006-real/contact-sheet.png` (27 shots). Reviewed both:
**no clipping, overlap or cropping — empty problem list.**

## Not verified
- 2 real-app device tests skipped (hardware-conditional — e.g. a second cable / specific endpoint state);
  the device policy is covered by the Rust `devicewatch::tests` + component tests.
- Exclusive-mode pause latency was proven by the engine position-freeze (0 ms advance in all cycles); its
  acoustic VB-CABLE edges were unreliable because "CABLE In 16 Ch" opens 16-channel in exclusive (a stereo
  envelope mis-reads it). Shared mode gives the acoustic numbers above.

## Next
1. Controller: review the fixed-size visual baselines (changed from the superseded wide-window layout) and
   the two contact sheets (`ux-005`, `ux-006-real`), then **push** (`git push` is denied to the executor).
2. Hand the installer to Hoai (`Lyra Turntable_1.0.1_x64-setup.exe`) for her to install.
3. Backlog note for Hoai's sign-off: the one-time small-work-area shrink uses `currentMonitor().size` minus
   a 48 px taskbar margin (a simple work-area approximation, per "keep it simple"); revisit only if a real
   small screen mis-fits.
