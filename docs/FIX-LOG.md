# Fix log

One entry per bug, failed test, tooling error or wrong assumption that was found and fixed.
Newest first. Purpose: Hoai can track what went wrong, how it was solved, and what to learn
from it (see CLAUDE.md, "Log every error").

## Template

```
## YYYY-MM-DD - <short title>
- **Symptom:** what the user / test saw.
- **Root cause:** the real reason, and how it was found (data, tool, reasoning).
- **Fix:** what was changed (files, commits).
- **Alternatives considered:** other options and why they were not chosen.
- **Strengths:** why this solution is good.
- **Weaknesses / trade-offs:** what it costs, what it does not cover, risks.
- **Lessons:** what to do differently next time.
- **Evidence:** commits, test runs, benchmark docs, logs.
```

---

## 2026-12-13 - Test DoP leaves the endpoint volume lowered if the app closes mid-test (found, NOT yet fixed)
- **Symptom:** after an interrupted in-app "Test DoP" run on the Walkman, `Speakers (Sony Audio)`
  was left quiet — endpoint volume at ~12–15 % when it had been 95 % before. Reopening the app did
  not fix it; the volume stayed low until set back by hand.
- **Root cause (how found):** `src/DsdDelivery.tsx` lowers the endpoint volume to `TEST_VOLUME`
  (0.12) in `startTest()` and only restores the saved `prevVolume` in `finish()` or the component
  unmount cleanup. Both paths are **in the webview**: if the app window is closed, crashes, or the
  WebView2 page is torn down while the test modal is open, neither runs, so the lowered volume is
  never restored. Proven in hw-002: `checks123-results.json` shows `endpointVolumeBeforeTest=0.95`,
  `endpointVolumeDuringTest=0.12`; the harness page then closed (transparent-WebView2 instability)
  before Yes/No was clicked, and the Sony endpoint was found stranded at a reduced level afterwards.
  The value lives only in a React `useRef`, so it is also lost across an app restart.
- **Fix:** **not applied here** (hw-002 is a test run; per the task UI code is reported, not changed).
  Proposed: persist the pre-test endpoint volume to disk (settings/cache) the moment the test lowers
  it, clear it on normal restore, and on next app start detect a stale "test in progress" marker and
  restore the saved volume; additionally restore in a Rust-side exit/panic guard (`dsd_test_stop` /
  a drop guard around the test engine) so a native-side teardown also restores it. Tracked as
  **UI-REGRESSIONS R20** and a BACKLOG item.
- **Alternatives considered:** (a) do not lower the endpoint volume at all and rely on the near-silent
  test signal + low hardware volume — weaker safety for a DAC that mis-decodes DoP as noise;
  (b) restore only on next start — simpler but leaves the user quiet until a restart. The persist +
  exit-guard combination covers both crash and restart.
- **Strengths:** survives crash, window-close and restart; keeps the ear-safe lowered volume during
  the test.
- **Weaknesses / trade-offs:** adds a disk write on the test path and a startup check; a hard power
  loss between lowering and persisting is still a (tiny) window.
- **Lessons:** any operation that changes a durable system/endpoint setting must have a crash-safe
  restore (persisted intent + exit guard), not a restore that only runs on the happy path. The
  hw-002 harness learned the same lesson: it now restores the endpoint volume via the external
  `endpoint_vol.ps1` tool in `finally`, because an in-page restore can't run once the page is gone.
- **Evidence:** `target/cc-runs/hw-002/checks123-results.json` (check1), endpoint left at 0.15 after
  the interrupted run; `docs/benchmarks/2026-12-13-hw-002.md`.

## 2026-12-13 - hw-002 harness slips: cargo-built app loads the dev URL; 10-min handshake raced the human; CDP page crash
- **Symptom:** (1) the app built with `cargo build --release -p turntable` opened a blank
  `chrome-error://` window — CDP found the page at `http://localhost:1420/` with no dev server
  running. (2) The real-app check script fell through to the "No" branch of Test DoP even though
  Hoai answered "yes". (3) `check2`/`check3` then failed with "Target page closed".
- **Root cause (how found):** (1) a plain `cargo build` of the `turntable` crate is a **dev** build
  that points the webview at `build.devUrl` (`:1420`); the production binary is `lyra.exe` built via
  `npx tauri build --no-bundle`, which embeds `frontendDist` and loads `http://tauri.localhost/`.
  CDP `/json/list` showing `:1420` was the giveaway. (2) the script's handshake timeout was 10 min;
  the controller relayed Hoai's answer at ~the 10-minute mark, so `askPoll` returned `null` seconds
  before `answer-2.txt` appeared, and `null` took the No path. (3) the script replayed the 6 s DoP
  test signal in a loop for the full 10 min (~120 engine restarts); the frameless transparent
  WebView2 page became unresponsive/closed — the known instability recorded in the `lyra-real-app-testing`
  memory, made worse by the hammering.
- **Fix:** build the real app with `npx tauri build --no-bundle` (→ `target/release/lyra.exe`);
  re-ran the checks with a hardened script (`checks_redo.mjs`): no long replay loop, short waits,
  `browser.close()` guarded by a `Promise.race` timeout, endpoint-volume restore via the external
  PowerShell tool in `finally`. All three checks then passed.
- **Alternatives considered:** serving the Vite dev frontend on `:1420` and keeping the cargo binary
  — rejected: the task wants the real release app, and the dev server is extra moving parts.
- **Strengths:** tests the true production binary; the hardened harness is crash-tolerant.
- **Weaknesses / trade-offs:** `tauri build` is slower than `cargo build`; the transparent-WebView2
  CDP path is still occasionally flaky and needs an interactive desktop.
- **Lessons:** for this app, "build the release app" means `tauri build` (produces `lyra.exe`), not
  `cargo build` (produces the dev-URL `turntable.exe`). Give human-in-the-loop handshakes generous
  timeouts and don't hammer the WebView2 in a tight loop. Restore endpoint state from outside the
  page. (Recorded in the `lyra-real-app-testing` memory.)
- **Evidence:** `target/cc-runs/hw-002/logs/checks123.log`, `checks-redo.log`, `checks-redo-results.json`.

## 2026-12-13 - Quality cutoff detection: global peak-relative threshold let transcodes read as "genuine"
- **Symptom:** the first cutoff/upsampling detector (quality-engine-001) scored only ~70 % on the
  validation set. High-bitrate MP3/AAC/Vorbis transcodes re-wrapped as FLAC read a cutoff of ~22 kHz
  (full-band) and were called "genuine"; some genuine tracks were called "lossy".
- **Root cause (how found):** dumping the HF average spectrum (`LYRA_DUMP=1` in the validate example)
  showed the lossy files *did* fall off (e.g. MP3-320 dropped from −76 dB at 19 kHz to −100 dB at
  21.5 kHz) but the detector didn't see it. The detector normalised the spectrum to the single peak
  bin and used a body-median-minus-35-dB "alive" threshold; a dominant bass bin dragged every
  relative level so low that even the −100 dB noise floor above the wall sat "above" the threshold,
  so the cutoff saturated at Nyquist. Then two follow-on bugs surfaced while fixing it: (a) a pure
  local before/after test mistook pink noise's gradual tilt for an edge, and a mid-band dip in music
  for an edge; (b) using the *mean* spectrum, a track with a quiet intro (first 30 s) read a
  far-too-low cutoff.
- **Fix:** rewrote `detect_cutoff` in `crates/lyra-analysis/src/spectral.rs` to (1) run on a
  **max-hold** spectrum (loudest value per bin across frames), so quiet passages don't lower the
  measured bandwidth and a transcode — which never exceeds its wall in any frame — is still caught;
  (2) require a real band edge to pass three gates together: a sharp **local step**, the **whole
  region above** sitting ≥10 dB below the plateau, and that region being a **flat noise floor** (low
  variance). Verdict order tests upsample (cliff at a standard lower Nyquist in a high-rate file)
  before lossy (cliff ≤ ~21.6 kHz in a lossless container). Result: 18/18 (100 %) on the set.
- **Alternatives considered:** a percentile/min noise-floor estimate (fails for pink noise, which has
  no flat floor); energy-based spectral rolloff (a pink tilt pushes it far below Nyquist); adding
  quantization-hole/MDCT-structure analysis (powerful but complex and risky — deferred; bandwidth +
  the three gates already reach 100 % on the representative set).
- **Strengths:** local + flatness + max-hold is robust to spectral tilt, dominant bass, quiet
  intros and mid-band dips; thresholds are named constants Hoai can tune; matches how Spek /
  fakin'-the-funk-style tools reason about the band edge.
- **Weaknesses / trade-offs:** a 256/320 kbps transcode of a source already band-limited below the
  codec low-pass is not separable by bandwidth (neither are foobar2000/Spek); a genuine master with a
  natural ≤ ~20 kHz roll-off can read as a transcode (lower confidence); the fast 30 s pass on a very
  quiet intro can still under-report the cutoff — the full-track pass is definitive.
- **Lessons:** never normalise a spectrum to a single peak bin for a threshold decision; validate a
  detector on *decoded real files*, not just synthesised signals (pure noise is an adversarial input
  that encoders don't band-limit like music); dump the intermediate feature when a classifier is
  wrong instead of guessing at thresholds.
- **Evidence:** `target/cc-runs/quality-engine-001/confusion.txt` (18/18), the crate's unit tests in
  `spectral.rs`, `docs/benchmarks/2026-12-13-quality-engine.md`.

## 2026-12-13 - Controller review was ignored: resume.ps1 always says "the laptop rebooted"
- **Symptom:** after reviewing design-004 the controller appended fixes to task.md and ran
  `tools\cc\resume.ps1`. Claude Code finished in 7 turns, changed nothing, and reported
  "resumed and verified complete". About 20 minutes were lost before the next check noticed.
- **Root cause:** `resume.ps1` hard-codes a prompt saying a reboot interrupted the run. The executor
  reasonably checked that nothing was lost, saw the work complete, and stopped; it never read the
  review section. The tool was built for one case (reboot) and reused for another (follow-up review).
- **Fix:** new `tools/cc/continue.ps1` sends a prompt file verbatim to the same session
  (`claude -p --resume <session>`), writing `result-continue.json`. Reviews are now written as
  `target/cc-runs/<id>/review-N.md` that start with "CONTROLLER REVIEW … this is NOT a reboot".
  Controller also checks every 10 minutes and always reports (Hoai's request).
- **Alternatives considered:** passing `-Note` to resume.ps1 (quoting broke through Start-Process);
  starting a fresh run (loses the session's context and costs more).
- **Strengths:** one clear tool per intent; prompt lives in a file, so no quoting problems.
- **Weaknesses / trade-offs:** two scripts to keep in sync; relies on the session still existing.
- **Lessons:** a script's built-in prompt is part of its contract; verify the executor actually
  changed files (timestamps) right after a follow-up, not at the next scheduled check.
- **Evidence:** design-004 `result-resume.json` (7 turns, no file changes) vs `result-continue.json`.

## 2026-12-13 - feat-ui-002 Round 1: EQ panel clipped its header/preamp, DSD radios rendered as huge boxes
- **Symptom:** controller review of the actual-vs-design composites. (a) The docked EQ panel's
  "EQUALIZER/Equalizer" header and the PREAMP row were missing — clipped off the top and bottom.
  (b) The response curve was tiny and floated in a big empty box. (c) The DSD-delivery radio
  buttons rendered as ~40 px filled circles on their own lines with the label below.
- **Root cause / how found:** reading the CSS against the screenshots. (a) `.eq-panel` in the
  two-column dock used `align-self: center` + `overflow: auto`; when the content (graphic mode,
  10 faders) was taller than the window the panel was vertically centered and clipped at **both**
  ends. (b) the curve `<svg>` had a fixed `height={210}` attribute with the default
  `preserveAspectRatio="xMidYMid meet"`, so at a narrow column width it scaled to fit the width
  (~134 px tall) but sat inside a 210 px-tall SVG viewport → a letterbox band, curve looks tiny.
  (c) the global `.dialog input { width:100%; height:38px }` rule (meant for text inputs) also
  matched the radio `<input type=radio>` inside the DSD section, stretching each to a full-width
  38 px box; `.dialog .radios input { width:auto }` only covered radios inside `.radios`, not the
  new `.dsd-opt` labels.
- **Fix:** (a) the overlay is a grid with a full-width bottom status-strip row; the panel is
  `align-self: stretch` (header pinned at the top, scrolls internally), widened (deck column
  560→430). (b) the curve SVG sizes to its natural 720:210 aspect (no height attr; CSS
  `height:auto`) + a filled area path under it. (c) `.dsd-opt input { width:auto; height:auto;
  max-width:18px }`. Also restored the EQ window icons + bottom status strip, fixed the preamp
  row (`white-space:nowrap`), and added a geometry visual-regression guard to the e2e screen spec
  (radios ≤20 px, header not clipped, chart ≥50 % of its card, nothing overflowing).
- **Alternatives considered:** scope the global input rule to `.dialog input[type=text]` instead
  of overriding per-component — rejected for now (riskier blast radius across existing dialogs;
  the targeted override is safer). Making the window taller for the EQ screen — rejected (the
  window size is shared; fitting + a top-pinned scroll is cleaner).
- **Strengths:** the geometry guard will fail CI if any of these regress; the fixes are
  CSS-only (plus the EQ header/strip markup), no engine/bit-perfect impact.
- **Weaknesses / trade-offs:** the EQ deck column is a little smaller than the design; the
  Settings modal still scrolls (EQ-mirror row below the fold). Both flagged (BACKLOG U4).
- **Lessons:** always open the rendered screenshot and compare element-by-element before claiming
  a UI matches — a global `.dialog input` style silently restyles radios/checkboxes; a fixed SVG
  `height` + default `preserveAspectRatio` letterboxes in a flex column (same class of bug as the
  VU/deck SVG collapse fixed earlier with `aspect-ratio`).
- **Evidence:** `docs/design/*-actual-vs-design.png` (re-composed), `ui-screens.spec.ts`
  geometry guards (6 passed), `docs/benchmarks/2026-12-13-ui-stress.md`.

## 2026-12-13 - feat-ui-002: "Convert to PCM" wasn't actually forced, and duplicate adds weren't de-duped
- **Symptom:** two gaps surfaced while building the per-device DSD UI and the UI stress gate:
  (a) the approved default "Convert to PCM (safe, default)" could not be honoured on a DAC that
  *advertises* DoP — the engine's `choose_dsd_delivery` auto-picks DoP the moment `caps.dop` is
  true, so a user who chose PCM would still get DoP; (b) CLAUDE.md's robustness rule requires
  "adding a track already in the playlist is de-duplicated", but `playlists_add` appended
  unconditionally, so re-adding a file (or dropping the same folder twice) made duplicate rows.
- **Root cause / how found:** (a) reading `crates/lyra-engine/src/routing.rs` — DoP is chosen
  whenever `caps.dop || force_dop`, with no way to say "always PCM". The existing `eq_enabled`
  branch already forced PCM, which showed the right shape to follow. (b) reading
  `src-tauri/src/library.rs::playlists_add` — it mapped paths straight to `add_items` with no
  existence check; confirmed by adding the same location twice in the e2e harness → two rows.
- **Fix:** (a) added `EngineConfig::force_pcm` (mirrors `force_dop`); `RealSource::dsd_delivery`
  now returns `ToPcm` when `eq_enabled || force_pcm`, and PCM wins if both force flags are set
  (the safe path). `AppSettings::dsd_flags()` resolves `(force_dop, force_pcm)` per device from
  the new `dsdDevices` map: DoP only when the device's DoP test has passed, else PCM.
  (b) `playlists_add` now de-dups via a testable `dedup_new_items` helper (skips paths already in
  the playlist and repeats within the batch, order preserved).
- **Alternatives considered:** (a) a tri-state `dsd_delivery` enum on the engine (bigger contract
  change; `force_pcm` is additive and matches the existing `force_dop`/`eq_enabled` pattern).
  (b) de-dup inside the SQLite store (`add_items`) — rejected because other callers (m3u import)
  may legitimately want to preserve a file's repeats; de-dup belongs at the "user adds a track"
  command boundary.
- **Strengths:** both changes are additive and unit-tested (`dsd_flags_*`, `dedup_*`,
  `force_dop`/`force_pcm` routing); the bit-perfect path is untouched (PCM forcing only affects
  DSD routing; metering is read-only).
- **Weaknesses / trade-offs:** de-dup keys on `(path, subtrack)` only — two different library
  entries pointing at the same file are still treated as the same track (intended). The real
  per-device DoP enable still needs a hardware Test DoP pass, which an unattended run can't verify.
- **Lessons:** an "always safe" default must be *forceable*, not just the fallback of an
  auto-chooser; a product robustness rule (de-dup) needs its own test even when the underlying
  store "could" allow duplicates.
- **Evidence:** `cargo test -p turntable` (17 passed incl. `dsd_flags_*`, `vu_meters_*`,
  `dedup_*`), `cargo test -p lyra-engine` (44), component/smoke suites green; see the UI stress
  table `docs/benchmarks/2026-12-13-ui-stress.md`.

## 2026-12-13 - EQ worker integration: byte-identity when off, and clippy/toolchain lints (feat-eq-quality-001)
- **Symptom:** several small things surfaced while wiring the EQ DSP stage into the engine and
  the Tauri/UI layers: (a) needing to prove EQ **off** stays byte-for-byte bit-perfect; (b)
  `cargo clippy --workspace --all-targets -D warnings` failed on code I had **not** touched; (c)
  a `cargo test --workspace` run showed one lyra-engine test failing while every EQ test passed.
- **Root cause / how found:**
  - (a) The decode worker's `produce_into_pending` is the single place source bytes become
    device bytes. Routing through the EQ unconditionally would have risked the bit-perfect path.
    Fix: branch on `self.eq_processor.is_some()` so **EQ off runs the exact same `pad_frames`
    code as before** — structurally byte-identical, proven by a new offline byte-identity engine
    test (`eq_off_is_byte_identical`) and the null test (`eq_on_flat_differs_only_at_dither_level`).
  - (b) Two **newer-clippy** lints (rust 1.100): `type_complexity` on a pre-existing test helper
    (`draining_prime_worker`, a 5-tuple return) and `items_after_test_module` in
    `lyra-decode/src/backend.rs` (an inline test module followed by real functions). Both are
    pre-existing (git blame: 4425dc4 and earlier) and unrelated to EQ; the project's gate hadn't
    run `--all-targets` on this toolchain. Found by running the strict workspace clippy myself.
  - (c) The failing test was `coalesced_reloads_flush_and_reprime_once` (pre-existing, 4425dc4),
    which is **timing-racy**: its coalescing only triggers if three commands land in one 5 ms
    worker wake. It fails intermittently even in isolation single-threaded (reproduced 1/5), so
    it is not caused by EQ. A clean workspace re-run passed; the EQ tests ran 10× with 0 failures.
- **Fix:** EQ-off structural bypass (above); added `#[allow(clippy::type_complexity)]` /
  `#[allow(clippy::items_after_test_module)]` with explaining comments on the two pre-existing
  spots so the strict workspace gate is green. Did **not** touch the racy coalescing test (a real
  fix needs the P8 timing owner; logged under BACKLOG/report as a pre-existing flake).
- **Alternatives considered:** reordering `lyra-decode` to move functions above the test module
  (more churn in an unrelated crate); weakening the coalescing test's assertion (would defeat its
  purpose); routing EQ through a shared buffer always (a copy on the hot bit-perfect path — worse).
- **Strengths:** the bit-perfect path is untouched when EQ is off (the strongest possible
  guarantee — same code runs), and the clippy allows are local + documented.
- **Weaknesses / trade-offs:** the two `allow`s mask pre-existing debt rather than reordering it;
  the coalescing flake remains and can fail `cargo test --workspace` occasionally under heavy
  parallelism (re-run passes).
- **Lessons:** verify "byte-identical when the feature is off" structurally (same code path), not
  just by a tolerance test; run the strict gate the task names (`--all-targets`) early, because a
  newer toolchain surfaces lints the project's own gate never hit.
- **Evidence:** commits cf03404 / 2af116d / c8bc1f0 / e2ee566; tests `eq_off_is_byte_identical`,
  `eq_on_flat_differs_only_at_dither_level`, `set_eq_live_emits_format_changed` (lyra-engine),
  `lyra-eq` 22 unit tests, `eq-dsp`/`equalizer` UI tests; `target/cc-runs/feat-eq-quality-001/`.

## 2026-12-13 - Walkman benchmark saw 9 "file not found" errors — Start-Process quoting bug, again
- **Symptom:** the first Walkman WASAPI run (hw-001) reported a **9-entry queue**, **9
  i/o errors** and no `Format:` line for a single FLAC file; start latency and the
  bit-perfect flag came back null/unknown.
- **Root cause:** same class of bug as the CPU-loader entry below. `walkman_bench.ps1`
  called `Start-Process -FilePath lyra-play -ArgumentList @('--device',$id,...,$path)`.
  PowerShell 5.1 `Start-Process` does **not** quote array elements that contain spaces,
  so the path `...\2008-01-25 - The Legend Original Soundtrack Vol.2\...` was split on
  every space into nine bogus "files", each of which failed to open. The device was
  fine; the harness mis-invoked it. Found by reading the raw log `wm_flac16.log`
  (`Queue (9 entries): [0] C:\...\2008-01-25  [1] -  [2] The ...`).
- **Fix:** build one **quoted command-line string** instead of an array
  (`"--device `"$Device`" --max-seconds N `"$path`""`) for both the per-format run and
  the seek/next run; also wrapped the live log read in try/catch. File:
  `tools/cc/walkman_bench.ps1`. Re-verified: single-entry queue, `Format: ... [bit-perfect]`,
  0 errors; full 4-format run then produced clean numbers (see
  `docs/benchmarks/2026-12-13-hardware.md`).
- **Alternatives considered:** space-free temp copies of the sources (wasteful, and the
  corpus is read-only); a `.NET` `ProcessStartInfo.ArgumentList` (not available in the
  PS 5.1 / .NET Framework 4.x used here).
- **Strengths:** one quoted string is explicit and matches how the shell would see it.
- **Weaknesses / trade-offs:** still manual quoting; a path containing a literal `"`
  would need escaping (none in this corpus).
- **Lessons:** this is now the **third** time this exact `Start-Process` quoting bug has
  bitten a harness script (CPU loaders, and the earlier `p8_perf`/`p8_soak` path sites).
  New PowerShell harness code must never pass space-bearing args via the array form —
  prefer a single quoted command line, or space-free paths. Worth a lint/grep check.
- **Evidence:** `target/cc-runs/hw-001/logs/wm_flac16.log` (before), `walkman.json` (after),
  `docs/benchmarks/2026-12-13-hardware.md`.

## 2026-12-13 - CPU loaders never started (Start-Process didn't quote `node -e`) — the stress wasn't stressing
- **Symptom:** during the overnight `long-tests-001` CPU-stress run, a check showed **0**
  `node` busy-loop processes even though the script logged "15 loaders" — so the "under CPU
  load" playback test was running with no load at all.
- **Root cause:** `Start-Process -FilePath node -ArgumentList @('-e', "const e=…while(…){…}")`.
  Windows PowerShell 5.1 Start-Process does not quote array args that contain spaces (the same
  bug the file-path call sites in `p8_perf.ps1`/`p8_soak.ps1` already worked around). The JS
  string has spaces, so node received `-e const` + the rest as separate argv, hit a syntax
  error, and exited in milliseconds. Found by `Get-CimInstance Win32_Process` filtering node
  command lines for `Math.sqrt` → 0 matches. The same broken pattern was in `p8_soak.ps1`.
- **Fix:** moved the loop to a script file `tools/cc/cpu_loader.js` run as
  `node <space-free-path> <seconds>` (both args space-free, so no quoting needed). Patched
  `tests/parity/p83_cpu_stress.ps1` and `tests/parity/p8_soak.ps1`. Verified: 3 loaders
  consumed ~10 CPU-seconds in 3 wall-seconds before restart; the real run then showed 15
  `cpu_loader` processes live.
- **Alternatives considered:** embed the script with escaped quotes in `-ArgumentList` (fragile
  across PS quoting); use `Start-Job` (heavier, and its children are harder to kill by PID).
- **Strengths:** space-free file + numeric arg sidesteps the quoting bug entirely; one shared
  loader for both scripts; self-terminating (takes a seconds arg) so no orphan loaders.
- **Weaknesses / trade-offs:** needs Node on PATH (already a project dep).
- **Correction (2026-12-13, feat-ui-002):** an earlier version of this entry claimed the ADR-017
  "15-hog" runs used the broken `node -e` form and so may have run light. **That is wrong.** The
  ADR-017 CPU-stress suites `fix-underrun-001/suite.sh` and `diag-underrun-001/suite.sh` used
  **bash busy loops** (`while :; do :; done &`), which work — those load figures are valid. The
  broken `Start-Process … node -e` form only affected the **PowerShell** stressors `p8_soak.ps1`
  (including the original 2026-11-27 P8 soak, whose "15 loaders" were therefore **not** running)
  and `p83_cpu_stress.ps1`, both fixed here. So: the bash-suite 15-hog numbers stand; only the
  two PowerShell-soak load figures predating this fix are suspect.
- **Lessons:** never pass a space-containing string through PS 5.1 Start-Process -ArgumentList;
  always verify a background "stressor" actually consumes CPU before trusting the measurement.
- **Evidence:** `tools/cc/cpu_loader.js`, `target/cc-runs/long-tests-001/logs/cpu_stress.log`.

## 2026-12-13 - Small tooling slips during long-tests-001 (one entry)
- **Symptom / Root cause / Fix (each a one-liner, all found and fixed the same night):**
  1. **p8_soak underrun regex broke by ADR-017.** The summary line became
     `Done. underruns: N (raw R, suppressed S), errors: E`; the old regex
     `underruns:\s*(\d+),\s*errors` no longer matched, so soak underruns parsed as null.
     Fixed the regex + the `Underrun: counted N …` event regex; now reports raw/suppressed too.
  2. **Beefweb server wouldn't start (BOM).** Writing the portable foobar2000 `beefweb/config.json`
     with PowerShell `Out-File -Encoding utf8` prepended a UTF-8 BOM; Beefweb's JSON parser
     rejected it and never bound :8880. Fixed by writing clean UTF-8 (no BOM) and, when that
     path proved unsupported for `musicDirs`, dropping the config entirely and enqueuing files
     via the foobar2000 command line (`/add`), which is not subject to Beefweb's music-dir
     restriction. Also learned a corrupted portable profile wedges Beefweb — a fresh profile fixed it.
  3. **PowerShell StrictMode + single-element array unwrap.** `p83_fb2k_cpu.ps1` did
     `$x = Pick {…}; if ($x.Count)`, but a function returning a 1-element array is unwrapped to a
     scalar on assignment, so `.Count` threw under `Set-StrictMode -Version Latest`. Fixed with
     `if ($null -ne $x)` and `.property` directly.
  4. **Background jobs capped at 2 h / default 10 min.** The first drift and fuzz runs were killed
     at the 10-min background default (no explicit `timeout`). Re-ran with explicit timeouts; the
     4 h soak uses a **detached `Start-Process`** (verified a detached child survives the launcher
     exiting) because even the 2 h max background-job cap is < 4 h.
- **Lessons:** validate parser-facing regexes after any output-format change; write JSON configs
  with the Write tool (no BOM); don't trust `.Count` under StrictMode after a function return;
  set explicit background `timeout`s and detach anything longer than 2 h.
- **Evidence:** `tests/parity/{p8_soak,p83_fb2k_cpu}.ps1`, `tools/cc/soak_launch.ps1`,
  `target/cc-runs/long-tests-001/`.

## 2026-12-12 - Underruns: the root-cause fix (fix-underrun-001, ADR-017)
- **Symptom:** the two underrun classes from the diagnosis entry below — "460 over 823
  transitions" (really idle silence) and the DSD→PCM start tick.
- **Root cause:** confirmed by the diagnosis — (1) the feeder counted the idle exclusive
  stream's silence while paused/stopped; (2) the device started on silence, so the driver's
  ~11-buffer burst within ~1 ms of `Start()` drained the ring before the slow first DSD fill
  could land. Plus two contributors: the DSD load probed the device twice, and the decode
  worker ran at normal priority (starved under CPU load).
- **Fix:** ADR-017, branch `fix/underrun`. (1) `SharedStats.active` flag the worker sets — the
  feeder counts an underrun only while actively playing; raw/counted/suppressed exposed
  cumulatively per session, app event only on counted rise. (2) `lyra_output::open` waits until
  the ring holds max(250 ms, 16 device buffers) of real audio (or prime-done / abandoned / 1.5 s
  timeout), then pre-rolls the device buffer with real audio before `Start()`. (3) device-caps
  cached per engine (2 probes → 1). (4) decode worker on MMCSS "Audio". Files: `crates/lyra-output`
  (stats, handle, mmcss, wasapi_backend), `crates/lyra-engine` (sink, worker, source, control),
  `crates/lyra-core` event, `src-tauri`, `lyra-play`. Commits 046fde0 (fix), 323c322 (tests).
- **Alternatives considered:** release the device on Stop (foobar2000-style) — the most correct
  Part-1 fix, but deferred: it needs a UX decision on the re-open click, so the active-flag fix
  covers both pause and stop now and device-release is a tracked follow-up. Pre-convert the first
  DSD block during open (Part-2 alternative) — not needed once the pre-`Start` prime covers the
  burst; kept as a lead for the 15-hog latency edge.
- **Strengths:** counted underruns are **0 in every scenario**, with and without a 15-CPU-hog
  load (measured, muted, same suite as the diagnosis); honest raw/suppressed metrics; bit-perfect
  unchanged (offline render == golden decode, SHA-256).
- **Weaknesses / trade-offs:** start latency grows by the prime time (DSD idle ~130 ms, under the
  ~300 ms target; ~400 ms under 15 pinned cores — glitch-free but slow). The idle device is still
  held open while paused/stopped: raw idle silence (~237 paused / ~271 stopped per 2.5 s) is still
  *shown* (suppressed, not counted) until device-release-on-stop lands.
- **Lessons:** the diagnosis's "prime before Start, not just one buffer" was exactly right for
  this driver; fixing the metric (count only when active) is as important as fixing the glitch.
- **Evidence:** `docs/benchmarks/2026-12-12-underrun-fix.md`, `target/cc-runs/fix-underrun-001/`
  (`suite.log`, `analysis.json`, `raw/*.csv`, `parity/`).

## 2026-12-12 - Tooling: `cargo fmt --all` reformatted the whole (non-fmt-clean) workspace
- **Symptom:** running `cargo fmt --all` to tidy my edits rewrote ~60 unrelated files (the repo
  has no `rustfmt.toml` and was written in a wider, single-line-struct style default rustfmt undoes).
- **Fix:** restored every file I had not edited to HEAD, then re-applied my own edits by hand (no
  fmt) so the diff stayed scoped to the change.
- **Lessons:** don't run `cargo fmt --all` on a repo that isn't already fmt-clean; format only the
  files you touched, or match the surrounding style by hand.
- **Evidence:** the 13-file scoped diff in commit 046fde0.

## 2026-12-12 - Underruns: two different problems hidden behind one number (diagnosis)
- **Symptom:** 1.0.0 shipped with "460 underruns over 823 transitions" (soak) and "4-6
  underruns at DSD start" (perf) as known issues (ADR-015/016).
- **Root cause:**
  1. *Counting artifact.* Re-parsing the soak log showed 3,227 of 3,227 underrun increments
     happened while the player was **Stopped**, 0 while playing. The WASAPI exclusive stream keeps
     running when the engine stops or pauses, and the feeder counts every empty device period as
     an underrun. "460" was only the counter of the last device open (it resets on re-open).
  2. *Startup burst.* The diagnosis instrumentation (`LYRA_DIAG`, branch `diag/underrun`) showed
     that after `Start()` the Senary driver asks for 11-13 device buffers within ~1 ms. PCM's first
     decode block covers that; DSD->PCM pushes only ~2.4 buffers per read, so the ring runs dry and
     zero-filled buffers play ~100 ms later as a tick. Converter speed (11-12x real time) was not
     the cause, contrary to ADR-015.
- **Fix:** in progress on `fix/underrun` (count only while the engine intends to play; prime
  >= 250 ms of real audio before `Start()`; cache device probing; raise worker priority).
- **Alternatives considered:** a longer post-flush "grace" window (round 2 of the 1.0 fixes) -
  rejected: it only hides counts and can mask real stalls. Priming just one buffer (Microsoft
  sample default) - rejected: not enough for this driver's burst.
- **Strengths:** fixes the cause, not the symptom; honest metrics (raw vs counted, by state).
- **Weaknesses / trade-offs:** start latency grows by the prime time (~50 ms for DSD); the idle
  device is still held open while stopped (device release on Stop needs a UX decision).
- **Lessons:** split any metric by state before trusting it; measure timing per device period
  instead of guessing; three fix rounds were spent on the wrong cause because no one looked at the
  raw per-event data first.
- **Evidence:** `docs/benchmarks/2026-12-12-underrun-diagnosis.md` (on `diag/underrun`),
  `target/cc-runs/diag-underrun-001/`.

## 2026-11-27 - Track length 0:00 and no seeking
- **Symptom:** the length showed 0:00 and the seek bar was disabled for every format.
- **Root cause:** the engine event payload reached the UI in snake_case (`duration_seconds`)
  while the UI read camelCase; serde's `rename_all` on the enum renamed variants but not fields.
- **Fix:** `rename_all_fields = "camelCase"` on `EnginePayload` + a regression test (1.0.1).
- **Alternatives considered:** renaming fields in TypeScript - rejected: two naming styles across
  the boundary invite the same bug again.
- **Strengths:** one-line fix at the source, guarded by a test.
- **Weaknesses / trade-offs:** none notable; other payload types should get the same test.
- **Lessons:** test the exact JSON shape that crosses the Rust/TS boundary.
- **Evidence:** commit 771fd3e.

## 2026-11-27 - Loud noise on MP3 / AAC / Vorbis
- **Symptom:** MP3 played as harsh noise.
- **Root cause:** lossy decoders output 32-bit float samples; their raw bytes were written into a
  16-bit integer device stream.
- **Fix:** convert float to the 24-bit integer target once (`f32_to_int`), 1.0.1. Verified
  against ffmpeg (peak/RMS within 0.001 dB).
- **Alternatives considered:** opening the device in float format - rejected for exclusive mode
  (many drivers reject float; integer keeps one code path).
- **Strengths:** single quantisation step, measured equal to a reference decoder.
- **Weaknesses / trade-offs:** MP3 encoder delay/padding is not trimmed yet (~20-40 ms silence).
- **Lessons:** every decoder path needs a sample-format test, not just "it plays".
- **Evidence:** commit bc679d2.

## 2026-11-27 - "PlayAt out of range" after switching foobar2000 -> Lyra
- **Symptom:** after using the foobar2000 backend and switching back, Play showed an error.
- **Root cause:** the engine was shut down on the switch and restarted lazily with an empty queue,
  while the UI still sent a play index.
- **Fix:** always send `setQueue` before `playAt`; on a freshly restarted engine, PLAY/NEXT/PREV
  reload the queue first.
- **Strengths:** removes the hidden "queue already loaded" assumption.
- **Weaknesses / trade-offs:** an extra queue upload per play (cheap).
- **Lessons:** state that lives in another process must be re-sent, not assumed.
- **Evidence:** commits 0787cd1, 35acbc5.

## 2026-11-27 - Tooling: PowerShell broke UTF-8 source files
- **Symptom:** garbled characters (mojibake) in `NativeBackend.ts` after an edit.
- **Root cause:** Windows PowerShell 5.1 `Get-Content`/`Set-Content` re-encode files.
- **Fix:** edit with the Edit tool or small node scripts; rule added to CLAUDE.md.
- **Lessons:** never round-trip source files through PowerShell 5.1 text cmdlets.
