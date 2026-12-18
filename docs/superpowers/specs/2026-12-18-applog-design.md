# Design: add the `applog` crate to Lyra

Date: 2026-12-18. Status: waiting for approval.

## Intent

Lyra has no logging today. About 30 `eprintln!` calls write nowhere when the GUI exe runs on Windows,
so errors vanish. We need a log file where every line leads straight to the code that wrote it, so
bugs from real users can be traced. The `applog` crate (v0.2.0) does this: it writes
`logs/app.<date>.log`, every call site has a fixed `tag` and `id`, and the level can be changed while
the app runs through `applog.conf`.

## Goals

- Every `eprintln!` in the app shell and the library crates becomes `applog!`.
- Add log lines for important events: app lifecycle, engine, device, import, scan, Soulseek.
- Log and config live in the app's config directory and survive upgrades and uninstalls.
- One test catches a duplicate `tag` + `id` across the whole workspace.

## Non-goals

- No logging in the real-time path (feeder, ring buffer, EQ sample processing). `LYRA_DIAG`
  (`lyra-output/src/diag.rs`) keeps covering timing and underruns.
- No change to `println!` in the tools `lyra-play`, `lyra-probe`, `lyra-fuzz`: it is their main output.
- No per-frame or per-sample logging. No secrets in logs (Soulseek credentials, tokens); use
  `redact_secrets` when a string may contain one.
- No settings UI in this change (later, see "Later"). Users edit `applog.conf` by hand for now.

## Anti-goals

- Logging that causes audio glitches or underruns.
- Logs that expose music paths or credentials beyond what is needed to trace a bug.
- Two call sites with the same `tag` and `id`.

## Chosen approach

**Dependency:** `applog = { git = "https://github.com/caihuuthuc/applog-crate.git" }` in the
`Cargo.toml` of each crate that logs. `Cargo.lock` pins the commit (currently `9347e82`). Not a `path`
dependency, because other machines and CI cannot build that. The app does not need to add `tracing` or
`tracing-subscriber`.

**File location (option B, chosen):** `applog.conf` and `logs/` live in the app config directory,
next to settings and cache: `%APPDATA%\com.hoai.turntable\` (or the `LYRA_CONFIG_DIR` directory when
that variable is set, as in `settings::config_dir`). At the very start of `run()` in
`src-tauri/src/lib.rs`:

1. Turn every path in `std::env::args()` into an absolute path, so a relative path from "Open with"
   keeps working.
2. Create the config directory if missing, and write a default `applog.conf` if the file is missing.
3. `set_current_dir` to that directory.
4. `applog::init()`.

`settings::config_dir` needs an `AppHandle`, which does not exist yet at this point, so a function that
computes the same path without an `AppHandle` is needed (the plan must confirm both return the same
directory). Only `lyra-soulseek/supervisor.rs` uses `current_dir`, and only for a child process, so it
is not affected.

Default `applog.conf` (the installer does not need to ship this file):

```text
level=info
lib_level=warn
file=logs/app.log
rotation=daily
keep=14
```

**Tag prefix:** `APP_` for the app shell (`src-tauri`), `CRT_` for crates. The full tag table is in
`docs/APPLOG.md`. Ids run sequentially from 1 per tag. `applog::assert_unique_ids` catches duplicates.

**Levels:** `error` = a feature is lost; `warn` = fallback or skipped item; `info` = lifecycle event;
`debug` = event detail.

**Tests:** one test at the workspace root calls `applog::assert_unique_ids` with the repo root (not only
`"src"`, because the workspace has several crates). One more test checks that a relative "Open with"
path still resolves after the working directory changes.

## Approaches considered

- **Tag per crate** (about 12 tags): `LIB` would mix playlists, cache and ReplayGain. Rejected.
- **Tag per module** (about 30 tags): too fine, hard to remember. Rejected.
- **Tag per functional group** (23 tags, see `docs/APPLOG.md`): chosen.
- **File location:** A (next to the exe) loses logs on upgrade or uninstall; C (only set "Start in" on
  the shortcut) breaks with "Open with" and single-instance launches. B chosen.

## Later

- A settings UI for logs. It may include a button that compresses the `logs/` directory into a zip and
  lets the user choose where to save it (the app already has the Tauri dialog plugin for the save
  dialog). It needs a design artifact and Hoai's approval before any UI code (CLAUDE.md, UI work rule),
  and a zip crate. Not part of this change.

## Left to the plan

- Order of conversion: `src-tauri` and `lyra-engine` first, the other crates after.
- Where the function that computes the config directory without an `AppHandle` lives.
- The exact list of events to log under each tag.
