# Lyra Turntable — Flows & Features Documentation

Guide for contributors and AI agents onboarding onto **Lyra Turntable**. Start with [GEMINI.md](../../GEMINI.md) and [AGENTS.md](../../AGENTS.md), then inspect the relevant flow document below before modifying or extending a feature.

## Visual Showcase (`ui-enhance`)

| Warm Cream (Light) | Dark Walnut |
|:---:|:---:|
| ![Warm Cream Turntable](../../docs/images/hero.png) | ![Dark Walnut Turntable](../../docs/images/dark-walnut.png) |
| **Cassette · Burgundy & Cream (Light)** | **Cassette · Dark Walnut** |
| ![Cassette Burgundy Light](../../docs/images/cassette.png) | ![Cassette Dark Walnut](../../docs/images/cassette-dark.png) |
| **Cassette · Retro Orange + VU** | **Compact Solo-Deck Cassette** |
| ![Cassette Retro Orange](../../docs/images/cassette-orange.png) | ![Cassette Compact](../../docs/images/cassette-compact.png) |

## Feature & Flow Catalog

| Flow / Domain | Scope Covered | Doc |
|---|---|---|
| **Playback & Per-Track Loops** | Engine command pipeline, repeat passes (`1×–99×`), Next/Prev step-through, cue rows, device hot-plug recovery | [playback-and-loops.md](./playback-and-loops.md) |
| **Playlist Search & Sort** | SQLite schema, forgiving search normalization, persisted sort permutations, queue order sync, M3U import/export | [playlist-search-sort.md](./playlist-search-sort.md) |
| **Player Deck & Themes** | Turntable, Burgundy & cream / Orange Cassette, VU/LED meters, `useId()` SVG rule, Light/Dark Walnut tokens, M2 dock | [player-deck-and-themes.md](./player-deck-and-themes.md) |
| **Window Sizing & Collapse** | Work-area dynamic sizing, Win32 `WM_SIZING` aspect lock, Maximize/Restore, universal collapse & flush compact alignment | [window-sizing-and-collapse.md](./window-sizing-and-collapse.md) |
| **DSP & Audio Quality** | 64-bit EQ (Graphic/Parametric/AutoEQ), Crossfeed, ReplayGain (+12 dB cap), Signal Path trace, Quality analysis | [dsp-and-quality.md](./dsp-and-quality.md) |
| **Soulseek & Settings** | `slskd` sidecar supervisor, search/downloads/Open folder flow, atomic `SettingsPatch`, per-device DSD `Test DoP` | [soulseek-and-settings.md](./soulseek-and-settings.md) |
| **Diagnostics & `applog`** | Rotating `logs/app.log`, `APP_*`/`CRT_*` numeric IDs, `uiLog` webview error bridge (`src/uiLog.ts` → `uilog.rs`) | [docs/APPLOG.md](../../docs/APPLOG.md) |

## Quick Extension Map

- **Add a bottom-dock panel:** Register `PanelId` & icon in `src/features/feature-dock/`, build panel under `src/features/<name>/`, export via `index.ts`, wire in `src/app/App.tsx`, and verify in `tests/ui/e2e/panels-menu.spec.ts` & `proportional.spec.ts`.
- **Add a Tauri command:** Implement in `src-tauri/src/<domain>/`, register in `tauri::generate_handler![]` (`src-tauri/src/lib.rs`), add typed call in the owning frontend entity/feature, and mock in `tests/ui/e2e/install-mocks.ts` + Vitest suites.
- **Update README / benchmark visuals:** Refresh browser E2E screenshots (`tests/ui/e2e/panels-menu.spec.ts`, `responsive.spec.ts`, `eq-screens.spec.ts`, `contact-shots.spec.ts`) and rebuild contact sheets with `node tools/contact-sheet.mjs`.
