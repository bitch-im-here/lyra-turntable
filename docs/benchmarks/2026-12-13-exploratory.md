# Exploratory session — Lyra Turntable (fix-ux-001, 2026-12-13)

Goal (Hoai's 13:34 addendum): after fixing the 5 reported bugs, explore the app like a normal user
to find whatever else is broken; fix all Critical/High; list the rest.

## Where this ran

**Round 1 update:** the real-app CDP layer now runs to completion on the REAL Tauri window (the
earlier `chrome-error://` was root-caused — a `cargo` build loads the dev-server URL; the harness
now serves the frontend; it was never a crash/transparency issue — see FIX-LOG 2026-12-13 #1). So
this session was run **on the real window** (`npm run test:real-app`, verified 3×) AND at the
browser layer (`npm run test:responsive`, deterministic). The real engine + real WASAPI devices are
exercised (device-missing fallback). Only the device-removed-DURING-playback hardware case stays
manual (needs the physical Walkman).

Skills used: `lyra-user-test` (entry point) + `exploratory-test` levels + `qa-agent-claude` triage
discipline (never weaken a test to hide a defect) + `webapp-testing` patterns.

## Results by level

### Level 1 — Basic functionality (browser layer) — PASS
Transport (play/pause/next/prev), seek (sidebar + Now-playing bar), volume knob (drag/wheel/keys),
File menu, Settings, playlist select/create/clear/delete, EQ open/graphic/parametric, DSD settings +
Test DoP flow. Evidence: `test:ui` 66/66, `ui-screens` 6/6.

### Level 2 — Complex operations — PASS
Size matrix (min→1920) × main+EQ with layout checks; zoom matrix; playlists edited while playing;
EQ graphic↔parametric with filters. Evidence: `responsive.spec.ts` 7/7, `eq-screens` + `ui-screens`.

### Level 3 — Adversarial — PASS (1 Medium bug found + fixed)
Rapid next/prev/play-at, rapid playlist switching, duplicate-add de-dup, remove+reorder while
playing, seek storm, pause storm, backend switch Lyra↔foobar2000, device/mode/EQ change while
playing, fast EQ fader drags, Test-DoP cancel restores volume, device-missing fallback, raw-error
scrub. Evidence: `stress.spec.ts` 10/10, `responsive.spec.ts` device-missing, Rust `device_fallback`.
- **[Medium — FIXED] Large empty area in the maximized/wide window.** At 1920×1080 the deck floated
  left while the card was pinned right, a big empty gap between them. Fixed by capping + centering
  the content ≥ 1400 px (FIX-LOG 2026-12-13). Re-verified: `main-1920x1080.png`.

### Level 4 — Cross-cutting — PASS (real window)
On the REAL window (`tools/explore-real.mjs`): a hostile-user storm — rapid transport (Space /
←/→ ×25), a Ctrl-wheel zoom storm (×30), a resize storm (440×560 → 1920×1080 → 700×720 → …), 30
Tab presses (keyboard-only), EQ open + tab-flip ×10 + fader-drag ×8, Settings open/close ×4 — left
the app intact (452 DOM nodes, no crash, no renderer failure) with **no console errors** beyond the
benign foobar2000-Beefweb poll (foobar2000 not running). Screenshot: `img/real-app/explore-eq.png`.
Real-app suite (size/zoom matrix + real drags + device fallback) passed 3× (10 passed each).

## Findings summary

| Severity | Finding | Status |
|---|---|---|
| Critical | — | none found |
| High | — | none found |
| Medium | Large empty area in the maximized/wide open window | **Fixed** (centred + capped ≥1400px) |
| Medium | Vietnamese diacritics rendered "Yế" as "Yê´n" (fonts referenced but never loaded — runtime CDN link fails offline) | **Fixed** (bundle fonts + NFC; FIX-LOG R1 #3) |
| Medium | EQ faders cut off under the status strip at min size | **Fixed** (panel scrolls; responsive fader height; FIX-LOG R1 #2) |
| Low | VuMeter `<svg height="auto">` invalid-attribute console error | **Fixed** (removed the attribute) |
| Low | 5,000-track playlist performance not exercised | Deferred (list uses `overflow:auto`; a virtualized list is a BACKLOG item) |

**0 open Critical/High bugs.** The real-window exploratory pass is complete (survives the adversarial
storm, no crash, no errors). The remaining items are Low/deferred. Only the physical
device-unplug-during-playback case (real Walkman) and the 5,000-track perf case stay on the backlog.
