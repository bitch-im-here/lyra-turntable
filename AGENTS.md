# Lyra Turntable — Architecture Map & Agent Guide

> Complement to `CLAUDE.md`. Read this file first to locate modules, follow import boundaries, and run verification without scanning the full repo.

## 1. Module Map

### Frontend (`src/` — Feature-Sliced Design)
- `src/app/` — App shell & composition (`App.tsx`, `AppModals.tsx`, `TitleBar.tsx`, `useWindowShell.ts`) + global CSS entry (`styles/{index,tokens,base}.css`). `src/uiLog.ts` bridges webview errors/events to `ui_log`.
- `src/entities/playback/` — Playback backends & domain state (`NativeBackend.ts`, `FoobarBackend.ts`, `nativeMappers.ts`, `useNativePlaylists.ts`, `types.ts`, `index.ts`).
- `src/features/` — Co-located UI features + domain CSS, each exposing a public `index.ts`:
  - `player-deck/` — Left hardware deck (`Turntable`, `CassetteDeck`, `VuMeter`, `LedMeter`, `VolumeKnob`, `Badge`, `NowPlaying`, `DeckColumn`, `playerPrefs`).
  - `feature-dock/` — Bottom M2 navigation dock (`FeatureMenu`, `features`, `icons`).
  - `playlist/` — Queue/playlist management (`usePlaylistManager`, `PlaylistPanel`, `playlist.css`).
  - `equalizer/` — 10-band Graphic & Parametric EQ + live SVG curve (`Equalizer`, `EqCurveSvg`, `eqDsp`, `eqPresets`).
  - `dsp/` — Crossfeed, ReplayGain, and bit-perfect Signal Path panels & hooks.
  - `quality/` — Track & Library quality scan, verdicts, SVG donut/bar charts (`QualityTrack`, `QualityLibrary`, `useQuality`, `usePlaylistVerdicts`).
  - `soulseek/` — P2P Soulseek search, transfers, and sidecar setup (`SoulseekPanel`, `SlskSearch`, `SlskResultsList`, `SlskDownloads`, `SlskSettings`, `SlskSetup`, `useSoulseek`).
  - `settings/` — Output device/mode, theme/appearance, and per-device DSD Test DoP flow (`SettingsPanel`, `DsdDelivery`, `appearance`, `settingsPrefs`).
- `src/shared/` — Cross-cutting primitives (`api/tauri.ts`, `lib/{math,format,storage}.ts`, `i18n/`, `ui/{Button,DockItem,MetricTile,SignalBadge,TrackRow,Dropdown,Popover,ds.css}`).

### Backend (`src-tauri/src/` — Tauri IPC Seam) & Core Crates (`crates/`)
- `src-tauri/src/lib.rs` — App builder, `generate_handler!`, lifecycle setup/exit, WebView2 crash recovery.
- `src-tauri/src/paths.rs` & `foobar.rs` — Shared `LYRA_CONFIG_DIR` config path resolver; legacy foobar2000 process/tray/HKCU helper.
- `src-tauri/src/logging.rs` & `uilog.rs` — `applog` initialization (`%APPDATA%/com.hoai.turntable/logs/app.log` or `LYRA_CONFIG_DIR`, `applog.conf`) and `ui_log` IPC bridge (`docs/APPLOG.md`).
- `src-tauri/src/engine/` — Native engine Tauri seam (`mod.rs` commands/lifecycle, `events.rs` `EnginePayload`/`UiCommand`, `devices.rs` endpoint probing).
- `src-tauri/src/soulseek/` — `slskd` sidecar supervisor seam (`mod.rs` commands/state, `models.rs` filters/path rules, `pollers.rs` search/transfer threads).
- `src-tauri/src/{eq,crossfeed,replaygain,signalpath,quality,library,settings,devicewatch,volume,dsd_test,dop_restore}.rs` — Feature-specific IPC commands. *(Note: `crates/lyra-plugin` and `src-tauri/src/albums.rs` are currently unreferenced.)*
- `crates/lyra-*` — Pure Rust audio crates (`lyra-core`, `lyra-engine`, `lyra-output`, `lyra-decode`, `lyra-dsd`, `lyra-eq`, `lyra-crossfeed`, `lyra-analysis`, `lyra-library`, `lyra-soulseek`).

### Tests (`tests/`)
- `tests/ui/component/` (`vitest`) & `tests/parity/ui/` (`smoke`) — Unit/component + IPC contract tests.
- `tests/ui/e2e/` (`playwright`) & `tests/ui/real-app/layout-checks.ts` — Mocked-IPC E2E specs, visual snapshots, axe-core, and monkey journeys.

## 2. Import Boundaries & Extending Code
1. **Strict FSD dependency flow**: `app -> features -> entities -> shared`. Lower layers must **never** import from higher layers.
2. **Feature isolation**: Always import a feature or entity via its `index.ts` (never reach into internal hooks/subcomponents from outside, and avoid cross-feature cycles; lift shared state/types to `entities/` or `shared/`).
3. **Where new code goes**: Reusable visual/IPC/i18n helpers → `src/shared/`; playback/backend contracts → `src/entities/playback/`; UI feature logic + CSS → `src/features/<name>/`; Tauri commands → `src-tauri/src/<domain>/`; pure DSP/decoding/filesystem logic → `crates/lyra-*`.

## 3. Size Guidelines & Standard Checks
- **Size targets**: Keep TS/TSX modules `<= 250–300` lines and Rust files `<= 400–500` lines; split cohesive sub-responsibilities only when a file grows beyond this — never create single-line pass-through wrappers. Preserve `data-*`, ARIA labels, and CSS hooks used by `tests/ui/`.
- **Frontend checks**:
  - `npx tsc --noEmit`
  - `npm run build`
  - `npm run test:ui` and `npm run test:ui:smoke`
  - `npm run test:e2e` *(Windows: run outside restricted localhost sandbox; `--config=tests/ui/e2e/playwright.config.ts`)*
- **Rust checks** *(Windows VS BuildTools env required for `link.exe`)*:
  - `cmd /c 'call "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" && cargo check --workspace'`
  - `cargo test -p turntable` *(includes `applog_ids` uniqueness check; note: 4 integration tests in `lyra-decode`/`lyra-dsd`/`lyra-library`/`lyra-probe` require access to external corpus `C:\SoulSeek_Music\complete`)*
