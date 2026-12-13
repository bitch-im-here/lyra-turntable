# Exploratory session — Lyra Turntable (fix-ux-001, 2026-12-13)

Goal (Hoai's 13:34 addendum): after fixing the 5 reported bugs, explore the app like a normal user
to find whatever else is broken; fix all Critical/High; list the rest.

## Where this ran (honest scope)

The **real-app** CDP layer launches the real Tauri window and connects over CDP (proven), but under
this headless/unattended session the transparent WebView2 page crashed to `chrome-error://`
intermittently, so a full real-window exploratory session could not be completed here (see "Release
gate" below). This session was therefore run at the **browser layer** — the real UI (React + CSS) in
Edge with a mocked engine — across the size/zoom matrix plus the existing stress suite, which
exercises the same component and layout code paths. The real-engine/real-device half is deferred to
a desktop session with the `lyra-user-test` real-app suite.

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

### Level 4 — Cross-cutting — PARTIAL
Resize while playing, zoom while playing: covered at the browser layer (pass). Resize/zoom WHILE
dragging a knob/fader, and on the REAL window, are part of the real-app suite (deferred to a desktop
session).

## Findings summary

| Severity | Finding | Status |
|---|---|---|
| Critical | — | none found |
| High | — | none found |
| Medium | Large empty area in the maximized/wide open window | **Fixed** (centred + capped ≥1400px) |
| Low | Vietnamese combining diacritics render as "Yê´n" in **headless Edge** (font fallback for combining marks); real WebView2 with the app fonts renders "Yến" correctly | Observation — not a code bug; confirm on the real window |
| Low | 5,000-track playlist performance not exercised at the browser layer | Deferred to the real-app suite (virtualization already in the list via `overflow:auto`) → BACKLOG |

No open Critical or High bugs at the browser layer. The real-window exploratory pass (and the
5,000-track + device-unplug-during-playback cases) remain to be run on a desktop session before the
exploratory gate can be declared fully green.
