# Lyra Turntable architecture

This page describes the major parts of Lyra Turntable, how they connect, and the key properties of
each part and each connection. Every claim points to a file you can open. If this page and the code
disagree, the code is right; please open an issue.

## Purpose and scope

Lyra Turntable is a music player for Windows 10/11 x64 ([README §1](../README.md#1-requirements)). It
plays local audio files through its own Rust audio engine (the "Lyra Engine") to an audio device,
by default in WASAPI exclusive mode, and shows whether the path is bit-perfect. The UI is React and TypeScript in a
WebView2 window; the app shell is Tauri v2 ([README "How it works"](../README.md#how-it-works)).

At run time Lyra is one Windows process, `lyra.exe` (`mainBinaryName` in
[tauri.conf.json](../src-tauri/tauri.conf.json)). WebView2 renders the page in its own helper process;
the app reloads the page if that render process fails (`install_webview_crash_recovery` in
[lib.rs](../src-tauri/src/lib.rs)). Two external processes are optional: the slskd sidecar for the
Soulseek plugin (off by default), and foobar2000 for the legacy backend. The audio output layer is
Windows-only by design (the non-Windows stubs in [lyra-output/src/lib.rs](../crates/lyra-output/src/lib.rs)).

### Key requirements

These are the requirements the repo states, and the code that keeps them.

| Requirement | Stated in | Kept by |
|---|---|---|
| Bit-perfect when no DSP is on: "exactly the bits in the file" go to the DAC, with "no resampling, mixing or digital volume" | [README §3](../README.md#3-playing-high-resolution-files-without-losing-quality-bit-perfect) | Exclusive-mode negotiation never resamples or drops bits (`negotiate_exclusive` in [negotiate.rs](../crates/lyra-output/src/negotiate.rs)); with no DSP the worker only pads samples into a wider container (`pad_frames` in [worker.rs](../crates/lyra-engine/src/worker.rs)); a `bit_perfect` flag is computed for every segment |
| The user's audio files are never changed by default | [CLAUDE.md](../CLAUDE.md) ("The user's audio files are never changed by default"); [README highlights](../README.md) | Only the `replaygain_write_tags` command writes to audio files, after the "Write tags to files…" confirmation; scans and analysis only read (see [Storage](#storage)) |
| The Soulseek plugin is off by default and shares nothing by default | [lyra-soulseek/src/lib.rs](../crates/lyra-soulseek/src/lib.rs), [config.rs](../crates/lyra-soulseek/src/config.rs) | `soulseek_enabled: false` in `AppSettings::default` ([settings.rs](../src-tauri/src/settings.rs)); `shares.directories: []` in the generated slskd config |
| The real-time output thread does no allocation, locking, logging or file I/O | "Real-time rules" in [lyra-output/src/lib.rs](../crates/lyra-output/src/lib.rs) (enforced by review); [APPLOG.md](APPLOG.md) "Rules" | The feeder only reads a pre-sized lock-free ring (`rtrb`) and updates atomic counters (`SharedStats`) |

## Overview diagram

```mermaid
flowchart TB
  FILES[("User's audio files")]
  subgraph APP["lyra.exe: one Windows process"]
    UI["React UI in WebView2 (src/)"]
    SHELL["Tauri app shell (src-tauri): commands, events, settings"]
    CTRL["lyra-engine control thread: transport and queue"]
    WORKER["lyra-engine decode worker thread"]
    DEC["lyra-decode (PCM) and lyra-dsd (DSF, DFF)"]
    DSP["DSP stage, only when on: ReplayGain gain, lyra-eq, lyra-crossfeed"]
    OUT["lyra-output: WASAPI exclusive or shared, feeder thread"]
    LIB["lyra-library: tags, cue, playlists, ReplayGain store (reads audio files)"]
    ANA["lyra-analysis: quality analysis (reads audio files)"]
  end
  DEV["Audio device (DAC)"]
  CFG[("Config dir: settings.json, SQLite files, logs")]
  SLSKD["slskd sidecar process (optional)"]
  FB["foobar2000 with Beefweb (optional legacy backend)"]

  FB <-->|"HTTP to localhost:8880"| UI
  UI <-->|"commands and events"| SHELL
  SHELL <-->|"REST on 127.0.0.1"| SLSKD
  SHELL -->|"EngineCommand"| CTRL
  SHELL --> LIB
  SHELL --> ANA
  SHELL -->|"settings.json, logs"| CFG
  LIB -->|"SQLite"| CFG
  ANA -->|"SQLite"| CFG
  CTRL -->|"WorkerCmd"| WORKER
  WORKER -->|"opens"| DEC
  DEC -->|"reads"| FILES
  DEC -->|"decoded frames"| DSP
  DEC -->|"DSP off: samples unchanged"| OUT
  DSP -->|"processed frames"| OUT
  OUT -->|"WASAPI"| DEV
```

Arrows show calls and data; `reads` points from the reader to the files. Everything inside
`lyra.exe` runs in one process. The decode worker runs the decoders and the DSP stage on its own
thread and hands bytes to the output feeder thread through a lock-free ring (see [Threads](#threads)).

## Components

| Component | Responsibility | Key files |
|---|---|---|
| React UI (`src/`) | Deck, playlists, panels and settings. Picks the player backend (native or legacy foobar2000); calls Rust commands and listens to events | [App.tsx](../src/app/App.tsx), [NativeBackend.ts](../src/entities/playback/NativeBackend.ts), [FoobarBackend.ts](../src/entities/playback/FoobarBackend.ts), [tauri.ts](../src/shared/api/tauri.ts) |
| App shell (`src-tauri`, package `turntable`) | Registers commands and managed state; starts and stops the engine and forwards its events; settings; device hot-plug watch; endpoint volume; native file dialogs for AutoEQ and playlist import/export; WebView CSP; window aspect lock; tray; single instance; "Open with"; logging | [lib.rs](../src-tauri/src/lib.rs), [engine/mod.rs](../src-tauri/src/engine/mod.rs), [engine/events.rs](../src-tauri/src/engine/events.rs), [file_dialog.rs](../src-tauri/src/file_dialog.rs), [soulseek/lifecycle.rs](../src-tauri/src/soulseek/lifecycle.rs), [settings.rs](../src-tauri/src/settings.rs), [devicewatch.rs](../src-tauri/src/devicewatch.rs), [volume.rs](../src-tauri/src/volume.rs), [window_aspect.rs](../src-tauri/src/window_aspect.rs), [logging.rs](../src-tauri/src/logging.rs), [tauri.conf.json](../src-tauri/tauri.conf.json) |
| `lyra-core` | Shared contracts: stream specs, `Decoder` and `OutputDevice` traits, `EngineCommand` / `EngineEvent`, EQ / crossfeed / ReplayGain config. No I/O | [lib.rs](../crates/lyra-core/src/lib.rs), [command.rs](../crates/lyra-core/src/command.rs), [event.rs](../crates/lyra-core/src/event.rs), [replaygain.rs](../crates/lyra-core/src/replaygain.rs) |
| `lyra-engine` | Transport, queue, gapless pre-roll, cue virtual tracks, DSD routing, the DSP stage and the bit-perfect flag | [engine.rs](../crates/lyra-engine/src/engine.rs), [control.rs](../crates/lyra-engine/src/control.rs), [worker.rs](../crates/lyra-engine/src/worker.rs), [source.rs](../crates/lyra-engine/src/source.rs), [routing.rs](../crates/lyra-engine/src/routing.rs), [dsp.rs](../crates/lyra-engine/src/dsp.rs) |
| `lyra-decode` | PCM decoding with `symphonia` (FLAC, WAV/RF64, AIFF, ALAC, AAC/MP4, MP3, Ogg Vorbis): exact length, sample-accurate seek, tolerant FLAC metadata | [lib.rs](../crates/lyra-decode/src/lib.rs), [backend.rs](../crates/lyra-decode/src/backend.rs), [Cargo.toml](../crates/lyra-decode/Cargo.toml) |
| `lyra-dsd` | Own readers for uncompressed DSF and DFF, the DoP packer, DSD-to-PCM conversion, the silent test-file writer | [lib.rs](../crates/lyra-dsd/src/lib.rs), [dop.rs](../crates/lyra-dsd/src/dop.rs), [topcm.rs](../crates/lyra-dsd/src/topcm.rs), [convert.rs](../crates/lyra-dsd/src/convert.rs) |
| `lyra-eq` | 64-bit float biquad EQ (graphic and parametric), preamp and auto-headroom, TPDF quantiser | [lib.rs](../crates/lyra-eq/src/lib.rs), [bank.rs](../crates/lyra-eq/src/bank.rs) |
| `lyra-crossfeed` | Bauer / bs2b-style headphone crossfeed | [lib.rs](../crates/lyra-crossfeed/src/lib.rs) |
| `lyra-output` | WASAPI exclusive and shared output: format negotiation, real-time feeder, MMCSS priority, device tap | [wasapi_backend.rs](../crates/lyra-output/src/wasapi_backend.rs), [negotiate.rs](../crates/lyra-output/src/negotiate.rs), [pad.rs](../crates/lyra-output/src/pad.rs), [mmcss.rs](../crates/lyra-output/src/mmcss.rs) |
| `lyra-library` | Tags (`lofty`), artwork, cue sheets, local-entry path rules, SQLite playlists, tag cache, ReplayGain store and tag writer, album index | [lib.rs](../crates/lyra-library/src/lib.rs), [entry_path.rs](../crates/lyra-library/src/entry_path.rs), [playlists.rs](../crates/lyra-library/src/playlists.rs), [cache.rs](../crates/lyra-library/src/cache.rs), [replaygain.rs](../crates/lyra-library/src/replaygain.rs) |
| `lyra-analysis` | Audio-quality analyzer (spectrum, cutoff, effective bits, lossy fingerprint, loudness, verdict) with input checks (8–768 kHz, finite float samples, exact-length short-read check, per-track panic catch) and a SQLite cache | [lib.rs](../crates/lyra-analysis/src/lib.rs), [decode.rs](../crates/lyra-analysis/src/decode.rs), [cache.rs](../crates/lyra-analysis/src/cache.rs) |
| `lyra-soulseek` (optional) | slskd download and SHA-256 check, process supervisor (Windows private Job Object and `CreateProcessW` launch), REST client, Windows Credential Manager storage | [install.rs](../crates/lyra-soulseek/src/install.rs), [supervisor.rs](../crates/lyra-soulseek/src/supervisor.rs), [supervisor/windows.rs](../crates/lyra-soulseek/src/supervisor/windows.rs), [client.rs](../crates/lyra-soulseek/src/client.rs), [credentials.rs](../crates/lyra-soulseek/src/credentials.rs) |
| Tools (not in the app) | `lyra-probe` (QA CLI), `lyra-play` (headless player with `--tap` / `--offline`), `lyra-fuzz` (mutation fuzzer for the file parsers) | [lyra-probe](../tools/lyra-probe/src/main.rs), [lyra-play](../tools/lyra-play/src/main.rs), [lyra-fuzz](../tools/lyra-fuzz/src/main.rs) |

`crates/lyra-plugin` is a placeholder ("Implemented in P7") and is not linked into the app.

### How the components depend on each other

- Every engine crate depends on `lyra-core`, which does no I/O ([lyra-core/src/lib.rs](../crates/lyra-core/src/lib.rs)).
- `lyra-engine` depends on `lyra-decode`, `lyra-dsd`, `lyra-eq`, `lyra-crossfeed`, `lyra-library` (for cue
  sheets) and `lyra-output` ([Cargo.toml](../crates/lyra-engine/Cargo.toml)).
- The app shell links `lyra-core`, `lyra-output`, `lyra-engine`, `lyra-dsd`, `lyra-library`,
  `lyra-analysis` and, behind the default `soulseek` Cargo feature, `lyra-soulseek`
  ([src-tauri/Cargo.toml](../src-tauri/Cargo.toml)).
- `lyra-core`, `lyra-decode`, `lyra-dsd`, `lyra-eq`, `lyra-crossfeed`, `lyra-engine` and
  `lyra-analysis` declare `#![forbid(unsafe_code)]` in their `lib.rs`. `lyra-library` declares
  `#![deny(unsafe_code)]` with one `#[allow(unsafe_code)]` call to `GetDriveTypeW` in
  [entry_path.rs](../crates/lyra-library/src/entry_path.rs). Other calls into Windows APIs that need
  `unsafe` live in `lyra-output`, `lyra-soulseek` (`credentials.rs`, `supervisor/windows.rs`) and the
  app shell.

### UI and shell

The UI calls Rust with Tauri `invoke` (`invokeTauri` in [tauri.ts](../src/shared/api/tauri.ts)). All
commands are plain `#[tauri::command]` functions registered in one `generate_handler!` list in
[lib.rs](../src-tauri/src/lib.rs). The WebView enforces an explicit Content Security Policy
([tauri.conf.json](../src-tauri/tauri.conf.json); tested in
[webview.rs](../src-tauri/tests/webview.rs)), allowing `'unsafe-inline'` only for `style-src-attr`.
For AutoEQ import (`eq_read_text`) and native playlist import/export (`playlists_import_m3u`,
`playlists_export_m3u`), Rust opens the native file picker and validates the selected file format
([file_dialog.rs](../src-tauri/src/file_dialog.rs)); the UI capability keeps `dialog:allow-open` only
([capabilities/default.json](../src-tauri/capabilities/default.json)). The shell pushes events back:

| Event | Payload | Emitted by |
|---|---|---|
| `engine://event` | `EnginePayload`: state, position, track, loop pass, format, underrun, meter, error, device fallback / lost / returned / opened | [engine/mod.rs](../src-tauri/src/engine/mod.rs), [devicewatch.rs](../src-tauri/src/devicewatch.rs) |
| `signal_path` | `SignalPathDto` (source → decoder → DSP → output → device) | [engine/events.rs](../src-tauri/src/engine/events.rs) |
| `quality://progress`, `replaygain://progress` | scan progress | [quality.rs](../src-tauri/src/quality.rs), [replaygain.rs](../src-tauri/src/replaygain.rs) |
| `open-files` | files from a second launch ("Open with") | [lib.rs](../src-tauri/src/lib.rs) (single-instance plugin) |
| `soulseek://enable`, `soulseek://search/{id}`, `soulseek://transfer`, `soulseek://import` | Soulseek progress and results | [soulseek/mod.rs](../src-tauri/src/soulseek/mod.rs), [soulseek/pollers.rs](../src-tauri/src/soulseek/pollers.rs) |

## Audio data flow

1. **Play.** Double-clicking a row makes `NativeBackend` send `setQueue`, `setQueueLoops` and `playAt`
   through `engine_send` ([NativeBackend.ts](../src/entities/playback/NativeBackend.ts)).
2. **Shell.** `engine_send` starts the engine from `settings.json` if it is not running (`ensure_started`),
   then maps the UI command to an `EngineCommand`; a seek in seconds becomes a frame number using the
   last source rate ([engine/mod.rs](../src-tauri/src/engine/mod.rs)). Starting an engine first stops
   the old one, so two engines never play at once.
3. **Control.** `EngineHandle::send` puts the command on an unbounded crossbeam channel; the control
   thread updates the queue and sends `Load` / `PreloadNext` to the decode worker
   ([handle.rs](../crates/lyra-engine/src/handle.rs), [control.rs](../crates/lyra-engine/src/control.rs)).
4. **Open.** The worker resolves the track: a cue sheet is parsed with `lyra_library::parse_cue`;
   `.dsf` / `.dff` go to `lyra_dsd`; everything else to `lyra_decode` ([source.rs](../crates/lyra-engine/src/source.rs)).
5. **DSD delivery.** If any DSP is on, or the device's setting is "Convert to PCM", DSD is converted to
   24-bit PCM at 176.4 kHz. Otherwise DoP is used when the device reports DoP or the user chose DoP
   after a passing Test DoP (`force_dop`). Native DSD over ASIO is not implemented and returns an error
   ([source.rs](../crates/lyra-engine/src/source.rs), [routing.rs](../crates/lyra-engine/src/routing.rs)).
   The app allows DoP only for an explicit exclusive-mode endpoint whose Test DoP passed
   (`dsd_flags` in [settings.rs](../src-tauri/src/settings.rs)).
6. **Output open.** In exclusive mode the output probes `IsFormatSupported` at the **source** rate and
   `negotiate_exclusive` picks a container that holds every source bit at that rate (wider containers
   get zero low bits); the stream is marked bit-perfect. Shared mode hands the source format to the
   Windows mixer and is never marked bit-perfect ([wasapi_backend.rs](../crates/lyra-output/src/wasapi_backend.rs)).
7. **Process.** With DSP on, the worker runs one `DspChain`: ReplayGain gain → EQ → crossfeed (stereo
   only) → TPDF dither, in 64-bit float. With DSP off it calls `pad_frames`, which only pads the
   container ([dsp.rs](../crates/lyra-engine/src/dsp.rs), [worker.rs](../crates/lyra-engine/src/worker.rs)).
   EQ, crossfeed and ReplayGain changes reach a running engine as `SetEq` / `SetCrossfeed` / `SetGain`
   (`apply_eq`, `apply_crossfeed`, `apply_replaygain` in [engine/mod.rs](../src-tauri/src/engine/mod.rs));
   a device or output-mode change restarts the engine (`engine_start`).
8. **Render.** The worker keeps about 250 ms queued ahead of the device in a ring of about 2 s; the
   feeder thread pulls from the ring in an event-driven WASAPI loop and hands the bytes to the device
   ([worker.rs](../crates/lyra-engine/src/worker.rs) `FILL_TARGET`, [wasapi_backend.rs](../crates/lyra-output/src/wasapi_backend.rs)).
9. **Report.** Position comes from the frames the device consumed, about every 100 ms; VU peaks and RMS
   come from produced PCM about every 50 ms (not on DoP). The segment is bit-perfect when the output is
   bit-perfect, the delivery did not convert, and no DSP is on (`is_bit_perfect` checks in
   [worker.rs](../crates/lyra-engine/src/worker.rs)). The event thread sends these to the UI as
   `engine://event` and `signal_path`.
10. **Volume.** The knob sets the Windows endpoint volume (`endpoint_volume_set` →
    `IAudioEndpointVolume`), which applies after Lyra hands over the samples ([volume.rs](../src-tauri/src/volume.rs)).

**Gapless.** The worker opens the next track's decoder 5 s before the current one ends
(`DEFAULT_PREROLL` in [config.rs](../crates/lyra-engine/src/config.rs)). The same device format is
appended to the same ring with no gap; a different format drains the ring and reopens the device. Cue
tracks of one image share one decoder ([worker.rs](../crates/lyra-engine/src/worker.rs) module docs).

## Threads

The app and crate code uses plain OS threads; it spawns no async runtime tasks (no `tokio::spawn`,
no `tauri::async_runtime::spawn`, no `async fn`). Threads that libraries start on their own (for
example inside Tauri or WebView2) are not listed.

| Thread | Started in | What it does | Talks to others through |
|---|---|---|---|
| Webview / window thread | Tauri | Runs the WebView2 crash handler, which `with_webview` runs "on the webview's own (UI) thread" (comment in `install_webview_crash_recovery`, [lib.rs](../src-tauri/src/lib.rs)), and the `WM_SIZING` aspect-lock subclass, which "runs on the window's own thread" (comment in `install`, [window_aspect.rs](../src-tauri/src/window_aspect.rs)) | Windows messages; the aspect ratio and scale in static atomics ([window_aspect.rs](../src-tauri/src/window_aspect.rs)) |
| `lyra-engine-events` | `start` in [engine/mod.rs](../src-tauri/src/engine/mod.rs) | Turns each `EngineEvent` into an `EnginePayload` and emits it; rebuilds the signal path | Engine event channel (crossbeam, unbounded); `Arc<Shared>` of atomics and `Mutex`es shared with commands ([engine/events.rs](../src-tauri/src/engine/events.rs)) |
| `lyra-control` | `Engine::spawn` in [engine.rs](../crates/lyra-engine/src/engine.rs) | Transport state machine; owns the queue; the only sender of `EngineEvent` | `crossbeam_channel::select!` over handle commands and worker events ([control.rs](../crates/lyra-engine/src/control.rs)) |
| `lyra-decode-worker` | `Engine::spawn` | Opens decoders and the output, runs DSP or padding, fills the ring, measures position and meters; wakes every 5 ms; MMCSS "Audio" priority | `WorkerCmd` / `WorkerEvt` channels; the output ring ([worker.rs](../crates/lyra-engine/src/worker.rs)) |
| `lyra-output-feeder` | `open` in [wasapi_backend.rs](../crates/lyra-output/src/wasapi_backend.rs) | Real-time render loop under MMCSS "Pro Audio" | Lock-free `rtrb` ring; `SharedStats` atomics; stop `AtomicBool`; one "ready" message over a std `mpsc` channel |
| `lyra-output-tap` | same, only when a tap path is set | Copies device bytes to a file for QA (`lyra-play --tap`); the app never sets a tap path (`to_engine_config` in [settings.rs](../src-tauri/src/settings.rs)) | A second lock-free ring ([tap.rs](../crates/lyra-output/src/tap.rs)) |
| `lyra-diag-writer` | [diag.rs](../crates/lyra-output/src/diag.rs), only when `LYRA_DIAG` is set | Writes timing diagnostics to CSV | Preallocated queue drained off the real-time thread |
| `lyra-devicewatch-com` | `start` in [devicewatch.rs](../src-tauri/src/devicewatch.rs) | Parked COM (MTA) thread hosting the `IMMNotificationClient` | Sends `DeviceEvent` on a std `mpsc` channel |
| `lyra-devicewatch` | same | Applies the hot-plug policy (`decide`) and emits device lost / returned | Receives that channel; reads settings and `EngineState` |
| `lyra-quality-scan` | `quality_scan_library` in [quality.rs](../src-tauri/src/quality.rs) | Library quality scan | `Arc<AtomicBool>` cancel and scanning flags; its own SQLite connection |
| `lyra-replaygain-scan` | `replaygain_scan` in [replaygain.rs](../src-tauri/src/replaygain.rs) | Loudness scan into the ReplayGain store | `Arc<AtomicBool>` flags, `AtomicU64` counter; its own SQLite connection |
| `lyra-slsk-autostart` | `autostart` in [soulseek/mod.rs](../src-tauri/src/soulseek/mod.rs) | At launch, starts slskd if the plugin was left on and credentials exist; yields to manual changes | `SoulseekState` (`lifecycle` then `inner` mutexes, [lifecycle.rs](../src-tauri/src/soulseek/lifecycle.rs)) |
| `lyra-slsk-search` (one per search) | [soulseek/pollers.rs](../src-tauri/src/soulseek/pollers.rs) | Polls slskd every 1 s for up to 25 s | `SearchHandle` (shared state and a cancel flag) |
| `lyra-slsk-transfers` | same | Polls downloads every 1 s; emits transfer and import events | `Arc<AtomicBool>` run flag; `Arc<Mutex<HashMap>>` of imports |
| `lyra-slsk-memtest` | same, test-only (`LYRA_E2E`) | Synthetic search results for memory tests | as `lyra-slsk-search` |
| slskd output pumps (unnamed) | `pump` in [supervisor.rs](../crates/lyra-soulseek/src/supervisor.rs) | Copy slskd stdout / stderr to `slskd.log` with stored secrets and per-launch web credentials redacted | `Arc<Mutex<File>>` |
| "Open with" registration (unnamed) | `setup` in [lib.rs](../src-tauri/src/lib.rs); skipped when `LYRA_E2E` is set | Writes the HKCU "Open with" keys with `reg.exe` | none |
| foobar2000 window hider (unnamed) | `keep_hidden` in [foobar.rs](../src-tauri/src/foobar.rs); legacy backend only | Keeps a foobar2000 that Lyra started hidden for a few seconds | static atomics |

## Storage

Lyra keeps its data in the app config dir: `%APPDATA%\com.hoai.turntable`, or the folder in
`LYRA_CONFIG_DIR` when that variable is set (tests use it) ([paths.rs](../src-tauri/src/paths.rs),
[logging.rs](../src-tauri/src/logging.rs)).

| File or place | What it holds | Written by |
|---|---|---|
| `settings.json` | `AppSettings`: backend, device, output mode, per-device DSD and crossfeed, EQ, ReplayGain mode, appearance, Soulseek on/off and downloads folder | `settings::update`: read-modify-write under a `Mutex`, written atomically (temp file, flush, rename) ([settings.rs](../src-tauri/src/settings.rs)) |
| `dop-test-pending.json` | Endpoint volume to restore if the app stops during a Test DoP | [dop_restore.rs](../src-tauri/src/dop_restore.rs) |
| `playlists.sqlite` | Tables `playlists`, `playlist_items` (path, cue sub-track, repeat count); native reads, edits, imports and cue sheets filter to local fixed/removable drives via `EntryPaths` (without resolving symlinks/junctions; hidden rows keep their slots on edit) | [entry_path.rs](../crates/lyra-library/src/entry_path.rs), [playlists.rs](../crates/lyra-library/src/playlists.rs), [cue.rs](../crates/lyra-library/src/cue.rs) via [library.rs](../src-tauri/src/library.rs) |
| `tags.sqlite` | Tag cache keyed by path, modified time and size | [cache.rs](../crates/lyra-library/src/cache.rs) |
| `analysis.sqlite` | Quality analysis cache | [lyra-analysis cache.rs](../crates/lyra-analysis/src/cache.rs) via [quality.rs](../src-tauri/src/quality.rs) |
| `replaygain.sqlite` | Measured ReplayGain values | [lyra-library replaygain.rs](../crates/lyra-library/src/replaygain.rs) via [replaygain.rs](../src-tauri/src/replaygain.rs) |
| `covers/` | Album cover cache | `album_cover` in [albums.rs](../src-tauri/src/albums.rs) |
| `applog.conf`, `logs/app.<date>.log` | Log level and daily log files | [logging.rs](../src-tauri/src/logging.rs) and the `applog` crate ([APPLOG.md](APPLOG.md)) |
| `soulseek/` | `bin/slskd-0.26.2/slskd.exe`, `slskd/` (generated `lyra-slskd.yml`, `slskd.log`), `incomplete/` | [soulseek/mod.rs](../src-tauri/src/soulseek/mod.rs), [install.rs](../crates/lyra-soulseek/src/install.rs), [supervisor.rs](../crates/lyra-soulseek/src/supervisor.rs) |

Outside the config dir:

- **Secrets.** The Soulseek username, password and the generated slskd API key live in Windows Credential
  Manager under `Lyra Turntable/Soulseek/*`, not in files ([credentials.rs](../crates/lyra-soulseek/src/credentials.rs)).
  Per-launch slskd web credentials (`SLSKD_USERNAME`, `SLSKD_PASSWORD`, `SLSKD_JWT_KEY`) live only in
  the child environment for that launch ([supervisor.rs](../crates/lyra-soulseek/src/supervisor.rs)).
- **Webview localStorage.** A mirror of the settings (`tt.settings`) and UI preferences such as
  `tt.showList` ([tauri.ts](../src/shared/api/tauri.ts), [App.tsx](../src/app/App.tsx)).
- **Registry (HKCU).** "Open with" entries under `Software\Classes` ([foobar.rs](../src-tauri/src/foobar.rs) `register_open_with`).
- **Tauri app cache dir.** The Test DoP signal `dop-test-dsd64.dsf` ([dsd_test.rs](../src-tauri/src/dsd_test.rs)).
- **Folders the user chooses.** Soulseek downloads (default `<Music>\Lyra Soulseek`,
  [soulseek/models.rs](../src-tauri/src/soulseek/models.rs)) and M3U exports (`playlists_export_m3u` in
  [library.rs](../src-tauri/src/library.rs), chosen via native dialog in
  [file_dialog.rs](../src-tauri/src/file_dialog.rs)).
- **The user's audio files.** Playback, tag reading, quality and ReplayGain scans only read them
  ([quality.rs](../src-tauri/src/quality.rs), [lyra-analysis/src/lib.rs](../crates/lyra-analysis/src/lib.rs),
  [replaygain.rs](../src-tauri/src/replaygain.rs) module docs). The one write path is `write_tags` in
  [lyra-library replaygain.rs](../crates/lyra-library/src/replaygain.rs), called only by the
  `replaygain_write_tags` command, which the UI sends after the user confirms "Write tags to files…" in a
  dialog that names the files ([ReplayGain.tsx](../src/features/dsp/ReplayGain.tsx),
  [useReplayGain.ts](../src/features/dsp/useReplayGain.ts)).

## Optional parts

### Soulseek plugin (slskd sidecar)

- **Off by default.** Nothing runs until the user enables it; at launch it starts only if it was left on
  and credentials exist (`autostart` in [soulseek/mod.rs](../src-tauri/src/soulseek/mod.rs)).
- **Install.** On first enable Lyra downloads the pinned slskd 0.26.2 release from slskd's GitHub
  releases, checks its SHA-256 and deletes it on a mismatch ([install.rs](../crates/lyra-soulseek/src/install.rs)).
- **Process.** slskd runs as a separate child process with no console window. Lyra writes its YAML config
  with the web API bound to `127.0.0.1`, authentication enabled (`disabled: false`), and no shares by
  default; the login, API key, and fresh per-launch web credentials (`SLSKD_USERNAME`, `SLSKD_PASSWORD`,
  `SLSKD_JWT_KEY`, `SLSKD_NO_AUTH=false`) go to the child as environment variables, not into the file
  ([config.rs](../crates/lyra-soulseek/src/config.rs),
  [supervisor.rs](../crates/lyra-soulseek/src/supervisor.rs)). On Windows, `OsChild::spawn` starts the
  helper with `CreateProcessW` inside a private Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) and
  restricts inherited handles to stdio via `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`, so it ends with Lyra
  even on an unexpected exit ([supervisor/windows.rs](../crates/lyra-soulseek/src/supervisor/windows.rs)).
  Lifecycle transitions (enable, disable, credential update, autostart) are serialized in
  [soulseek/lifecycle.rs](../src-tauri/src/soulseek/lifecycle.rs), stopping the previous runtime before
  starting another; `shutdown_on_exit` (called on `RunEvent::Exit` in [lib.rs](../src-tauri/src/lib.rs))
  uses `try_lock()` so exit does not wait on a startup in progress while closing the job handle still
  ends the child ([soulseek/mod.rs](../src-tauri/src/soulseek/mod.rs)).
- **Talk.** A blocking REST client calls `http://127.0.0.1:<port>/api/v0/...` with an `X-API-Key` header
  ([client.rs](../crates/lyra-soulseek/src/client.rs)); poll threads turn results into events.
- **Build switch.** The Cargo feature `soulseek` (on by default) compiles the plugin in
  ([src-tauri/Cargo.toml](../src-tauri/Cargo.toml)).

### foobar2000 legacy backend

- Selected only by `backend: "foobar"` in `settings.json`; the default is `"native"`
  ([settings.rs](../src-tauri/src/settings.rs), [App.tsx](../src/app/App.tsx)).
- The **UI** talks to foobar2000's Beefweb plugin over HTTP at `localhost:8880`, through
  `tauri-plugin-http` ([FoobarBackend.ts](../src/entities/playback/FoobarBackend.ts)); the capability file
  allows only that address ([capabilities/default.json](../src-tauri/capabilities/default.json)).
- The shell starts foobar2000 hidden only when this backend is selected, foobar2000 is installed and not
  already running, and closes it on exit only if Lyra started it ([foobar.rs](../src-tauri/src/foobar.rs)).
- Formats Lyra does not decode itself (Opus, WavPack, APE) play only through this backend
  ([README §5](../README.md#5-supported-formats)).

### Microsoft Store build

[build-msix.ps1](../packaging/msix/build-msix.ps1) builds with `--no-default-features` (no Soulseek in
the Rust code) and `VITE_STORE_EDITION=1`, which hides the Soulseek panel in the UI
([edition.ts](../src/shared/lib/edition.ts)). The GitHub installer is the default build
([CHANGELOG.md](../CHANGELOG.md) 1.1.5).

## Design decisions and trade-offs

ADR numbers (for example ADR-004) appear in code comments. The ADR texts are kept outside this
repository ([README §7.3](../README.md#73-how-it-is-built)); the reasons below are the ones written
in this repository.

| Decision | Why (as the repo states it) | Trade-off or cost (as the repo states it) | Source |
|---|---|---|---|
| Own Rust engine; foobar2000 kept only as a legacy backend | "A single process: no hidden window, no dependency on foobar2000's install path or on Beefweb"; "Full control: … a bit-perfect mode that is verified" | "a home-grown engine will not make music sound better than foobar2000"; "Losing 20 years of foobar2000 maturity"; "No pure-Rust decoders for APE, WavPack or Opus" | [PLAN-replace-foobar2000.md](PLAN-replace-foobar2000.md) §0 |
| WASAPI exclusive is the default output (`wasapi` crate, not `cpal`) | "`cpal` does not support exclusive mode, so it cannot meet the bit-perfect goal"; "Keep WASAPI exclusive as the default, ASIO as an advanced option" | "Exclusive mode silences other apps"; shared mode stays as a switch "only for troubleshooting" | [PLAN-replace-foobar2000.md](PLAN-replace-foobar2000.md) §2, §6; [README §3.1](../README.md#31-choose-an-exclusive-output-lyra--settings); `EngineConfig::default` in [config.rs](../crates/lyra-engine/src/config.rs) |
| Never resample, never drop bits; pad into a wider container | "The one rule that matters: never lose bits and never resample" | "Bit-perfect only works at rates the output device accepts" | [negotiate.rs](../crates/lyra-output/src/negotiate.rs); [README §7.2](../README.md#72-hardware-notes) |
| Volume is the Windows endpoint volume, not digital gain | "Windows applies it after Lyra hands over the samples, so the stream itself stays bit-perfect" | "a device without hardware volume may ignore it in exclusive mode" | [README §3.2](../README.md#32-volume); [volume.rs](../src-tauri/src/volume.rs) |
| One 64-bit float DSP stage, skipped entirely when off | Samples make "one 64-bit-float round-trip and pick up the TPDF dither once"; when off, "the bit-perfect path is byte-for-byte unchanged" | A path that runs it "is not bit-perfect" and the badge turns amber; an active DSP stage forces DSD to the DSD-to-PCM path | [dsp.rs](../crates/lyra-engine/src/dsp.rs); [lyra-eq lib.rs](../crates/lyra-eq/src/lib.rs); `set_dsp_active` in [source.rs](../crates/lyra-engine/src/source.rs) |
| ReplayGain applied as digital gain (option B) first | "ship option B first"; option A (device volume) "needs a design for knob + RG composition in exclusive mode and the hardware benchmark" | "not bit-perfect; badge amber" | [ROADMAP.md](ROADMAP.md) (2026-12-15 decision) |
| ReplayGain boost capped at +12 dB | A near-silent or mistagged file "would blast noise into headphones"; +12 dB is "safer than foobar2000's +20 dB realtime-scanner default" | Boosts above +12 dB are clamped and the track is flagged "capped" | `MAX_BOOST_DB` in [lyra-core replaygain.rs](../crates/lyra-core/src/replaygain.rs) |
| ReplayGain values stored in Lyra; writing tags is a separate, confirmed action | "Default never touches the audio files" | No trade-off is recorded in the repo. | [ROADMAP.md](ROADMAP.md) ("ReplayGain = option C") |
| DSD delivery per device: PCM by default, DoP only after a passing Test DoP | "Windows can't tell whether a DAC accepts DoP, and a DoP stream on a DAC that doesn't would play as loud noise" | Lyra "re-asks after you change the DAC or its driver"; a DoP pass is not carried to a fallback device | [README §3.4](../README.md#34-hi-res-pcm-and-dsd); [settings.rs](../src-tauri/src/settings.rs); `apply_resolved_device` in [engine/mod.rs](../src-tauri/src/engine/mod.rs) |
| ASIO deferred (feature `asio` off by default) | "forced DoP over WASAPI exclusive gives native DSD64 on the Sony NW-A55 … so ASIO is not needed for native DSD on that DAC" | No raw native DSD or higher DSD rates; ASIO "needs LLVM/libclang and the Steinberg ASIO SDK (licence)" | [BACKLOG-polish.md](BACKLOG-polish.md) ("Decision 2026-12-13: ASIO deferred"); [lyra-output Cargo.toml](../crates/lyra-output/Cargo.toml) |
| The exclusive device stays open on Stop | Releasing it was "Deferred from the 1.0.2 underrun fix because it needs a UX call on the re-open cost (~70-130 ms open + possible DAC relock click on the next play)" | Other apps cannot use the device until it is released; the idle stream keeps clocking silence | [BACKLOG-polish.md](BACKLOG-polish.md) ("Open: release the audio device on Stop"); `stop` in [worker.rs](../crates/lyra-engine/src/worker.rs) |
| Prime a 250 ms real-audio cushion before starting the device (ADR-017) | The DSD start-up ticks came from "a startup race, not steady converter cost" | "Start latency grows by the prime time (DSD idle ~130 ms …)" | [BACKLOG-polish.md](BACKLOG-polish.md); `FILL_TARGET` in [worker.rs](../crates/lyra-engine/src/worker.rs); `run_loop` in [wasapi_backend.rs](../crates/lyra-output/src/wasapi_backend.rs) |
| Soulseek through an unmodified slskd sidecar, downloaded on first enable | "Lyra never links slskd's code"; not bundled to keep "the installer small and the AGPL component clearly separate" | About 55 MB download on first enable | [lyra-soulseek lib.rs](../crates/lyra-soulseek/src/lib.rs); [install.rs](../crates/lyra-soulseek/src/install.rs); [CHANGELOG.md](../CHANGELOG.md) 1.1.0 |
| Soulseek shares nothing until the user picks folders | "Lyra never shares a folder until the user explicitly chooses one" | "the Soulseek network expects sharing" | [config.rs](../crates/lyra-soulseek/src/config.rs) |
| One settings file, serialized and atomic writes | "one panel no longer overwrites changes saved by another. The file is written atomically" | No trade-off is recorded in the repo. | [CHANGELOG.md](../CHANGELOG.md) 1.1.1; `update_file`, `write_atomic` in [settings.rs](../src-tauri/src/settings.rs) |
| The "keep Default Playlist" flag lives in `settings.json`, not localStorage | "clearing the webview cache no longer wipes a real playlist" | No trade-off is recorded in the repo. | `default_touched` in [settings.rs](../src-tauri/src/settings.rs) |
| SQLite for playlists and caches | No reason is recorded in the repo (the plan said "SQLite or JSON"). | No trade-off is recorded in the repo. | [PLAN-replace-foobar2000.md](PLAN-replace-foobar2000.md) §4 |
| File logging with `applog` in the config dir | "About 30 `eprintln!` calls write nowhere when the GUI exe runs on Windows"; next to the exe "loses logs on upgrade or uninstall" | "Logs contain music file paths and playlist titles"; Windows locks the config dir while Lyra runs | [applog design](superpowers/specs/2026-12-18-applog-design.md); [APPLOG.md](APPLOG.md) |
| Resizable window with an aspect lock; the UI is one layout scaled with CSS `zoom` | No reason is recorded in the repo for this design; CHANGELOG 1.1.2 records the change | No trade-off is recorded in the repo. | `resizable`, `maximizable` in [tauri.conf.json](../src-tauri/tauri.conf.json); [window_aspect.rs](../src-tauri/src/window_aspect.rs); [CHANGELOG.md](../CHANGELOG.md) 1.1.2 |
| Native playlists and cue sheets restricted to local fixed/removable drives | Reject network paths, mapped drives (`DRIVE_REMOTE`), streams and reserved names consistently across imports, edits and saved rows | NAS users must keep local copies; paths are checked lexically (`std::path::absolute`) and not resolved through symlinks or junctions | [entry_path.rs](../crates/lyra-library/src/entry_path.rs); [CHANGELOG.md](../CHANGELOG.md) 1.1.8 |
| Native file dialogs owned by Rust for AutoEQ and playlist import/export | Keep selection and file handling together and validate extensions (plus UTF-8 and 64 KiB cap for AutoEQ); remove `dialog:allow-save` from the WebView capability | Native dialogs require a desktop session for manual testing; AutoEQ presets must fit in 64 KiB | [file_dialog.rs](../src-tauri/src/file_dialog.rs); [eq.rs](../src-tauri/src/eq.rs); [capabilities/default.json](../src-tauri/capabilities/default.json) |
| Repeatable builds and Sigstore attestation (no Authenticode yet) | Deterministic `lyra.exe` (`/Brepro`), NSIS `SetDateSave off`, Cargo path remap; keyless Sigstore build-provenance attestation with `.sigstore.json` bundle from 1.1.9 on | Cross-machine reproduction is not yet proven; Windows SmartScreen does not read Sigstore attestations | [2026-12-20-repeatable-build.md](benchmarks/2026-12-20-repeatable-build.md); [release.yml](../.github/workflows/release.yml) |

## Where to read next

- [README.md](../README.md): what Lyra does, install, bit-perfect setup, formats.
- [CONTRIBUTING.md](../CONTRIBUTING.md): how to build, test and send changes.
- [AGENTS.md](../AGENTS.md): module map of the UI and import rules.
- [APPLOG.md](APPLOG.md): how logging works and how to read a log line.
- [ROADMAP.md](ROADMAP.md): planned work and recorded decisions.
- [SECURITY.md](../SECURITY.md): how to report a security problem.
- [GOVERNANCE.md](../GOVERNANCE.md): who decides and maintains the project.
