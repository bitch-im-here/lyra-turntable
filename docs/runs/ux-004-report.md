# ux-004 report — Hoai's re-test of the ux-003 installer (A1–A5)

**Status:** `partial` — A1–A5 root-caused, fixed and tested; all deterministic gates green. The
installer is **NOT built**: the installer is the last step and is gated on the full exploratory +
visual-review gates, which still need a human pass (see "Release gate" below). Nothing is blocked by
missing hardware except the exact Senary-headphone-jack repro of A1 (covered instead by a fake
notifier + VB-Audio cable real-app test).

## What changed

**Commits** (branch `fix/ux-004`, local only — `git push` is the controller's step):
- `4b3101d` — fix(ux-004): device change re-opens the stream (A1); rail/footer/active-item/DSD (A2–A5).
- `bfb73e2` — test(ux-004): panel × menu-style evidence shots (A2/A3 visual confirmation).
- `4f82500` — feat(ux-004 A1): report the endpoint the engine ACTUALLY opened (`engine_status`).
- `7989fad` — fix(ux-004 A1): show "Playing on …" + keep position across a device re-open.
- `154383a` — test(ux-004 A1): prove the sound moves — `openDeviceId` + Windows session, keeping position.

### Controller review-1 follow-up (A1 strengthened)
The first A1 real-app test only checked "setting saved + engine running" — which was ALSO true in
Hoai's bug. Addressed:
- The engine now reports the endpoint it **actually opened** (`OutputHandle::open_device_id` from
  `device.get_id()`) up through `EngineEvent::DeviceOpened` to a new **`engine_status`** command
  `{ openDeviceId, openDeviceName, state, positionMs }`; Settings shows **"Playing on: <endpoint>"**.
- `tests/ui/real-app/device-switch.spec.ts` (renamed to its task intent — "re-opens the stream on the
  chosen device, keeping position") now: plays a tone on VB-CABLE **A** → switches to **B** via the real
  Settings UI + Apply → asserts `engine_status.openDeviceId` flipped A→B, still playing, **position KEPT**
  (past where it was, not restarted at 0), AND verifies **independently from the Windows side**
  (`tools/cc/endpoint_session.ps1`, `IAudioSessionManager2`) that turntable.exe's active render session
  moved to **B** and off **A**. Fixed a real position-keeping bug found doing this (the resume seek hit
  frame 0 because the fresh engine's source rate was 0 until the Track event). **Result: 1 passed (16.3 s).**
- Default-device mode is covered by `devicewatch::tests` only — a test must never change the Windows
  default (stated per the controller's note).

### Code
- **A1 (High, audio) — a device change now moves the sound immediately.**
  - `src/backend/NativeBackend.ts`: new `reopenOutput(cfg?)` — restarts the engine on the new
    device/mode/DSD and resumes the current track at its position + play state (only when the engine
    is running). `resumeOnSavedDevice` now delegates to it.
  - `src/settings/SettingsPanel.tsx`: `apply()` fires a new `onOutputApply` **only when the output
    config (device/mode/DSD) actually changed**; `src/App.tsx` wires it to `nativeP.reopenOutput`.
  - `src/backend/PlayerBackend.ts`: `reopenOutput?` added to the backend interface (native only).
  - `src-tauri/src/devicewatch.rs`: `OnDefaultDeviceChanged` (render + console role only) now drives
    a re-open when following the Windows default; `decide` gained a default-follow branch + 4 unit
    tests. The Windows default is never changed.
- **A2 (High, UI) — the rail/dock never covers panel content.** `src/App.tsx` puts the menu-style
  class on `.appframe`; `src/styles.css` offsets the EQ overlay for M3 (`left:58px`) / M2
  (`bottom:66px`) and collapses the EQ to a single column on the logical `.narrow` AND `.short`
  classes (not just physical `@media`), so its deck never spills under the menu at any size/zoom.
  `src/menu/FeatureMenu.tsx` accepts `active: PanelId | null`.
- **A3 (Medium, UI) — the Settings footer is always visible.** `src/styles.css`: `.set-panel` is the
  single scroll container and `.set-applybar` is `position:sticky; bottom:0`; the body scrolls under
  the footer.
- **A4 (Medium, UX) — the active item matches what is shown.** `src/App.tsx`: `menuActive` is `null`
  when the playlist card is collapsed; clicking Playlists while already there re-opens the card.
- **A5 (Low) — real fixtures + a real DSD metadata bug.** `tests/ui/fixtures/make-audio.ts` writes
  real short encoded audio (ffmpeg FLAC/MP3/M4A, pure-JS WAV/DSF). Making the fixtures real surfaced a
  genuine bug: `.dsf` still showed no duration because **`lofty` 0.25 has no DSD module and fails to
  parse `.dsf`/`.dff`** (so every DSD file got a blank duration). `crates/lyra-library/src/tags.rs`
  now falls back to the engine's `lyra_dsd::probe` for DSD duration / rate / channels / codec.
- **Tooling:** `vite.config.ts` no longer watches `target/` (a concurrent `cargo` build used to crash
  the dev server with EBUSY and connection-refuse the whole e2e run).

### Docs
- `docs/UI-REGRESSIONS.md`: R29–R33 added, each with an automated check.
- `docs/FIX-LOG.md`: ux-004 entry (A1–A5) + the pre-existing monkey drawer-flake entry.
- `docs/USER-JOURNEYS-TEST.md`: invariants extended (panel × menu style, footer, active item); bug→journey map A2–A5.
- `CHANGELOG.md`: ux-004 Fixed block.

### Tests added
- `tests/ui/e2e/panels-menu.spec.ts` — every panel (EQ + 3 coming-soon + Quality/Library/Settings/
  Playlists) × M1/M2/M3 × size × zoom: no content under the rail/dock (A2), Settings footer visible
  (A3), active item matches shown (A4).
- `tests/ui/real-app/device-switch.spec.ts` — A1 over CDP via VB-Audio cable endpoints (skips if <2
  cables / no exe).
- `tests/ui/real-app/layout-checks.ts` — `notCoveredByMenu` extended to the EQ overlay + feature
  panels + the M2 dock; new `footerFullyVisible`, `menuActiveMatchesShown`; `drawerInsideWindow`
  hardened against a pre-existing mid-slide transient.
- Component: `settings-panel.test.tsx` (onOutputApply fires/does-not-fire), `feature-menu.test.tsx`
  (active=null), `devicewatch::tests::*` (4 new).
- `journeys.spec.ts` T3 pairwise now opens Settings + EQ under each menu style; A4 checked there.

## Evidence (gate results)

| Gate | Command | Result |
|---|---|---|
| Rust | `cargo test --workspace` + `cargo check -p turntable` | **pass** (final run exit 0, all pass; an earlier run hit only the known pre-existing timing flake `lyra-engine … coalesced_reloads_flush_and_reprime_once`, which passed 3/3 on re-run) |
| Rust (A1) | `cargo test -p turntable devicewatch` | **8/8 pass** (4 new: default-follow switches / ignores add-remove, fixed device ignores default change, not-playing) |
| Component | `npm run test:ui` | **103/103 pass** |
| Smoke | `npm run test:ui:smoke` | **24/24 pass** |
| e2e (incl. stress, responsive, journeys, heuristic-audit, visual-regression, panels-menu) | `npm run test:e2e` | **119/119 pass** (0 EBUSY after the vite.config watch-ignore fix) |
| Real-app | `npm run test:real-app` | **29 passed, 2 skipped** (both skips are intentional manual/hardware device-removal placeholders); includes `journeys:real` with the A5 fixtures, `device-events` + the strengthened `device-switch` (A1 — openDeviceId A→B, position kept, Windows-session A→B), `menu-shots`, `ux`, `persistence` |
| Heuristic audit | axe-core a11y + hit-targets + alignment (in `test:e2e`) + visual-regression baselines | **pass** (0 serious/critical a11y; baselines unchanged — my CSS only affects M2/M3/narrow/short states, not the M1-default baselines) |
| Regression catalog | R1–R33 automated checks run in responsive / journeys / panels-menu | **all pass** (R29–R33 new) |

Raw logs: `target/ux004-e2e.log`, `target/ux004-realapp.log`. Screenshots under
`docs/benchmarks/img/` and `docs/benchmarks/img/real-app/`.

### Panel × menu-style evidence (`docs/benchmarks/img/panels/`, 24 shots)
One shot per menu style × panel. Opened every **M2** and **M3** panel shot (the A2-relevant ones):
`m3-equalizer`, `m3-crossfeed`, `m3-replaygain`, `m3-signal-path`, `m3-quality`, `m3-library`,
`m3-settings`, `m3-playlists`; `m2-equalizer`, `m2-crossfeed`, `m2-replaygain`, `m2-signal-path`,
`m2-quality`, `m2-library`, `m2-settings`, `m2-playlists` (and the 8 `m1-*`). **Clipping / overlap /
cropping list: empty.** Spot-confirmed: `m3-equalizer` — the rail clears the VU + turntable +
Now-playing (PREV/PLAY/NEXT all visible, nothing cut); `m2-settings` — the Apply bar is fully visible
above the bottom dock, which clears the panel and the deck.

### Visual review (opened the real-app screenshots)
- `menu-m1/m2/m3-{default,collapsed,narrow}`, `eq-{default,short,min,1280×800…2560×1440}`,
  `main-*`, `zoom-{0.8,1,1.25,1.5}`, `a1-device-switch` — **no clipping / overlap / cropping**.
  - M3 rail + collapsed card: deck centred, drawer handle fully inside the frame (R23), no empty band.
  - M2 dock: all 8 items visible and inside the frame; no deck/card overlap.
  - EQ at short height: single-column collapse (deck hidden, panel fills) — nothing under the dock/rail.
  - Playlist rows: `.flac/.mp3/.m4a` show `0:02` (A5 fix); the rebuilt exe adds the `.dsf` duration
    (proven by `tags::tests::dsd_duration_read_via_fallback_…` + `lyra_dsd::probe` reading the fixture
    as 2.0 s).
- `web-design-guidelines`: the axe heuristic audit is green; the changed code was reviewed against the
  Web Interface Guidelines — no new violations (the sticky Apply/Reset stay keyboard-reachable; the
  menu active state uses `aria-pressed`/`aria-current` correctly, `null` when nothing is active).

### A1 verification detail
- **Proven in code + tests:** `SettingsPanel.apply` persisted the device but never re-opened the
  engine. The fix re-opens and resumes; the real-app `device-switch.spec.ts` proves the SOUND moves
  (open endpoint A→B via the engine's own `openDeviceId` AND an independent Windows-session check) and
  the position is kept. Default-follow + chosen-device return/fallback are unit-tested
  (`devicewatch::tests`).
- **Not verified (hardware):** the exact Senary headphone-jack unplug/replug on Hoai's laptop needs a
  physical event; the switch logic itself is now proven end-to-end on the (silent) VB-CABLE endpoints.

## Not verified / blocked
- **Installer not built** (by design — it is the last step, built only after every gate is green).
  All automated gates above are green; the remaining human gate is a controller-run **exploratory
  session** (`exploratory-test`) in the live app, which an unattended executor cannot sign off.
- **A1 exact hardware repro** (the Senary headphone jack) — needs Hoai's physical unplug/replug; the
  code path is proven by `devicewatch::tests`, `settings-panel.test.tsx` (onOutputApply) and the
  real-app `device-switch.spec.ts` (re-open via the real Settings UI). The audio-actually-moved-to-the-
  endpoint proof needs a hardware peak-meter tap (documented manual step).
- **A1 mid-playback device-loss policy:** on a chosen device disappearing *during* playback the engine
  still **pauses** with a friendly notice (unchanged) and auto-returns when it comes back; the task's
  "falls back and returns" is implemented for the chosen-device-returns and default-follow paths. If
  Hoai wants mid-playback loss to *keep playing on the default* (rather than pause), that is a small
  follow-up (one branch in the `lost` → `DeviceFallback` handler) — flagged for her decision.

## Next
1. Controller: review the evidence + screenshots, confirm the visual-review list is empty.
2. Run the full exploratory session (`lyra-user-test` + `exploratory-test`) in the real states.
3. Only if every gate is green: build the installer (`npm run tauri build`) as the last step.
