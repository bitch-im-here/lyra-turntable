# Real-app UX evidence — fix-ux-001 (2026-12-13)

Evidence for the five UX bugs Hoai hit 10 minutes after installing the 13:12 build, plus the
new real-app user-behaviour suite that would have caught them. Screenshots are in
`docs/benchmarks/img/` and come from the responsive browser matrix (Edge, the Vite build at the
real window sizes) unless noted. The real-app CDP layer (real Tauri window) is wired and launches
+ connects, but full execution is deferred to a desktop session (see "Not verified").

## Automatic layout checks (run at every size)

At each window size the suite asserts, on the rendered DOM:

| Check | What it catches | Result |
|---|---|---|
| `noHorizontalScroll` | the horizontal scrollbar Hoai saw on the narrow EQ | PASS at all sizes |
| `noOverflowBeyondWindow` | the preset box cut off on the right; panels wider than the window | PASS |
| `noOverlap(.eq-fv)` | fader value labels "+3.0+2.5+1.5…" running together | PASS |
| `noOverlap(.eq-fl)` | frequency labels running together | PASS |
| `noOverlap(.eq-foot .eq-label)` | PREAMP / PRESET overlapping | PASS |
| `atMostLines(.title/.np-title/.eq-np, 2)` | long title breaking one word per line | PASS |

Command: `npm run test:responsive` → **7/7 passed**.

## Window-size matrix (bug #1 resize, bug #3 responsive)

| Size | Main | EQ | Checks |
|---|---|---|---|
| min 380×520 | `img/main-min.png` | `img/eq-min.png` | PASS — card stacks below the deck; EQ deck hidden, panel owns the window, faders evenly spaced |
| default 1040×724 | `img/main-default.png` | `img/eq-default.png` | PASS — unchanged from the approved layout (+ new maximize button) |
| 1280×800 | `img/main-1280x800.png` | `img/eq-1280x800.png` | PASS |
| 1440×900 | `img/main-1440x900.png` | `img/eq-1440x900.png` | PASS |
| 1920×1080 | `img/main-1920x1080.png` | `img/eq-1920x1080.png` | PASS |

The narrow EQ (`img/eq-min.png`) is the direct before/after for Hoai's screenshot: the title now
truncates to 2 lines, the fader value + frequency labels no longer overlap, PREAMP/PRESET stack,
the preset box is not clipped, and there is no horizontal scrollbar.

## Zoom matrix (bug #4)

Ctrl +/−/0 and Ctrl+wheel; persisted; clamped 0.6–2.0.

| Zoom | Screenshot | Check |
|---|---|---|
| 0.8 | `img/zoom-0.8.png` | PASS, no h-scroll |
| 1.0 | `img/zoom-1.png` | PASS |
| 1.3 | `img/zoom-1.3.png` | PASS |
| 1.6 | `img/zoom-1.6.png` | PASS |

(125/150% display-scaling levels are swept visually by the real-app suite; the browser matrix
asserts the 0.1-step zoom values exactly.)

## Volume knob (bug #2)

Verified by `tests/ui/component/turntable-knob.test.tsx` — **11/11 passed**: vertical drag, mouse
wheel, arrow keys, **Shift = fine** (wheel 0.01, arrows 0.01), **Home/End = 0/100**, value tooltip
while dragging appears/disappears, 0..1 clamp, and no-op + disabled under the bit-perfect lock.
Circular drag is exercised by the real-app `ux.spec.ts` (needs a real SVG matrix).

## Device missing / friendly messages (bug #5)

- `img/device-missing.png` — the friendly toast "Sony Audio isn't connected — playing on Speakers
  (Senary Audio)." with **no raw endpoint id**.
- `cargo test -p turntable --lib` → `engine::device_fallback` **4/4**: a raw
  `{0.0.0.00000000}.{…}` is scrubbed; non-device errors pass through; the default device is never
  overridden; the `deviceFallback` payload is camelCase.
- `native-backend.test.ts` **8/8**: `friendlyEngineError` / `isDeviceError` mapping.
- `responsive.spec.ts` asserts both the friendly fallback toast and that a raw device error coming
  through is scrubbed to "… no longer available."

## Test totals (this run)

| Suite | Command | Result |
|---|---|---|
| TypeScript | `tsc --noEmit` | PASS |
| Component (Vitest) | `npm run test:ui` | 66/66 |
| Browser e2e (existing) | `playwright … ui-screens` | 6/6 |
| Responsive matrix (new) | `npm run test:responsive` | 7/7 |
| Rust lib (app crate) | `cargo test -p turntable --lib` | 21/21 (incl. 4 new) |
| Rust compile | `cargo check -p turntable` | PASS |
| Production build | `npm run build` | PASS |

## Round 1 update — now verified on the REAL window

- **Real-app CDP suite runs to completion** on the real Tauri window, verified **3×** (10 passed, 1
  manual-hardware skip each): size matrix min→1920, zoom 80/100/125/150%, volume knob
  (vertical+circular+wheel, device volume captured + restored), seek/double-click/next-prev/switch
  playlist, EQ fader drag. Screenshots in `docs/benchmarks/img/real-app/`. The earlier
  `chrome-error://` was root-caused (dev-server URL, not a crash — FIX-LOG R1 #1).
- **Device-missing fallback on the REAL engine**: `img/real-app/device-missing-fallback.png` shows
  "Sony Audio isn't connected — playing on Speakers (Senary Audio)" from real WASAPI enumeration.
- **Device hot-plug watcher** (`IMMNotificationClient`): pure policy unit-tested (5 simulated
  events); auto-switch-back wired + e2e-asserted.
- **Installer built**: `target/release/bundle/nsis/Lyra Turntable_1.0.1_x64-setup.exe` (4.35 MiB),
  after all Release gates green. The production `lyra.exe` loads the embedded frontend
  (`tauri.localhost`, 449 nodes) with no dev server — a real installed user never hits the dev-URL.

## Still not verified (hardware / manual)

- **Device removed DURING playback** and physical replug: needs the real Walkman (the watcher logic
  + missing-at-start are tested; the physical unplug case is a skipped placeholder).
- **Windows display-scaling 100/125/150/200%** on a real monitor (the app respects OS scaling; the
  UI zoom covers the preference axis).
- **5,000-track playlist performance** (BACKLOG — the list uses `overflow:auto`; virtualization is a
  polish item).
