# Logging with `applog` (how to write a log line in Lyra)

Why and how it was chosen: `docs/superpowers/specs/2026-12-18-applog-design.md`.

## Call

```rust
use applog::applog;
applog!(info, CRT_ENG, 1, "track changed", P1(path), P2("frames", n));
```

- The id is a number greater than 0, sequential per tag, unique for that tag.
- Log line: `ts=<local time>, LEVEL, tag=<tag>, id=<n>, "message", ...`. To find the code behind
  `tag=CRT_ENG, id=12` run `rg -U '\bCRT_ENG,\s*0*12\b'`. A line with `target` comes from a library.

## Files

In the app config dir `%APPDATA%\com.hoai.turntable\` (or `LYRA_CONFIG_DIR`): `applog.conf` and
`logs/app.<date>.log`. The app creates a default `applog.conf` on first run and sets the working
directory there at the start of `run()`. Set `level=debug` in the file; it applies in about 1 second.

## Tags

`APP_` is the Tauri shell (`src-tauri/src`), `CRT_` is a crate under `crates/`.

| Tag | Scope |
|---|---|
| `APP_MAIN` | `lib.rs`, `audio_files.rs` |
| `APP_ENG` | `engine.rs` |
| `APP_DEV` | `devicewatch.rs`, `volume.rs` |
| `APP_DOP` | `dop_restore.rs`, `dsd_test.rs` |
| `APP_CFG` | `settings.rs`, `eq.rs`, `crossfeed.rs`, `signalpath.rs` |
| `APP_LIB` | `library.rs`, `albums.rs` |
| `APP_QA` | `quality.rs` |
| `APP_RG` | `replaygain.rs` |
| `APP_SLSK` | `soulseek/` |
| `APP_WIN` | window events in `lib.rs` (resize, scale factor, move, focus) |
| `APP_UI` | `uilog.rs`: events the webview reports through `uiLog` (`src/uiLog.ts`) |
| `CRT_ENG` | `lyra-engine`: `control`, `engine` |
| `CRT_ENG_SRC` | `lyra-engine`: `worker`, `source`, `routing`, `sink`, `dsp` |
| `CRT_OUT` | `lyra-output`: `handle`, `negotiate`, `types` |
| `CRT_OUT_WAS` | `lyra-output`: `wasapi_backend`, `mmcss` |
| `CRT_OUT_ASIO` | `lyra-output`: `asio_backend` |
| `CRT_DEC` | `lyra-decode` |
| `CRT_DSD` | `lyra-dsd` |
| `CRT_LIB_TAG` | `lyra-library`: `tags`, `artwork`, `cue` |
| `CRT_LIB_PL` | `lyra-library`: `playlists` |
| `CRT_LIB_CACHE` | `lyra-library`: `cache` |
| `CRT_LIB_ALB` | `lyra-library`: `albums`, `replaygain` (no log lines yet) |
| `CRT_ANA` | `lyra-analysis` |
| `CRT_SLSK` | `lyra-soulseek` |
| `CRT_EQ` | `lyra-eq` (reserved, no log lines yet) |

A new area needs a new tag added to this table.

## Things to know

- Logs contain music file paths and playlist titles. Read a log before sharing it.
- `logging::init` sets the process working directory to the config dir, so child processes
  (foobar2000, slskd has its own explicit cwd) inherit it and Windows locks that directory while Lyra runs.
- The config dir is built from `%APPDATA%` (or `LYRA_CONFIG_DIR`), the same assumption as
  `settings::config_dir`; the first log line (`=== START ===`) prints it.
- Never log a whole command or list: log counts (see `cmd_label` in `src-tauri/src/engine/mod.rs`).
  The `ui_log` command (what `uiLog` calls) caps the event name (100 chars) and the detail (2 KB).

## Levels

`error` = a feature is lost. `warn` = fallback or skipped item. `info` = lifecycle event.
`debug` = event detail.

## Rules

- Never log in the real-time path (feeder thread, ring buffer, EQ sample processing) or per frame
  or per sample. Use `LYRA_DIAG` there.
- Never log secrets (Soulseek credentials, tokens).
- In `src/`, never swallow an error with an empty `catch`; report it with `uiLog(level, event, detail)`.
- Do not use `eprintln!` for diagnostics in app or library code. The tools (`lyra-play`,
  `lyra-probe`, `lyra-fuzz`) keep `println!` as their output.
- The workspace test that calls `applog::assert_unique_ids` must pass after every new log line.
