# Lyra Turntable security design and assurance case

This page says what you can and cannot expect from Lyra Turntable in security, and why we think the
expectations hold. It does **not** say that Lyra is secure or audited. It says what was checked, how,
and what remains. Every claim points to a file you can open. If this page and the code disagree, the
code is right; please report it as [SECURITY.md][security] describes.

Read [ARCHITECTURE.md][arch] first for the parts of Lyra and how they connect. See also
[PRIVACY.md][privacy] (what data stays on your PC) and [GOVERNANCE.md][governance] (who maintains Lyra).

## What you can expect

These are Lyra's security requirements. Each one is met to the degree stated in the
[assurance case](#assurance-case), which also lists what remains open.

| # | Requirement | Kept by (evidence) |
|---|---|---|
| R1 | **Your audio files are not changed by default.** Playback, tag reading, quality analysis and ReplayGain scans only read them. Lyra writes to an audio file only through the "Write tags to files…" action, after a confirmation dialog that names the files. | `write_tags` in [lyra-library replaygain.rs][lib-rg] is the only audio-file write; only the `replaygain_write_tags` command calls it ([replaygain.rs][app-rg]); the dialog is in [ReplayGain.tsx][ReplayGain.tsx] and [useReplayGain.ts][useReplayGain.ts]. Tests: `scan_leaves_the_audio_file_byte_identical` ([lyra-library replaygain.rs][lib-rg]), [read_only.rs][read_only.rs] |
| R2 | **No telemetry.** Lyra sends no usage or analytics data. The HTTP connections in Lyra's code are: the UI may contact foobar2000's Beefweb server on this computer (`localhost:8880`) over plain HTTP; and, only when you turn Soulseek on, one HTTPS download of slskd from slskd's GitHub releases plus local HTTP to slskd on `127.0.0.1`. slskd itself then connects to the Soulseek network. | [PRIVACY.md][privacy]; HTTP permission limited to two loopback origins in [default.json][default.json]; `BASE` in [types.ts][types.ts]; `download_url` in [install.rs][install.rs]; [client.rs][client.rs] |
| R3 | **Soulseek is off by default and shares no folder until you pick one.** | `soulseek_enabled: false` and test `soulseek_enabled_defaults_false_and_round_trips` ([settings.rs][settings.rs]); `directories: []` and test `yaml_has_loopback_and_no_secrets` ([config.rs][slsk-config]) |
| R4 | **Soulseek credentials stay in Windows Credential Manager.** Lyra stores your username and password there and hands them to slskd only as environment variables. On each launch Lyra also generates fresh random web credentials (`SLSKD_USERNAME`, `SLSKD_PASSWORD`, `SLSKD_JWT_KEY`) in the child environment (`SLSKD_NO_AUTH=false`). Lyra does not write the password, the web credentials or the slskd API key into its settings, the slskd config file or its own log lines; slskd's console output is copied to `slskd.log` with these secrets replaced (area C below). The UI never receives them back. | `TARGET_PASSWORD` and test `credentials_debug_is_redacted` ([credentials.rs][credentials.rs]); `build_spec` and tests `config_written_without_secrets`, `web_credentials_are_private_and_fresh_per_launch` ([supervisor.rs][supervisor.rs]); `status_of` returns the username only ([soulseek/mod.rs][slsk-mod]) |
| R5 | **The slskd download is pinned and checked before use.** Lyra downloads slskd 0.26.2 and checks its SHA-256 against a value in the code before unpacking. A mismatch deletes the file. The unpacker checks every entry first and refuses the whole archive if any entry would land outside its folder or is a symbolic link. | `WIN_X64_SHA256`, `ensure_slskd_reporting`, `extract` in [install.rs][install.rs]; tests `verify_rejects_and_deletes_on_mismatch`, `ensure_slskd_refuses_corrupt_download`, `ensure_slskd_reporting_signals_verify_before_refusing_corrupt`, `extract_rejects_zip_slip`, `extract_rejects_symlink_entry_pointing_outside`, `extract_rejects_absolute_symlink_target`, `extract_symlink_then_file_through_it_writes_nothing_outside`, `extract_writes_nothing_when_a_later_entry_is_refused` |
| R6 | **slskd's web API listens on this computer only and exits with Lyra.** It is bound to `127.0.0.1` with authentication enabled (`disabled: false`) and fresh per-launch web credentials (`SLSKD_USERNAME`, `SLSKD_PASSWORD`, `SLSKD_JWT_KEY`). Lyra calls it with a random 48-hex-character API key (24 random bytes from the OS) limited to `127.0.0.1/32`, and never follows an HTTP redirect from it. On Windows, the helper starts inside a private Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) so it ends with Lyra even on unexpected exit, and lifecycle changes are serialized so a previous helper stops before another starts. | `to_yaml`, `generate_api_key`, `api_key_env_value` and tests `api_key_is_hex_and_long_enough`, `api_key_env_restricts_role_and_cidr` ([config.rs][slsk-config]); `SLSKD_HTTP_IP_ADDRESS`, `build_spec` ([supervisor.rs][supervisor.rs]); `OsChild::spawn` ([supervisor/windows.rs][supervisor-win]) and tests `sidecar_follows_owner_lifetime`, `explicit_stop_waits_for_exit` ([lifetime.rs][slsk-lifetime]); `SoulseekState` and tests `apply_stops_previous_runtime_before_starting_again`, `exit_does_not_wait_for_a_startup_in_progress` ([lifecycle.rs][slsk-lifecycle]); `redirect::Policy::none()` in [client.rs][client.rs] |
| R7 | **Hearing and equipment safety.** ReplayGain, including the preamp, never boosts by more than +12 dB. DSD goes to the DAC as PCM by default. DoP is used only on an explicit device in exclusive mode whose saved setting is DoP with a passed Test DoP, and it is not carried over to a fallback device. Test DoP lowers the device volume during the test; a restore record saved before the change puts the volume back after a crash or close. | `MAX_BOOST_DB` and tests `huge_positive_tag_gain_is_capped_to_12db`, `cap_includes_the_preamp` ([lyra-core replaygain.rs][core-rg]); `dsd_flags` and tests `dsd_flags_dop_only_after_tested`, `dsd_flags_per_device` ([settings.rs][settings.rs]); test `dop_permission_stays_on_the_tested_endpoint` ([events.rs][events.rs]); [dsd_test.rs][dsd_test.rs]; [dop_restore.rs][dop_restore.rs] and tests `arm_then_read_then_clear_roundtrips`, `corrupt_record_is_ignored_not_panics` |
| R8 | **Lyra tells you when it changes the sound.** A stream is marked bit-perfect only when the output is exclusive and bit-exact, the DSD delivery did not convert, and no DSP is on. Shared mode is never marked bit-perfect. | `is_bit_perfect` checks in [worker.rs][worker.rs]; `eq_badge` in [events.rs][events.rs]; test `shared_output_is_never_bit_perfect_even_with_dsp` ([signalpath.rs][signalpath.rs]) |
| R9 | **Malformed files give an error, not a crash, in Lyra's own readers.** The DSF and DFF readers, the FLAC metadata repair, the quality analyzer, and the cue and playlist readers are built to return an error (or skip the bad line or track) on bad input. Quality scans reject out-of-range sample rates, non-finite float samples, empty reads and incomplete exact-length streams without caching them, and catch per-track panics so a library scan keeps moving. A crash on a crafted file is a bug; please report it. | Module docs of [util.rs][dsd-util] and [flac_sanitize.rs][flac_sanitize.rs]; tests in [lyra-dsd robustness.rs][dsd-robust] and [lyra-decode robustness.rs][decode-robust]; `analyze` in [lyra-analysis lib.rs][analysis-lib], `open_for_analysis` in [lyra-decode lib.rs][decode-lib], and tests `analysis_checks_source_rate`, `analysis_rejects_incomplete_wav_without_caching_it`, `analysis_continues_with_next_track`, `fast_row_does_not_satisfy_full_request` in [lyra-analysis cache.rs][analysis-cache]; one fuzzing run of 6,891,754 mutated inputs with 0 crashes and 0 hangs ([2026-12-13 long tests][longtests]) |
| R10 | **No admin rights.** The installer is the default Tauri NSIS per-user install. "Open with" entries go under `HKCU` only. Lyra asks for no elevation. | `bundle` in [tauri.conf.json][tauri.conf.json] (no install-mode override); `register_open_with` in [foobar.rs][foobar.rs]; [build.rs][build.rs] (plain `tauri_build::build()`) |
| R11 | **Releases come from CI after the checks pass, with a Sigstore attestation.** The workflow publishes an installer only after type checks, component and smoke tests, clippy and the Rust tests pass. From version 1.1.9 on, the release job attaches a keyless Sigstore build-provenance attestation and publishes the signed `.sigstore.json` bundle next to the installer, after verifying both. Release notes also show the installer's SHA-256 and the commands to check it. | `needs: [plan, build]`, `actions/attest`, `gh attestation verify` and the `if:` of the release job in [release.yml][release.yml]; [release-notes.sh][release-notes.sh] |
| R12 | **CI holds no long-lived secret.** The workflows use no repository secrets. The default token is read-only; only the release job may write or request a short-lived OIDC signing token, and it never runs for pull requests. Checkouts do not keep credentials. Weekly dependency audits and monthly Dependabot updates run separately. | `permissions`, `persist-credentials: false`, release-job `if:` in [release.yml][release.yml]; [audit.yml][audit.yml]; [dependabot.yml][dependabot.yml] |

## What you cannot expect

- **No audit.** Lyra has had no third-party security audit and no penetration test. The review behind
  this page was a static, AI-assisted code review ([details](#what-was-checked-how-and-what-remains)).
- **No sandbox.** Audio, tag, cue and playlist files are parsed inside the Lyra process with your user
  rights. A bug in a parser, Lyra's own or a library's (`symphonia`, `lofty`), affects the whole app.
- **No protection from software that already runs as you.** A program running under your Windows
  account can read Lyra's settings, databases and logs, read your Credential Manager entries, and
  change Lyra's files. That is how Windows works; Lyra does not try to defend against it.
- **No Windows publisher signature.** The installer is not Windows Authenticode code-signed, so
  SmartScreen can still warn. From version 1.1.9 on, each release installer has a keyless Sigstore
  build-provenance attestation (and a downloadable `.sigstore.json` bundle) that proves it came from
  this repository's release workflow, but Windows does not read it. The SHA-256 is published in the
  same GitHub release. Lyra has no auto-updater; install the latest release yourself (only the latest
  gets fixes, see [SECURITY.md][security]).
- **No privacy on Soulseek.** Soulseek is a legacy peer-to-peer protocol, and Lyra adds no encryption
  to peer traffic. Treat your searches, downloads and shared folders as visible to other peers and to
  the network operator; peers see your IP address. Files you download come from strangers. Use a
  Soulseek password that you do not use anywhere else.
- **No login on the Beefweb connection.** The legacy foobar2000 connection is plain HTTP on this
  computer, and Lyra uses it without a login. It is meant for a foobar2000 you run yourself.
- **Inline style attributes in the WebView.** The WebView now defines a Content Security Policy
  ([tauri.conf.json][tauri.conf.json]) that blocks remote scripts, frames, objects and form actions,
  while allowing `'unsafe-inline'` for `style-src-attr` (React inline styles). Requests to Beefweb go
  through `tauri-plugin-http`, outside WebView `connect-src`.
- **No symlink resolution on local paths:** Native playlists, cue sheets, Soulseek folder checks, and
  scan/library commands accept only local fixed or removable drives and skip mapped network drives
  (`DRIVE_REMOTE`), network paths, streams and reserved device names ([entry_path.rs][entry_path.rs]),
  but paths are checked lexically with `std::path::absolute` and are **not** resolved through symlinks,
  junctions or reparse points inside local folders.
- **No integer overflow checks in release builds.** This is the Rust default ([Cargo.toml][root-cargo]
  sets no `overflow-checks`); an overflow wraps instead of stopping.
- **Logs are not anonymous.** Log files contain music file paths and playlist titles ([APPLOG.md][applog]).
  Read a log before you share it.
- **Not every input is checked against an allowlist yet** (see [Input validation](#input-validation)).

Issues found in this review that are not yet fixed are tracked privately, and fixed vulnerabilities are
listed in release notes as [SECURITY.md][security] describes.

## Assurance case

**Claim.** Lyra meets the requirements in [What you can expect](#what-you-can-expect) to the degree
stated there. The remaining risks are the ones in [What you cannot expect](#what-you-cannot-expect) and
[Known weak spots](#known-weak-spots).

**Argument.** (1) The threat model names what we protect, from whom, and where data enters. (2) Each
trust boundary is enforced at a named place in the code. (3) The eight Saltzer and Schroeder design
principles are applied, and we say where only partly. (4) Each CWE Top 25 (2024) weakness is countered,
partly countered, or does not apply, with a reason. (5) Inputs are checked and hardening is in place,
with gaps listed. **Evidence** is code, tests that run in CI on every change to the app
([release.yml][release.yml]), and configuration. The limits of this evidence are in
[What was checked, how, and what remains](#what-was-checked-how-and-what-remains).

### Threat model

**Assets**

| Asset | Why it matters |
|---|---|
| Your audio files | They must not be changed or damaged without your explicit action (R1). |
| Soulseek credentials and the slskd API key | They control your Soulseek account and the local slskd engine. |
| Your other files and folders | Lyra reads files you open, and slskd publishes the folders you choose to share. |
| Privacy | Your IP address, what you listen to (playlists, logs), and what you search for and share on Soulseek. |
| Hearing and equipment safety | A DoP stream on a DAC that does not support DoP plays as loud noise; a large ReplayGain boost can be loud (capped at +12 dB); Test DoP plays to a real device. |
| Release integrity | You run the installer with your user rights. |

**Actors**

| Actor | What they can do |
|---|---|
| Author of a malicious audio, tag, cue or playlist file, including a Soulseek peer | Get a crafted file onto your disk (download, share, email); as a peer, also send search results and file names. |
| A malicious website in your browser | Make your browser send requests to services on this computer. |
| Another local process of the same user | Start `lyra.exe` with arguments, write Lyra's data folder, read your user's data (see [What you cannot expect](#what-you-cannot-expect)). |
| A compromised dependency or CI component | Change code that is built into Lyra or the release (crates, npm packages, GitHub Actions). |
| A compromised maintainer account | Merge changes and publish releases ([GOVERNANCE.md][governance]). |

**Entry points** (the six areas of the review)

- **A. Untrusted files:** audio, tags, cue sheets and playlists, opened by you, dropped on the window,
  passed by "Open with", or downloaded through Soulseek.
- **B. Windows API `unsafe` code:** device volume, device notifications, window aspect lock, WebView2
  crash recovery, Credential Manager, thread priority.
- **C. Soulseek plugin:** slskd download and unpack, the slskd process and its local API, peer data,
  downloads and shares.
- **D. foobar2000 Beefweb connection:** HTTP to `localhost:8880` from the UI; starting foobar2000.
- **E. Tauri commands, capabilities and the WebView:** every call from the UI into Rust.
- **F. Release workflow and supply chain:** [release.yml][release.yml], lockfiles, GitHub Actions.

Each table below lists the STRIDE threats for one entry point (Spoofing, Tampering, Repudiation,
Information disclosure, Denial of service, Elevation of privilege) and how they are countered.

#### A. Untrusted audio, tag, cue and playlist files

| | Threat | How it is countered (evidence) |
|---|---|---|
| S | A file claims to be another format | Each reader checks the file's own header before decoding (DSD headers against fixed values in [dsf.rs][dsf.rs] and [dff.rs][dff.rs]); a file that fails is an error, not a guess. |
| T | Lyra changes or damages the file | Read-only by default (R1). |
| R | — | Not relevant: a single-user local app keeps no shared records. |
| I | File content leaks | Tag text and art are shown only in Lyra's window; no telemetry (R2). |
| D | A crafted file crashes or hangs Lyra | Errors instead of panics in Lyra's own readers (R9); quality scans catch per-track panics and reject bad rates, non-finite float samples, empty reads and incomplete exact-length streams without caching them ([lyra-analysis lib.rs][analysis-lib], [lyra-analysis cache.rs][analysis-cache]); decoding runs on the decode worker, not the real-time output thread ([worker.rs][worker.rs]). |
| E | A crafted file runs code | Rust memory safety; `#![forbid(unsafe_code)]` in seven parser/engine crates and `#![deny(unsafe_code)]` in `lyra-library` with one narrow `GetDriveTypeW` call (see [Hardening](#hardening)); file content is never passed to a shell or used to start a program. |

What remains: parsers run without a sandbox; third-party parser code was not audited; fuzzing is not
routine and does not cover every parser. Open items from this review are tracked privately.

#### B. Windows API `unsafe` code

| | Threat | How it is countered (evidence) |
|---|---|---|
| S | — | Not relevant: the data comes from Windows or from Lyra itself. |
| T | Memory corruption in foreign-function calls | `unsafe` only in a known set of files ([Known weak spots](#known-weak-spots)); buffers are owned by Rust; values from the UI are checked first (aspect ratio finite and 0.4–3.0 in [window_aspect.rs][window_aspect.rs]; volume clamped to 0–1 in [volume.rs][volume.rs]). |
| R | — | Not relevant. |
| I | Credential bytes leak | `CredFree` after copying; `Debug` prints `[REDACTED]` (test `credentials_debug_is_redacted` in [credentials.rs][credentials.rs]). |
| D | A COM or window callback fails | COM init and uninit are paired by a guard (`ComGuard` in [volume.rs][volume.rs]); the device callback checks OS strings for null ([devicewatch.rs][devicewatch.rs]). |
| E | Windows APIs used to gain rights | No elevation, per-user install, registry writes under `HKCU` only (R10). |

What remains: this code is checked by review only; there is no Miri or sanitizer run for the MSVC
target. Open items from this review are tracked privately.

#### C. Soulseek plugin

| | Threat | How it is countered (evidence) |
|---|---|---|
| S | A fake slskd binary | Pinned version and SHA-256 before unpacking; a mismatch is deleted (R5). |
| T | An archive entry or a peer file name writes outside its folder | Two-pass unpack with path confinement and symlink refusal (R5); peer names are cleaned (`..` dropped, absolute prefixes removed, illegal characters replaced, reserved names escaped, length capped; tests `rejects_traversal`, `strips_absolute_and_drive`, `strips_unc`, `escapes_reserved_names`, `scrubs_illegal_chars`, `caps_segment_length` in [sanitize.rs][sanitize.rs]); finding a finished download walks only the downloads folder, regular files only, depth ≤ 16 ([import.rs][import.rs]). slskd, not Lyra, writes the downloaded files. |
| R | — | slskd's console output is kept in `slskd.log` with the stored secrets and per-launch web credentials replaced by `[REDACTED]` (`pump` in [supervisor.rs][supervisor.rs]; secrets shorter than 4 characters are not replaced, [redact.rs][redact.rs]). |
| I | Credentials or shares exposed | R3, R4, R6; Soulseek activity is visible to peers (see [What you cannot expect](#what-you-cannot-expect)). |
| D | Peers flood search results | At most 2,000 files per update reach the UI (`EMIT_FILE_CAP`, tests `cap_groups_limits_files_and_reports_truncation`, `capped_prefix_is_stable_so_coalesce_is_sound` in [soulseek/models.rs][slsk-models]); a search is polled for at most 25 s (`SEARCH_POLL_BUDGET` in [pollers.rs][pollers.rs]). |
| E | Another program uses slskd to act as you | The API listens on `127.0.0.1` with authentication enabled, fresh per-launch web credentials, and a random key limited to `127.0.0.1/32` (R6). On Windows, `OsChild::spawn` creates the helper inside a private Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) and limits inherited handles via `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` to stdio only ([supervisor/windows.rs][supervisor-win]). |

What remains: slskd is a third-party program that Lyra runs unmodified and outside any sandbox, and
slskd's own code was not reviewed; the Soulseek protocol is unencrypted. Open items from this review
are tracked privately.

#### D. foobar2000 Beefweb connection (legacy backend)

| | Threat | How it is countered (evidence) |
|---|---|---|
| S | Another program answers on port 8880 | Lyra addresses its requests only to `localhost:8880`, and the HTTP permission lists only `localhost:8880` and `127.0.0.1:8880` ([default.json][default.json]); Lyra uses Beefweb without a login (see [What you cannot expect](#what-you-cannot-expect)). |
| T | Beefweb data injects markup | Text is rendered by React as text; artwork is shown in an SVG `<image>` element, which runs no script ([Turntable.tsx][Turntable.tsx]). |
| R | — | Not relevant. |
| I | Data leaves the computer | The HTTP permission lists only the two loopback origins above. |
| D | foobar2000 is missing or slow | The UI shows "Waiting for foobar2000" and retries ([FoobarBackend.ts][FoobarBackend.ts]). |
| E | Lyra starts a planted foobar2000 | Lyra starts foobar2000 only from the fixed path under `C:\Program Files`, only when the legacy backend is selected and foobar2000 is installed, and closes it at exit only if Lyra started it (`launch_if_legacy` in [foobar.rs][foobar.rs], `setup` in [lib.rs][app-lib.rs]). |

What remains: plain HTTP without a login on this computer. Open items from this review are tracked
privately.

#### E. Tauri commands, capabilities and the WebView

| | Threat | How it is countered (evidence) |
|---|---|---|
| S | A web page or remote content calls Lyra's commands | The WebView loads only the bundled UI (`frontendDist` in [tauri.conf.json][tauri.conf.json]); the capability applies to the `main` window and local content only (`"local": true` in [capabilities.json][capabilities.json]); `src/` loads no remote script. |
| T | Injected markup changes what the UI does | React escaping; no `dangerouslySetInnerHTML`, `innerHTML`, `eval` or `new Function` in `src/`; TypeScript `strict` ([tsconfig.json][tsconfig]); WebView CSP restricting scripts, fonts, styles, images, connections, base URI, objects, form actions and frame ancestors ([tauri.conf.json][tauri.conf.json], test `webview_policy_limits_scripts_and_connections` in [webview.rs][webview.rs]). `style-src-attr` allows `'unsafe-inline'`. |
| R | UI errors go unrecorded | `ui_log` writes UI errors to the log with size caps (test `long_event_and_detail_are_capped_short_ones_untouched` in [uilog.rs][uilog.rs]). |
| I | Secrets reach the UI | The password, per-launch web credentials and API key stay in Rust (R4). |
| D | Huge data sent to the UI | Soulseek result cap (area C); AutoEQ import capped at 64 KiB (`read_autoeq` in [eq.rs][eq.rs]); log line size caps. |
| E | Script in the UI gains OS access | No shell, file-system, opener or updater plugin ([src-tauri/Cargo.toml][tauri-cargo]); `dialog:allow-open` only (no `dialog:allow-save`), and HTTP permission for two loopback origins only ([default.json][default.json]); playlist import/export and AutoEQ import open native dialogs in Rust and validate file format and disk-path type ([file_dialog.rs][file-dialog]); commands run with your rights, never elevated. Lyra's own commands have no per-command permission list. |

What remains: `style-src-attr` permits `'unsafe-inline'`; `dialog:allow-open` remains for opening audio files/folders and legacy foobar2000 playlists; for some decisions the command layer relies on the UI being Lyra's own bundled code (complete mediation is only partly applied). Open items from this review are tracked privately.

#### F. Release workflow and supply chain

| | Threat | How it is countered (evidence) |
|---|---|---|
| S | A fake installer | Official installers are on GitHub Releases with the SHA-256 in the notes and, from version 1.1.9 on, a keyless Sigstore build-provenance attestation plus a downloadable `.sigstore.json` bundle verified by `gh attestation verify` ([release.yml][release.yml], [release-notes.sh][release-notes.sh]). The installer is not Windows Authenticode code-signed. |
| T | A tampered dependency or action | `npm ci` from `package-lock.json` (integrity hashes); every `cargo` step uses `--locked`; every action in [release.yml][release.yml] and [audit.yml][audit.yml] is pinned to a full commit SHA. Weekly `cargo audit` and `npm audit --omit=dev` run in [audit.yml][audit.yml]; monthly grouped Dependabot PRs are configured in [dependabot.yml][dependabot.yml]. |
| R | Unclear which code a release came from | The release job tags the exact commit (`--target "$GITHUB_SHA"`), attests the installer with Sigstore build provenance, and adds generated notes of merged pull requests and the CHANGELOG section ([release.yml][release.yml], [release-notes.sh][release-notes.sh]). |
| I | CI secrets leak | No repository secrets; only the built-in token, in the release job (plus short-lived OIDC token for Sigstore signing); `persist-credentials: false`. |
| D | — | Not a user-facing threat. |
| E | Pull-request code gets write access | Default `contents: read`; `contents: write`, `id-token: write` and `attestations: write` only in the release job, which runs for pushes to `main` only; no `pull_request_target` trigger. |

What remains: no Windows Authenticode code signing (SmartScreen can still warn); the weekly audit does not block releases; cross-machine reproducible builds are not yet verified; a stolen maintainer account or token could publish a harmful release. Open items from this review are tracked privately.

### Trust boundaries

A trust boundary is where data or execution changes trust level.

| # | Boundary | What crosses it | Where it is enforced |
|---|---|---|---|
| 1 | File on disk → Lyra's parsers | Audio, tag, cue and playlist bytes | Safe Rust with `#![forbid(unsafe_code)]` in seven parser/engine crates and `#![deny(unsafe_code)]` in `lyra-library`; errors instead of panics ([util.rs][dsd-util], [flac_sanitize.rs][flac_sanitize.rs]); quality-scan validation and panic catch ([lyra-analysis lib.rs][analysis-lib]); local-entry checks for playlists and cue sheets ([entry_path.rs][entry_path.rs]); robustness tests (R9) |
| 2 | UI (WebView) → Rust commands | Command calls with JSON arguments | Tauri capability for the `main` window and local content ([default.json][default.json], [capabilities.json][capabilities.json]); WebView CSP ([tauri.conf.json][tauri.conf.json]); native dialogs in Rust for AutoEQ and playlist import/export ([file_dialog.rs][file-dialog]); typed arguments decoded by serde; checks inside each command ([Input validation](#input-validation)) |
| 3 | Outside text → screen | Tag text, peer names, Beefweb data, artwork | React text rendering; artwork as a `data:` URL (`artwork_read` in [library.rs][library.rs], `album_cover` in [albums.rs][albums.rs]) or a `blob:` URL ([FoobarBackend.ts][FoobarBackend.ts]), shown in an SVG `<image>` ([Turntable.tsx][Turntable.tsx]) |
| 4 | Internet → slskd program that Lyra runs | The slskd zip | Pinned SHA-256, all-or-nothing unpack ([install.rs][install.rs]) |
| 5 | Lyra ↔ slskd process | Local HTTP; secrets; child lifetime | Loopback bind, API key, fresh per-launch web credentials, no redirects, secrets in environment variables only, private Windows Job Object ([config.rs][slsk-config], [supervisor.rs][supervisor.rs], [supervisor/windows.rs][supervisor-win], [lifecycle.rs][slsk-lifecycle], [client.rs][client.rs]) |
| 6 | Soulseek peers → slskd → Lyra | Search results, file names, downloaded files | Typed JSON ([soulseek/models.rs][slsk-models]); name cleaning ([sanitize.rs][sanitize.rs]); confined lookup ([import.rs][import.rs]); downloaded audio then crosses boundary 1 |
| 7 | Lyra and slskd → Soulseek network | Your searches, shares, downloads | Off by default, no shares by default (R3); you pick shared folders yourself ([SlskSettings.tsx][SlskSettings.tsx]) |
| 8 | UI → Beefweb on this computer | Plain HTTP | HTTP permission limited to two loopback origins ([default.json][default.json]) |
| 9 | Other launch of Lyra → running Lyra | "Open with" and second-instance arguments | Single-instance plugin ([lib.rs][app-lib.rs]); arguments that start with `/` or `-` are dropped and paths must exist (`files_from` in [foobar.rs][foobar.rs]) |
| 10 | Lyra → your audio files (write) | ReplayGain tags | Only after the "Write tags to files…" confirmation (R1) |
| 11 | Lyra → Windows APIs | COM, Win32, Credential Manager calls | `unsafe` code in the known files ([Known weak spots](#known-weak-spots)) |
| 12 | Repository → CI → GitHub Release | Code, dependencies, actions, token, attestation | [release.yml][release.yml] (R11, R12), [audit.yml][audit.yml], [dependabot.yml][dependabot.yml] |

### Secure design principles

Lyra applies the eight principles of [Saltzer and Schroeder][saltzer] as follows.

| Principle | How Lyra applies it | Evidence | Degree |
|---|---|---|---|
| Economy of mechanism | One process; only three Tauri plugins (HTTP, dialog, single instance); small own readers for DSD instead of a general media framework; with DSP off, the worker only pads samples. | [src-tauri/Cargo.toml][tauri-cargo]; [dsf.rs][dsf.rs]; `pad_frames` in [worker.rs][worker.rs] | Applied |
| Fail-safe defaults | Soulseek off and no shares by default; DSD as PCM by default; DoP only after a passed test; audio files never written by default; a bad slskd download is deleted and a bad archive refused as a whole; an unreadable `settings.json` is never overwritten; shared mode is never called bit-perfect. | R1, R3, R5, R7, R8; test `startup_distinguishes_missing_corrupt_and_explicit_scratch_settings` ([settings.rs][settings.rs]) | Applied |
| Complete mediation | Tauri checks plugin and core calls against the capability and lets only the bundled page call commands; serde checks every argument's type; some commands check ranges. The Rust side does not re-check every decision the UI makes. | [default.json][default.json]; [Input validation](#input-validation) | Partly applied |
| Open design | The full source is public under the MIT license; protection rests on keys (the API key, your password), not on a hidden design; the slskd hash is in the code. | [LICENSE][license]; [install.rs][install.rs] | Applied |
| Separation of privilege | Writing tags needs stored, measured ReplayGain values for the file and your confirmation; publishing a release needs the test-and-build job to pass, and only a separate job may write. Most other actions need one condition. | `replaygain_write_tags` in [replaygain.rs][app-rg]; [release.yml][release.yml] | Partly applied |
| Least privilege | Per-user install, no admin; `HKCU` only; capability allowlist (window control, `dialog:allow-open` only, HTTP to two loopback origins); WebView CSP; CI token read-only except in the release job; slskd API key limited to `127.0.0.1/32` and stdio-only handle inheritance on Windows. All of Lyra's own commands are open to its own UI. | R6, R10, R12; [default.json][default.json]; [tauri.conf.json][tauri.conf.json]; [supervisor/windows.rs][supervisor-win] | Partly applied |
| Least common mechanism | slskd runs as a separate process and is not linked into Lyra; each store has its own SQLite file; scan threads open their own database connection; the real-time output thread shares only a lock-free ring and atomic counters. | [ARCHITECTURE.md][arch] (Storage, Threads); [supervisor.rs][supervisor.rs] | Applied |
| Psychological acceptability | The bit-perfect badge shows when Lyra processes sound; Test DoP is a guided step; the write-tags dialog names the files; release notes explain the SmartScreen prompt and give the `Get-FileHash` command; you pick shared folders in a folder picker. | R7, R8; [release-notes.sh][release-notes.sh]; [SlskSettings.tsx][SlskSettings.tsx] | Applied |

### Common weaknesses and how they are countered

One row per entry of the [CWE Top 25 (2024)][cwe2024]. "Partly countered" means a mitigation exists and
open items remain; those are tracked privately.

| Rank | CWE | Applies? | How it is countered | Evidence |
|---|---|---|---|---|
| 1 | CWE-79 Cross-site scripting | Yes: tag text, peer names and Beefweb data are shown in the WebView | Countered with caveats: React renders them as text; no raw-HTML APIs in `src/`; artwork only in an SVG `<image>`; WebView CSP blocks remote scripts (`script-src 'self'`), while `style-src-attr` allows `'unsafe-inline'` | [Turntable.tsx][Turntable.tsx]; [tauri.conf.json][tauri.conf.json]; [webview.rs][webview.rs] |
| 2 | CWE-787 Out-of-bounds write | Yes: parsers and Windows API code | Countered in Lyra's safe Rust by bounds checks; `#![forbid(unsafe_code)]` in seven parser/engine crates and `#![deny(unsafe_code)]` in `lyra-library`; `unsafe` limited to known files; third-party crates, including the bundled SQLite C code, not audited | [Hardening](#hardening); [Known weak spots](#known-weak-spots) |
| 3 | CWE-89 SQL injection | Yes: SQLite stores | Countered: fixed SQL statements with bound parameters (`params![]`); no SQL is built from strings | [playlists.rs][playlists.rs]; [cache.rs][cache.rs] |
| 4 | CWE-352 Cross-site request forgery | No | Not applicable: Lyra's own code runs no web server and uses no cookies; its commands are reachable only from its own page | [capabilities.json][capabilities.json] |
| 5 | CWE-22 Path traversal | Yes | Partly countered: where Lyra builds a path from data it does not control, it confines it (slskd archive entries, Soulseek peer names, finished-download lookup, album cover cache); native playlists and cue sheets accept only local fixed/removable drives and reject UNC/device/reserved names and streams (without resolving symlinks/junctions); AutoEQ and playlist import/export open native dialogs in Rust | [install.rs][install.rs]; [sanitize.rs][sanitize.rs]; [import.rs][import.rs]; [entry_path.rs][entry_path.rs]; [file_dialog.rs][file-dialog]; `album_cover` in [albums.rs][albums.rs] |
| 6 | CWE-125 Out-of-bounds read | Yes | Countered as CWE-787 | as rank 2 |
| 7 | CWE-78 OS command injection | Yes: Lyra starts slskd, foobar2000, `reg`, `tasklist`, `explorer` | Countered: no shell anywhere; on Windows, slskd uses `CreateProcessW` with explicit argument quoting (rejecting `"` and doubling trailing backslashes in [supervisor/windows.rs][supervisor-win]); foobar2000 (fixed path), `reg` and `tasklist` use argument lists; `explorer` uses `raw_arg` with double quotes stripped for `/select,"..."` (`open_in_file_manager` in [soulseek/mod.rs][slsk-mod]) | [supervisor/windows.rs][supervisor-win]; [foobar.rs][foobar.rs]; [soulseek/mod.rs][slsk-mod] |
| 8 | CWE-416 Use after free | Yes: Windows API code | Countered by Rust ownership in safe code; OS-allocated memory is copied, then freed once (`CredFree`) | [credentials.rs][credentials.rs] |
| 9 | CWE-862 Missing authorization | Yes: commands from the UI | Partly countered: only the app's own page can call commands; Lyra's own commands have no per-command permission list | [capabilities.json][capabilities.json]; `generate_handler!` in [lib.rs][app-lib.rs] |
| 10 | CWE-434 Unrestricted upload | No | Not applicable: no upload endpoint; files downloaded from Soulseek are treated as untrusted input (boundary 1) | — |
| 11 | CWE-94 Code injection | Yes: the WebView | Countered by design and CSP: no `eval` or `new Function`; the UI loads only bundled code; WebView CSP sets `script-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, `frame-ancestors 'none'`; Rust loads no plugins or scripts (`lyra-plugin` is an unlinked placeholder) | [tauri.conf.json][tauri.conf.json]; [webview.rs][webview.rs]; [ARCHITECTURE.md][arch] |
| 12 | CWE-20 Improper input validation | Yes | Partly countered | [Input validation](#input-validation) |
| 13 | CWE-77 Command injection | Yes | Countered for shells (none is used); how a started program reads its own arguments is outside Lyra's control | [supervisor.rs][supervisor.rs]; [foobar.rs][foobar.rs] |
| 14 | CWE-287 Improper authentication | Only for local services: Lyra has no user login | Partly countered: slskd's API needs the API key; Lyra uses Beefweb without a login | [config.rs][slsk-config]; [client.rs][client.rs] |
| 15 | CWE-269 Improper privilege management | Yes | Countered: per-user install, no admin, `HKCU` only; CI write permission only in the release job | R10, R12 |
| 16 | CWE-502 Deserialization of untrusted data | Yes: settings, slskd and Beefweb JSON | Countered: JSON into typed structs only (serde), no polymorphic types; an unreadable settings file falls back to defaults and is not overwritten; `serde_json` advisories fixed in 1.1.6 | test `startup_distinguishes_missing_corrupt_and_explicit_scratch_settings` ([settings.rs][settings.rs]); [CHANGELOG.md][changelog] 1.1.6 |
| 17 | CWE-200 Exposure of sensitive information | Yes | Partly countered: secrets kept out of Lyra's settings, config file, log lines and the UI (R4); no telemetry (R2); logs contain file paths; Soulseek activity is visible to peers | [redact.rs][redact.rs] test `redacts_key_and_password`; [APPLOG.md][applog] |
| 18 | CWE-863 Incorrect authorization | Yes | Partly countered: the engine uses DoP only from the saved per-device result (`dsd_flags`) and drops it on fallback; the ReplayGain cap sits in `lyra-core`; other decisions rely on the UI | [settings.rs][settings.rs]; [lyra-core replaygain.rs][core-rg] |
| 19 | CWE-918 Server-side request forgery | Partly: Lyra makes outbound requests, but runs no server | Partly countered: the slskd download URL is a constant; the slskd client uses a fixed loopback origin and no redirects; the UI's HTTP permission lists only two loopback origins | [install.rs][install.rs]; [client.rs][client.rs]; [default.json][default.json] |
| 20 | CWE-119 Memory buffer bounds | Yes | Countered as CWE-787 | as rank 2 |
| 21 | CWE-476 NULL pointer dereference | Yes: Windows API code | Partly countered: safe Rust has no null references; callbacks check OS pointers for null; the `unsafe` code is reviewed by hand | [devicewatch.rs][devicewatch.rs]; [window_aspect.rs][window_aspect.rs] |
| 22 | CWE-798 Hard-coded credentials | Yes | Countered in Lyra's own code: no credential is in the source; the slskd API key is generated per install from OS randomness; slskd web username/password/JWT key are generated fresh on each launch; your password lives in Credential Manager | `generate_api_key` in [config.rs][slsk-config]; `build_spec` in [supervisor.rs][supervisor.rs]; [credentials.rs][credentials.rs] |
| 23 | CWE-190 Integer overflow | Yes | Partly countered: the DSD readers use checked size math (tests `dff_prop_size_overflow_errors`, `dsf_sample_count_near_u64_max_does_not_panic`); release builds have no overflow checks | [lyra-dsd robustness.rs][dsd-robust]; [Cargo.toml][root-cargo] |
| 24 | CWE-400 Uncontrolled resource consumption | Yes | Partly countered: Soulseek result cap and search time limit; AutoEQ import capped at 64 KiB; log line size caps; decoding runs off the real-time thread | [soulseek/models.rs][slsk-models]; [eq.rs][eq.rs]; [uilog.rs][uilog.rs] |
| 25 | CWE-306 Missing authentication for critical function | Yes: local services | Partly countered: slskd's API listens on `127.0.0.1` and needs the API key; Lyra uses Beefweb without authentication | R6; [What you cannot expect](#what-you-cannot-expect) |

Other weaknesses checked:

| CWE | How it is countered | Evidence |
|---|---|---|
| CWE-494 Download without integrity check | slskd: countered (pinned SHA-256 before unpacking). Lyra's installer: SHA-256 plus, from 1.1.9 on, a keyless Sigstore build-provenance attestation and `.sigstore.json` bundle; not Windows Authenticode code-signed. | R5, R11; [release.yml][release.yml]; [release-notes.sh][release-notes.sh] |
| CWE-409 Archive bomb | Only the hash-pinned slskd archive is ever unpacked. | `ensure_slskd_reporting` in [install.rs][install.rs] |
| CWE-829 Untrusted functionality | Actions pinned by SHA; slskd runs in its own process, unmodified. | [release.yml][release.yml]; [audit.yml][audit.yml]; [supervisor.rs][supervisor.rs] |
| CWE-1395 Vulnerable dependencies | Lockfiles; `cargo audit` run by hand on 2026-12-20 (fixes in 1.1.6); weekly `cargo audit` + `npm audit --omit=dev` workflow ([audit.yml][audit.yml]) and monthly grouped Dependabot PRs ([dependabot.yml][dependabot.yml]). | [CHANGELOG.md][changelog]; [FIX-LOG.md][fixlog]; [audit.yml][audit.yml]; [dependabot.yml][dependabot.yml] |
| CWE-532 Secrets in logs | slskd output filtered; queue commands log counts, not paths; "never log secrets" rule. | [redact.rs][redact.rs]; test `queue_commands_log_only_their_length` ([engine/mod.rs][engine-mod]); [APPLOG.md][applog] |
| CWE-312 / CWE-522 Credential storage | Windows Credential Manager, not files. | [credentials.rs][credentials.rs] |
| CWE-319 Cleartext transmission | Soulseek peer traffic is unencrypted (protocol); slskd and Beefweb are reached over plain HTTP on this computer only. | R2, R6 |

### Input validation

Checks against an allowlist (type, range, pattern or a known set) that exist today:

- **slskd archive:** exact SHA-256 match; every entry name must be a safe relative name
  (`enclosed_name()`) and the joined path must stay in the target folder (`is_within`); symbolic links
  are refused; all entries are checked before anything is written ([install.rs][install.rs] and its tests, R5).
- **Soulseek peer file names:** `sanitize_segment` and `sanitize_relative_path` keep only clean
  segments: no `.` or `..`, no illegal or control characters, reserved device names escaped, at most
  200 characters per segment and 32 segments ([sanitize.rs][sanitize.rs] tests).
- **Soulseek user names in API paths:** every byte outside `A-Z a-z 0-9 - _ . ~` is percent-encoded
  (`encode`, test `encodes_special_chars` in [client.rs][client.rs]).
- **Finished downloads:** looked up only under the downloads folder, regular files only, depth ≤ 16
  (tests `finds_by_name_and_size`, `prefers_exact_size_match` in [import.rs][import.rs]).
- **Numeric clamps:** ReplayGain boost ≤ +12 dB after the preamp (`lyra_core::MAX_BOOST_DB`,
  [lyra-core replaygain.rs][core-rg]); loop counts 1–99 in the engine ([control.rs][control.rs]) and the
  store (test `item_loops_persist_and_follow_reorder_and_remove` in [playlists.rs][playlists.rs]); invalid
  reorder indices ignored (test `reorder_order_preserves_loops_and_ignores_invalid_indices`); device
  volume 0–1 ([volume.rs][volume.rs]); Test DoP restore level 0–1 with a non-empty device id
  ([dop_restore.rs][dop_restore.rs]); window aspect ratio finite and 0.4–3.0
  ([window_aspect.rs][window_aspect.rs]); crossfeed values clamped (test `custom_uses_fields_and_clamps`,
  [crossfeed.rs][core-crossfeed]); `ui_log` event name ≤ 100 characters and detail capped ([uilog.rs][uilog.rs]).
- **DSD headers:** DSF format version, format id, bits per sample and sample rate must have known
  values, the channel count and block size must not be zero, and the sample count must fit the data;
  DFF chunk sizes are checked with overflow-safe math; compressed DST is refused ([dsf.rs][dsf.rs],
  [dff.rs][dff.rs], [lyra-dsd robustness.rs][dsd-robust]).
- **FLAC metadata repair:** a metadata block is kept only if it fits in the file, STREAMINFO must be
  34 bytes, and other blocks are dropped ([flac_sanitize.rs][flac_sanitize.rs]).
- **SQL:** fixed statements with bound parameters only ([playlists.rs][playlists.rs], [cache.rs][cache.rs]).
- **Native playlist, cue sheet and dialog inputs:** native dialogs for AutoEQ and playlist import/export run in Rust, accept only disk files (`FilePath::Path`), and check extensions (`.txt` for AutoEQ; `.m3u`/`.m3u8` for playlists) ([file_dialog.rs][file-dialog], test `selection_matches_the_dialog_format`); AutoEQ text must be valid UTF-8 and ≤ 64 KiB (`read_autoeq`, test `autoeq_import_checks_text_format_and_size` in [eq.rs][eq.rs]). Native playlists, cue sheets and `expand_paths` accept only local fixed/removable drives via `EntryPaths` / `is_local_entry` ([entry_path.rs][entry_path.rs]): empty/control names, alternate-data-stream colons, UNC/device/rooted-without-drive paths, Windows reserved device names and mapped network drives (`DRIVE_REMOTE`) are rejected/skipped. Native paths are checked lexically with `std::path::absolute` and are **not** resolved through symlinks, junctions or reparse points.
- **Quality scans:** sample rates outside 8–768 kHz are rejected; `open_for_analysis` rejects non-finite floating-point samples (`NaN`, `±inf`) before integer conversion; zero-frame reads and incomplete exact-length streams (`wav`, `flac`, `alac`) fail without being cached; per-track panics are caught so library scans continue ([lyra-analysis lib.rs][analysis-lib], [lyra-decode lib.rs][decode-lib], tests in [lyra-analysis cache.rs][analysis-cache]).
- **Typed command arguments and allowlists:** every command takes typed arguments that serde decodes before the
  command runs (numbers, strings, structs; ports as `u16`); playlist ids must parse as integers
  (`parse_id` in [library.rs][library.rs]); album cover ids must exist in the album index
  (`album_cover` in [albums.rs][albums.rs]).
- **Soulseek folder and path checks:** `soulseek_enable` requires every share folder to be an existing
  absolute local directory without `..` or quotes, and any explicit downloads folder to be an absolute
  local path that is not an existing file (`soulseek/path_rules.rs` reusing [entry_path.rs][entry_path.rs]);
  `soulseek_open_folder` opens only the Soulseek downloads folder, files inside it (component-wise check,
  no `..`, no prefix-sibling matching), or files Lyra lists from a local drive; `soulseek_download`
  rejects blank usernames.
- **Settings, engine, DSP and legacy controls:** `settings_set` and `engine_start` accept only known
  values for backend, output mode, DSD mode, skin/colourway/meter and per-device DSD delivery fields;
  `eq_set`, `crossfeed_set` and `replaygain_set` check mode/preset/filter-kind allowlists and require
  finite (and where needed positive) numeric parameters; `endpoint_volume_set` rejects non-finite levels;
  `replaygain_write_tags` requires local paths and normalizes separators, `..` segments and verbatim
  prefixes before enforcing the read-only corpus guard; `replaygain_scan`, `replaygain_resolve`,
  `quality_analyze_track`, `quality_scan_library` and `albums_build` apply `is_local_entry`;
  `fb_add` drops blank, flag-prefixed (`/`, `-`) or control-character entries; `fb_command` allows only
  `"Save playlist..."` and `"Preferences"`.
- **Settings file:** typed JSON; an unreadable file falls back to defaults and is never overwritten
  ([settings.rs][settings.rs]).
- **"Open with" arguments:** arguments that start with `/` or `-` are dropped, and each path must exist
  (`files_from` in [foobar.rs][foobar.rs]).

Not yet allowlist-validated: some values are checked only for their type and shape (a Rust type, valid
JSON, valid UTF-8) and not yet against a list or range of allowed values. These open items are tracked
privately.

### Hardening

In place:

- **Memory-safe languages:** Rust for the app and engine, TypeScript with `strict` for the UI
  ([tsconfig.json][tsconfig]).
- **`#![forbid(unsafe_code)]`** in `lyra-analysis`, `lyra-core`, `lyra-crossfeed`, `lyra-decode`,
  `lyra-dsd`, `lyra-engine` and `lyra-eq` (each crate's `src/lib.rs`, for example
  [lyra-decode](../crates/lyra-decode/src/lib.rs)); `lyra-library` uses `#![deny(unsafe_code)]`
  ([lyra-library](../crates/lyra-library/src/lib.rs)) with a single `#[allow(unsafe_code)]` call to
  `GetDriveTypeW` in [entry_path.rs][entry_path.rs].
- **WebView Content Security Policy:** explicit CSP in [tauri.conf.json][tauri.conf.json] (tested by
  `webview_policy_limits_scripts_and_connections` in [webview.rs][webview.rs]), with
  `style-src-attr 'unsafe-inline'` retained for React inline styles.
- **CI gates and release provenance:** `cargo clippy --workspace --locked -- -D warnings` before the tests; `--locked` on every
  `cargo` step; `npm ci`; every action in [release.yml][release.yml] and [audit.yml][audit.yml] pinned to a full commit SHA; `persist-credentials: false`;
  `permissions: contents: read` by default; keyless Sigstore build-provenance attestation plus `.sigstore.json` bundle in the release job from 1.1.9 on; repeatable-build flags (`/Brepro`, `SetDateSave off`, Cargo path remap; see [2026-12-20 repeatable build][repro]).
- **slskd child:** secrets and fresh per-launch web credentials passed as environment variables, never as arguments or in the config file;
  no console window; private Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) and stdio-only handle inheritance; the REST client never follows redirects ([supervisor.rs][supervisor.rs], [supervisor/windows.rs][supervisor-win], [client.rs][client.rs]).
- **Atomic settings writes:** temp file, flush, rename (`write_atomic` in [settings.rs][settings.rs]).
- The Tauri capability allowlist ([default.json][default.json]) limits what the UI can reach. The OpenSSF
  criterion does not count least privilege as hardening; it is listed under
  [Secure design principles](#secure-design-principles).

Gaps:

- `style-src-attr` allows `'unsafe-inline'` in the WebView CSP ([tauri.conf.json][tauri.conf.json]).
- Release builds do not enable integer overflow checks (Rust default; [Cargo.toml][root-cargo]).
- The installer is not Windows Authenticode code-signed (Sigstore attestation only).
- Fuzzing is not routine: the fuzzer ([lyra-fuzz][lyra-fuzz]) is run by hand and is not part of CI.
- No extra compiler or linker hardening flags are set in the repo (aside from `/Brepro` for reproducibility); the Rust and MSVC defaults apply (not checked in this review).

### Known weak spots

**1. Unsigned Windows installer (no Authenticode).**
*Why it matters:* Windows SmartScreen warns because Windows does not check Sigstore attestations, and users who do not run `gh attestation verify` cannot verify the publisher from Windows Explorer.
*Current mitigation:* installers are built by CI only after the checks pass (R11); from version 1.1.9 on, each release installer has a keyless Sigstore build-provenance attestation and a downloadable `.sigstore.json` bundle; the release notes give the hash, the `Get-FileHash` command and the `gh attestation verify` command ([release-notes.sh][release-notes.sh]); Lyra has no auto-updater ([src-tauri/Cargo.toml][tauri-cargo]), so a bad release is not pushed to installed copies.
*What remains:* Windows Authenticode code signing is not done, and cross-machine reproducible builds are not yet verified.

**2. Legacy Soulseek protocol.**
*Why it matters:* the protocol is unencrypted; peers and the network operator can see your IP address,
searches, downloads and shares, and downloaded files come from strangers.
*Current mitigation:* the plugin is off by default and shares nothing until you pick folders (R3); slskd
is pinned and hash-checked (R5) and runs as a separate process with a loopback-only API and a random
key (R6); peer file names are cleaned; downloaded audio is handled as untrusted input (weak spot 4).
*What remains:* Lyra cannot add encryption to the protocol; slskd's own code was not reviewed; open
items from this review are tracked privately.

**3. `unsafe` Windows API code.**
*Why it matters:* a mistake in `unsafe` code can corrupt memory, which Rust otherwise prevents.
*Where it is:* in the app, [lib.rs][app-lib.rs] (WebView2 crash recovery), [volume.rs][volume.rs]
(device volume), [devicewatch.rs][devicewatch.rs] (device notifications),
[window_aspect.rs][window_aspect.rs] (window aspect lock), [foobar.rs][foobar.rs] (finding and hiding
foobar2000's windows), [mmcss.rs][mmcss.rs] and [diag.rs][diag.rs] (thread priority and timing
diagnostics in `lyra-output`), [credentials.rs][credentials.rs] (Credential Manager),
[supervisor/windows.rs][supervisor-win] (private Job Object and `CreateProcessW` for slskd), and one
`GetDriveTypeW` call in [entry_path.rs][entry_path.rs] (`lyra-library`). The QA tool
[mute.rs][mute.rs] (not shipped in the app) also has some. Libraries add their own: `wasapi`, `windows`,
`webview2-com`, and the bundled SQLite C code.
*Current mitigation:* the code is small and mostly takes constants or Rust-owned buffers; values from
the UI are checked first; most blocks carry a `// SAFETY:` comment; clippy runs in CI.
*What remains:* checked by review only; no Miri or sanitizer run; open items from this review are
tracked privately.

**4. Parsers of untrusted audio files.**
*Why it matters:* files can come from anywhere, including Soulseek peers, and they are parsed in the
Lyra process with no sandbox.
*Current mitigation:* Rust with no `unsafe` in the parser crates; error handling and robustness tests
(R9); one fuzzing run of seven parsers with 0 crashes and 0 hangs ([2026-12-13 long tests][longtests]);
decoding runs off the real-time thread.
*What remains:* `symphonia` and `lofty` were not audited; fuzzing is not routine and does not cover
every parser; open items from this review are tracked privately.

### What was checked, how, and what remains

**How.** On 2026-12-20 a static, AI-assisted code review covered the six entry points above. It read
the code and configuration and, for each area, listed entry points, trust boundaries,
input checks, dangerous operations, existing mitigations with their tests, and a CWE mapping. Each
possible finding was then checked again against the code, with an attempt to prove it wrong. There was
no dynamic testing, no penetration test and no third-party audit. Tests were read, not run, during the
review; they run in CI for every pull request that changes the app and every push to `main`
([release.yml][release.yml]).

**Other evidence used.** A `cargo audit` run by hand on 2026-12-20, with the fixes released in 1.1.6
([CHANGELOG.md][changelog], [FIX-LOG.md][fixlog]); one fuzzing run by hand on 2026-12-13
([2026-12-13 long tests][longtests]); same-toolchain repeatable build checks on 2026-12-20
([2026-12-20 repeatable build][repro]); and the 1.1.8 fixes and tests on this branch (WebView CSP,
native file dialogs, local-only playlist/cue entries, Soulseek per-launch web credentials and Job
Object lifetime, quality-scan input checks, Sigstore attestation, weekly audit and Dependabot).

**Not checked.** The internals of third-party code (`symphonia`, `lofty`, SQLite, Tauri beyond its
configuration, WebView2, slskd, foobar2000 and Beefweb); behaviour at run time; the Microsoft Store
build (not built or inspected); the installer template that Tauri generates; how the maintainers'
GitHub accounts are secured.

**What remains.** Open items from this review are tracked privately. Fixed vulnerabilities are listed in
the release notes as [SECURITY.md][security] describes. Not done yet: Windows Authenticode code signing;
resolving symlinks/junctions on native playlist paths; tightening `style-src-attr 'unsafe-inline'` in
the CSP; routine fuzzing that covers more parsers; cross-machine reproducible build verification; dynamic
testing or an external review. This list states gaps, not promises.

[arch]: ARCHITECTURE.md
[security]: ../SECURITY.md
[privacy]: ../PRIVACY.md
[governance]: ../GOVERNANCE.md
[applog]: APPLOG.md
[fixlog]: FIX-LOG.md
[changelog]: ../CHANGELOG.md
[license]: ../LICENSE
[longtests]: benchmarks/2026-12-13-long-tests.md
[repro]: benchmarks/2026-12-20-repeatable-build.md
[install.rs]: ../crates/lyra-soulseek/src/install.rs
[sanitize.rs]: ../crates/lyra-soulseek/src/sanitize.rs
[import.rs]: ../crates/lyra-soulseek/src/import.rs
[credentials.rs]: ../crates/lyra-soulseek/src/credentials.rs
[redact.rs]: ../crates/lyra-soulseek/src/redact.rs
[slsk-config]: ../crates/lyra-soulseek/src/config.rs
[supervisor.rs]: ../crates/lyra-soulseek/src/supervisor.rs
[supervisor-win]: ../crates/lyra-soulseek/src/supervisor/windows.rs
[slsk-lifetime]: ../crates/lyra-soulseek/tests/lifetime.rs
[client.rs]: ../crates/lyra-soulseek/src/client.rs
[core-rg]: ../crates/lyra-core/src/replaygain.rs
[core-crossfeed]: ../crates/lyra-core/src/crossfeed.rs
[lib-rg]: ../crates/lyra-library/src/replaygain.rs
[entry_path.rs]: ../crates/lyra-library/src/entry_path.rs
[playlists.rs]: ../crates/lyra-library/src/playlists.rs
[cache.rs]: ../crates/lyra-library/src/cache.rs
[analysis-lib]: ../crates/lyra-analysis/src/lib.rs
[analysis-cache]: ../crates/lyra-analysis/src/cache.rs
[read_only.rs]: ../crates/lyra-analysis/tests/read_only.rs
[decode-lib]: ../crates/lyra-decode/src/lib.rs
[decode-robust]: ../crates/lyra-decode/tests/robustness.rs
[dsd-robust]: ../crates/lyra-dsd/tests/robustness.rs
[flac_sanitize.rs]: ../crates/lyra-decode/src/flac_sanitize.rs
[dsd-util]: ../crates/lyra-dsd/src/util.rs
[dsf.rs]: ../crates/lyra-dsd/src/dsf.rs
[dff.rs]: ../crates/lyra-dsd/src/dff.rs
[control.rs]: ../crates/lyra-engine/src/control.rs
[worker.rs]: ../crates/lyra-engine/src/worker.rs
[mmcss.rs]: ../crates/lyra-output/src/mmcss.rs
[diag.rs]: ../crates/lyra-output/src/diag.rs
[tauri.conf.json]: ../src-tauri/tauri.conf.json
[default.json]: ../src-tauri/capabilities/default.json
[capabilities.json]: ../src-tauri/gen/schemas/capabilities.json
[webview.rs]: ../src-tauri/tests/webview.rs
[tauri-cargo]: ../src-tauri/Cargo.toml
[build.rs]: ../src-tauri/build.rs
[settings.rs]: ../src-tauri/src/settings.rs
[dop_restore.rs]: ../src-tauri/src/dop_restore.rs
[dsd_test.rs]: ../src-tauri/src/dsd_test.rs
[eq.rs]: ../src-tauri/src/eq.rs
[file-dialog]: ../src-tauri/src/file_dialog.rs
[engine-mod]: ../src-tauri/src/engine/mod.rs
[events.rs]: ../src-tauri/src/engine/events.rs
[signalpath.rs]: ../src-tauri/src/signalpath.rs
[volume.rs]: ../src-tauri/src/volume.rs
[window_aspect.rs]: ../src-tauri/src/window_aspect.rs
[uilog.rs]: ../src-tauri/src/uilog.rs
[foobar.rs]: ../src-tauri/src/foobar.rs
[devicewatch.rs]: ../src-tauri/src/devicewatch.rs
[app-lib.rs]: ../src-tauri/src/lib.rs
[app-rg]: ../src-tauri/src/replaygain.rs
[library.rs]: ../src-tauri/src/library.rs
[albums.rs]: ../src-tauri/src/albums.rs
[slsk-mod]: ../src-tauri/src/soulseek/mod.rs
[slsk-lifecycle]: ../src-tauri/src/soulseek/lifecycle.rs
[slsk-models]: ../src-tauri/src/soulseek/models.rs
[pollers.rs]: ../src-tauri/src/soulseek/pollers.rs
[ReplayGain.tsx]: ../src/features/dsp/ReplayGain.tsx
[useReplayGain.ts]: ../src/features/dsp/useReplayGain.ts
[SlskSettings.tsx]: ../src/features/soulseek/SlskSettings.tsx
[Turntable.tsx]: ../src/features/player-deck/Turntable.tsx
[FoobarBackend.ts]: ../src/entities/playback/FoobarBackend.ts
[types.ts]: ../src/entities/playback/types.ts
[release.yml]: ../.github/workflows/release.yml
[audit.yml]: ../.github/workflows/audit.yml
[dependabot.yml]: ../.github/dependabot.yml
[release-notes.sh]: ../.github/scripts/release-notes.sh
[root-cargo]: ../Cargo.toml
[tsconfig]: ../tsconfig.json
[lyra-fuzz]: ../tools/lyra-fuzz/src/main.rs
[mute.rs]: ../tools/lyra-probe/src/mute.rs
[cwe2024]: https://cwe.mitre.org/top25/archive/2024/2024_top25_list.html
[saltzer]: https://web.mit.edu/Saltzer/www/publications/protection/
