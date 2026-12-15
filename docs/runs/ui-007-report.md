# ui-007 — implement design-006 (transport-in-card · no deck EQ key · Cassette player)

**Status:** done — every targeted gate is green and the installer built. Implements the approved
design-006 with Hoai's corrections: 01:32 (label-only shrink) was superseded by 01:41 (a bolder,
FLAT 1980s cassette with Orange/Black+red colourways).

## What changed

New source:
- `src/VolumeKnob.tsx` — the deck volume knob extracted into ONE reusable component (vertical +
  circular drag, wheel, keys, Shift-fine, bit-perfect lock) so both decks share it, byte-identical.
- `src/CassetteDeck.tsx` — the flat cassette (see below).
- `src/LedMeter.tsx` — segmented stereo LED meter.
- `src/player.ts` — `PlayerPrefs` (style / colour / meters) + a synchronous localStorage read.
- `tests/ui/component/player-style.test.tsx`, `tests/ui/e2e/player-style.spec.ts` — the new tests.

Changed source:
- `src/Turntable.tsx` — removed the "E Q / ON" plinth key and the PREV/PLAY/NEXT plinth transport;
  moved the 33/45 speed switch + POWER lamp into the freed lower-left corner (nothing else moved);
  now renders `<VolumeKnob>`.
- `src/NowPlaying.tsx` + `src/styles.css` — PREV · PLAY/PAUSE · NEXT on the title row (Option A):
  cream keys, **no extra card height** (card stays 160 px), long title truncates with an ellipsis,
  focus rings + aria-labels ("Previous"/"Play"→"Pause"/"Next") kept.
- `src/DeckColumn.tsx` — selects Turntable/Cassette and VU/LED from the prefs; wires the card
  transport to `p.prev`/`p.playPause`/`p.next`.
- `src/settings/SettingsPanel.tsx` + `src/strings.ts` — Settings → **Player** (style / colour /
  meters) in the Apply/Cancel batch; Colour shows only for Cassette; choosing Cassette defaults the
  meter to Segmented LED (Turntable → Needle VU). Persisted via `settings_set`.
- `src/App.tsx` — holds the player prefs, reads them synchronously (localStorage mirror) and
  confirms via `settings_get`, passes them to both the main deck and the EQ-overlay deck.
- `src-tauri/src/settings.rs` — `playerStyle` / `cassetteColour` / `meterStyle` fields
  (serde `default`, so old settings files still load) + a round-trip unit test.

**Cassette (original art, no real brand):** flat charcoal shell with corner screw dots, a trapezoid
bottom edge and white guide holes; a thin white index strip (~20 % height) carrying the handwritten
track title; one bold **Orange** (default) or **Black** band across the full width holding a black
reel window (black left reel, white right hub — both spin only while playing, freeze on pause), a
tape-window strip, our own big **LYRA** / **C-90** lettering, a tiny "TYPE I · NORMAL · 120 µs" line
and a "SIDE A" box. No Philips / Compact Cassette / SQ-C / brand name, logo or copied layout
(asserted by a test). It is a cosmetic skin — the decode→output path and bit-perfect badge are
untouched; the cassette is centred in the deck with dark deck around it (deck frame size unchanged).

Commit: `3cc27de feat(ui-007): design-006 — transport in card, no deck EQ key, Cassette player`.

## Evidence (every number measured in this run)
- **tsc** (`tsc --noEmit`): clean (exit 0).
- **Frontend build** (`vite build`): clean (built in 4.3 s).
- **Component tests** (`npm run test:ui`): **145 passed / 0 failed** (13 files), including the new
  `player-style.test.tsx` (**18**): NowPlaying transport names/toggle/handlers/group; Turntable has
  no EQ or transport buttons (only the Volume slider) + POWER/33/45 present; CassetteDeck renders
  LYRA/C-90/SIDE A, reels spin only when playing, colourway orange vs black, long title ellipsis, no
  real-brand strings; LedMeter accessible L/R + more segments at higher level + rests at zero;
  Settings → Player shows the 3 controls, Colour only for Cassette, Cassette defaults meters to LED,
  pending-until-Apply + persist + onPlayerChange + Reset.
  Raw log: `target/cc-runs/ui-007/… ` (vitest "145 passed").
- **UI smoke** (`npm run test:ui:smoke`): **24 passed / 0 failed** (transport names unchanged).
- **Browser fixed-size layout** (`player-style.spec.ts`, 948×760, msedge): **6 passed / 0 failed** —
  transport-in-card drives `engine_send` pause and the deck has no EQ key; Turntable & Cassette ×
  M1/M2/M3 on main + EQ with `tightSideMargins` + File-menu `overlaysOnTop`, and the VU/deck/now-
  playing anchors identical across turntable↔cassette (`expectFramesStable`, ±2 px); LED-meter swap.
- **Rust** (`cargo test -p turntable settings::`): **10 passed / 0 failed**, incl.
  `player_style_defaults_and_round_trips` (defaults turntable/orange/vu; cassette/black/led round-
  trips as camelCase; old file without the fields loads as the turntable default).
- **Screenshots** (browser at 948×760), in this folder:
  - `shot-main-m3-turntable.png` — main, M3 side rail, Turntable + needle VU.
  - `shot-main-m3-cassette-orange.png` — main, M3, Cassette (orange) + LED meter.
  - `shot-cassette-crop.png` — close crop of the cassette deck.
  - `shot-main-m2-cassette-black.png` — main, M2 bottom dock, Cassette (black + red) + LED.
  - `shot-settings-player.png` — Settings → Player section (style / colour / meters + Apply bar).

## Not verified
- **Real-exe layout layer** (`npm run test:real-app`): not run — this layer needs a desktop/CDP
  session the unattended run does not have (same blocker recorded for ux-007: "real-exe layer
  blocked — no CDP desktop"). The browser layer (`player-style.spec.ts`) covers the same fixed-size
  layout invariants against a Chromium/Edge engine. Re-run on a machine with a desktop session.
- Per CLAUDE.md "Test scope", the full release matrix / exploratory / contact-sheet gate was **not**
  re-run — only the tests touching this change.

## Installer
`npx tauri build` **succeeded** (exit 0): release compile of the workspace finished in 3m 49s and
the NSIS bundle was produced. The executor did **not** install it (Hoai installs builds herself):
- `target/release/lyra.exe` (the built app)
- `target/release/bundle/nsis/Lyra Turntable_1.0.1_x64-setup.exe` (**4.65 MiB** installer)

## Next
1. Run the real-exe fixed-size layout spec on a desktop/CDP session to close the one un-verified
   gate (the real-app layer could not run in this unattended session).
2. Controller review of the five screenshots, then push.
3. Optional: a VU↔LED and turntable↔cassette switch while playing on the real exe (manual sanity).
