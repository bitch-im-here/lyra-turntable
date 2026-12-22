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

## 2026-12-21 - Follow-ups from the independent review of the 1.1.8 fixes
- **Symptom** — A fresh reviewer (who had not seen the executor's notes) found no blocking issue but several small gaps in the new code.
- **Root cause** — (1) Disable saved OFF before waiting, so an Enable that held the lock could save ON after it. (2) A start cancelled during the slskd download still spawned slskd once. (3) The readiness check used the API client's 30-second timeout, so cancel and exit could wait that long if slskd accepted a connection without answering. (4) The row-id migration would fail on a row whose playlist no longer exists. (5) A row title could fall back to the whole path. (6) The drive test passed silently when it could not map a drive, and the retry port could, by chance, be the same port.
- **Fix** — Disable saves OFF again after stopping. A cancelled start spawns nothing. The readiness check has a 2-second timeout. The migration skips orphan rows (they were never shown). Titles use the last path segment. The drive test fails if free letters cannot be mapped, and the retry always picks a different port. A replaced listen port is logged.
- **Alternatives considered** — A generation counter instead of saving OFF twice (more state for the same result).
- **Strengths** — Each fix has a test that failed first; the probe test showed the old 30-second wait.
- **Weaknesses / trade-offs** — Not done, and listed in the backlog: a notice when a skipped row makes the next track play (new UI text needs design approval), next/prev when the playing row became unavailable, and saving a login during autostart still waits for the start.
- **Lessons** — Ask for the review before the docs are final; the reviewer also found wording that overstated the fixes.
- **Evidence** — `disable_after_a_running_enable_keeps_off_saved`, `a_cancelled_start_does_not_spawn_slskd`, `readiness_probe_gives_up_quickly_on_a_silent_api`, `old_databases_get_row_ids_in_playlist_order`, `a_row_title_is_never_a_whole_path`.

## 2026-12-21 - Test slips while fixing the 1.1.8 review findings (hardening-002)
- **Symptom** — Three new tests failed for the wrong reason, and two new log lines reused ids.
- **Root cause** — (1) `bool::then_some(nums[0])` reads `nums[0]` before the condition is checked, so a header line without numbers panicked. (2) The test took the first `netsh` excluded-port range, but ranges marked `*` (administered) do not block a bind. (3) A playlist test asked the mock for a row's id after the row had been removed. (4) New `CRT_SLSK` and `APP_SLSK` log ids were picked without listing the ids already used in other files.
- **Fix** — Use `then(|| …)`, skip `*` ranges, read the id before the action, and renumber the log ids (`CRT_SLSK` 11–13, `APP_SLSK` 15).
- **Alternatives considered** — None; each was a one-line slip.
- **Strengths** — Each test was watched failing for the intended reason before the fix.
- **Weaknesses / trade-offs** — None.
- **Lessons** — Read the failing line before trusting a red test. List a tag's ids across the whole crate (`rg -o 'TAG, *[0-9]+'`) before adding one.
- **Evidence** — hardening-002 run log; `listen_port_check_refuses_a_port_windows_reserved`, `Delete removes the selected rows`.

## 2026-12-21 - Record exit codes correctly in cmd scripts (M-5)
- **Symptom** — The controller's check script for hardening-001 wrote `done` into its exit-code file but no exit codes, although every step had run.
- **Root cause** — In `echo tsc %errorlevel%>> file`, cmd reads the digit right before `>>` as a handle number (`0>>`), so it redirected handle 0 and wrote nothing useful. Found by the hardening review.
- **Fix** — Put the redirect first or keep a non-digit before it: `>>"file" echo tsc %errorlevel%` or `echo tsc=%errorlevel%>> file`.
- **Alternatives considered** — PowerShell scripts avoid the problem but the run tools use cmd for `vcvars64.bat`.
- **Strengths** — A one-character change; the exit code file can be checked again.
- **Weaknesses / trade-offs** — The pattern is easy to write again; it has no automatic check.
- **Lessons** — After a script runs, open the evidence file and check it holds what the report will quote. A file that holds only `done` proves nothing.
- **Evidence** — `target/cc-runs/hardening-review/report.md` (M-5).

## 2026-12-21 - Check the Soulseek listen port and stop waiting for a stopped helper (P-1, M-3)
- **Symptom** — A Soulseek start could end with "slskd not reachable" after 20 seconds, and Soulseek stayed off. From the reserved port ranges, the review computed about one start in fifteen on the test laptop.
- **Root cause** — The review reproduced it with Lyra's own supervisor: the random listen port fell in a range Windows reserves (Hyper-V/WinNAT, 6.7% of the dynamic range on this laptop). slskd could not listen and stopped after about 2 seconds, but Lyra only polled the web API and never noticed the child had stopped.
- **Fix** — Before each start the listen port is checked with a bind on all interfaces (no listen, so no firewall prompt) and replaced when it is reserved or busy. The readiness wait checks the child first and ends at once with "slskd stopped while starting", pointing to `slskd.log`; it can also be cancelled. A start whose child stops is retried once on a new listen port. Stopping slskd waits at most 5 seconds.
- **Alternatives considered** — Keeping one listen port in settings (stable for the network, but still needs the check and a fallback); parsing slskd's log for the listen error (depends on slskd's wording).
- **Strengths** — The check uses the same rule Windows uses at bind time. After the tests had bound 0.0.0.0 many times, Windows Firewall held no rule for any test binary, so no prompt was raised. A stuck child can no longer hang Disable or Apply.
- **Weaknesses / trade-offs** — Another program can still take the port between the check and slskd's bind; the one retry covers that. The 5-second bound reports an error instead of waiting, and Windows still ends the child when Lyra exits.
- **Lessons** — When waiting for a child process, watch the process too, not only the service it should provide.
- **Evidence** — `waiting_stops_as_soon_as_the_child_exits`, `a_first_start_that_exits_is_retried_once_on_a_new_listen_port`, `listen_port_check_refuses_a_port_windows_reserved` and `kill_gives_up_after_its_bound` in `lyra-soulseek`; `target/cc-runs/hardening-002/firewall-*.txt`.

## 2026-12-21 - Keep the window responsive while Soulseek starts (I-3, M-1)
- **Symptom** — The review found that clicking Enable, Disable or saving a Soulseek login while Soulseek started at launch would freeze the whole window, including playback controls, until the start finished (20 seconds or more).
- **Root cause** — These commands were plain Tauri commands, which run on the main thread, and they waited for the lifecycle lock that autostart held while slskd started. Disable also saved OFF only after the wait. If slskd could not be stopped, the plugin was left half stopped, and a panic while the lock was held made every later Disable fail.
- **Fix** — The three commands run on a worker thread. Enable and Disable set a flag that makes a running autostart stop waiting and give way, and autostart never starts after a user action. Disable saves OFF before it waits. The lifecycle lock is recovered after a panic. `stop_runtime` stops slskd first and changes nothing else when that fails.
- **Alternatives considered** — Only moving the commands off the main thread (no freeze, but Enable would still wait for a start it then throws away); a generation counter instead of a flag (more state for the same result).
- **Strengths** — Tests start a fake autostart that holds the lock and show that Disable returns within two seconds with OFF already saved (in the app the wait is bounded by one readiness probe of at most 2 seconds), and that Enable replaces the start without a second helper.
- **Weaknesses / trade-offs** — A first-time download of slskd cannot be cancelled; a user action then waits for it on the worker thread (the window stays usable). Saving a new login still waits for a start in progress, then restarts with the new login.
- **Lessons** — In Tauri, any command that can wait must be `async` or run on a worker thread.
- **Evidence** — `disable_during_autostart_saves_off_first_and_cancels_the_start`, `enable_during_autostart_replaces_the_start`, `a_poisoned_lifecycle_lock_does_not_block_disable`, `a_failed_stop_leaves_the_running_plugin_whole` in `src-tauri/src/soulseek/lifecycle.rs`.

## 2026-12-21 - Keep playlist rows in place when a drive comes or goes (H-1, H-2 part)
- **Symptom** — The review reproduced it: with a USB drive removed after the list loaded, double-clicking `b.flac` played `c.flac`, and removing `b.flac` deleted `c.flac`.
- **Root cause** — Rows on a missing drive were hidden, and every read decided again which rows to hide. The list on screen and the next command numbered rows differently, and the commands used row numbers. Optical drives, ISO images and RAM disks were also treated as non-local.
- **Fix** — Every row has a stable id (SQLite AUTOINCREMENT, never reused; older databases get ids in their current order). Rows are no longer hidden; each read reports whether a row can be opened now. Play, remove, move, sort and loop count name the row by id, taken from the list on screen at the click. Play reads the queue and the index together, skips an unavailable row to the next available one, and plays nothing (and reloads the list) when the row is gone. Unavailable rows show their file name and are never opened: no tags, no artwork, not in the play queue, no path sent to the window. The tag and artwork commands also refuse paths outside the local rule. Optical drives, ISO images and RAM disks count as local.
- **Alternatives considered** — Refreshing the list on every drive change (still racy between refresh and click); hiding rows by a rule that ignores drive state (stable, but a missing USB stick would still make its rows vanish).
- **Strengths** — The order never depends on which drives are present, and an action never moves to another row. Removing or sorting does not touch rows that are not shown. A test with a temporary `subst` drive replays the review's reproduction.
- **Weaknesses / trade-offs** — Network rows from older lists are now listed (skipped) instead of hidden. The engine queue is built when playback starts and kept until the next play-at or list change, so a drive that returns is used only from then on, and auto-advance can still try a file whose drive was removed during playback (the engine then skips it, as before). If a drive letter is remapped to a network share while a list is open, the paths already queued are not checked again (same as before this change).
- **Lessons** — Never let the visibility of a row depend on state that can change between two calls; give rows an identity instead of a position.
- **Evidence** — `rows_keep_their_place_when_a_drive_changes`, `old_databases_get_row_ids_in_playlist_order`, `edits_find_rows_by_id_and_ignore_missing_rows`, `tests/drive_change.rs` in `lyra-library`; `row_tests` in `src-tauri/src/library.rs`; the H-1 tests in `tests/ui/component/app-playlist.test.tsx`.

## 2026-12-20 - Check the length of quality measurements
- **Symptom** — A scan reported a full measurement for an incomplete track.
- **Root cause** — A generated WAV test showed that the analyzer treated every end of stream as a completed full scan.
- **Fix** — Check the decoded frame count against the declared length and the requested scan window before caching a result.
- **Alternatives considered** — Changing the playback decoder's end-of-stream handling would also affect listening.
- **Strengths** — Intentional short scans still work and a corrected track can be scanned again.
- **Weaknesses** — The check needs a known length. It skips lossy codecs whose durations may be estimates.
- **Lessons** — Test how a scan ends as well as whether it starts.
- **Evidence** — See `analysis_rejects_incomplete_wav_without_caching_it` and `fast_row_does_not_satisfy_full_request` in `lyra-analysis`.

## 2026-12-20 - Refresh local Soulseek helper credentials on launch
- **Symptom** — A launch test found that Lyra did not supply a complete set of local sign-in settings.
- **Root cause** — The supervisor configured API access and the optional Soulseek account separately from the helper's web session.
- **Fix** — The supervisor now generates fresh web credentials with the OS random source, passes them in the child environment and scrubs them from captured logs.
- **Alternatives considered** — Saving a second login in Credential Manager would add persistent state that Lyra never needs to retrieve.
- **Strengths** — Each restart gets independent values. The user's Soulseek account and Lyra's API key stay unchanged.
- **Weaknesses** — The child needs the values in memory. A launch test alone cannot check how the pinned helper interprets them.
- **Lessons** — Test the generated environment alongside the configuration file, including launches without a saved account.
- **Evidence** — `web_credentials_are_private_and_fresh_per_launch` in `crates/lyra-soulseek/src/supervisor.rs`.

## 2026-12-20 - Check file selections in the native dialogs
- **Symptom** — Playlist and AutoEQ operations could accept a file outside the displayed filter.
- **Root cause** — Component tests showed that selection and file handling happened in separate steps.
- **Fix** — Rust opens the dialog and checks the selected extension. AutoEQ also checks UTF-8 and size.
- **Alternatives considered** — Checking extensions alone would still separate selection from the operation.
- **Strengths** — Cancelling leaves the playlist alone. The player confirms a save only after it finishes.
- **Weaknesses / trade-offs** — AutoEQ presets must fit in 64 KiB. Native dialogs need a desktop for manual checks.
- **Lessons** — Test cancellation, the selected format and what the app sends to each command.
- **Evidence** — See `selection_matches_the_dialog_format`, `autoeq_import_checks_text_format_and_size` and `app-playlist.test.tsx`.

## 2026-12-20 - Define resource loading rules for the player window
- **Symptom** — The window configuration lacked an explicit list of supported resource sources.
- **Root cause** — A configuration test found no content policy.
- **Fix** — Allow bundled scripts, fonts and styles, cover images and Tauri communication.
- **Alternatives considered** — The desktop player already uses the native HTTP plugin for the legacy backend.
- **Strengths** — The policy describes the resources the player uses today.
- **Weaknesses / trade-offs** — New resource types need review. A configuration test cannot check rendering.
- **Lessons** — Check the embedded app when changing resource rules.
- **Evidence** — See `webview_policy_limits_scripts_and_connections` in `src-tauri/tests/webview.rs`.

## 2026-12-20 - Keep quality scans moving between tracks
- **Symptom** — A library scan could stop at a track that could not be measured.
- **Root cause** — Tests with generated audio showed that the analyzer assumed every decoded track was measurable.
- **Fix** — Check the source and decoded samples before measuring them. Return a track error so the scan can continue.
- **Alternatives considered** — Substituting silence could give a misleading verdict.
- **Strengths** — The cache remains usable for the next track. Playback keeps its existing conversion rules.
- **Weaknesses / trade-offs** — Quality measurements support sample rates from 8 to 768 kHz. Other rates return a track error.
- **Lessons** — After testing a failed measurement, check the next successful measurement with the same cache.
- **Evidence** — See `analysis_checks_source_rate` and `analysis_continues_with_next_track` in `lyra-analysis`.

## 2026-12-20 - Check local paths consistently in playlists and cue sheets
- **Symptom** — Mixed playlists could include entries the native player should skip.
- **Root cause** — Parser tests showed that each format handled file locations differently. Saved rows also bypassed import rules.
- **Fix** — Apply the same local file rules when reading cue sections, importing or adding tracks, and loading saved playlists.
- **Alternatives considered** — Checking imports alone would have left existing playlists unchanged.
- **Strengths** — Local tracks keep their order and loop counts. Editing visible tracks preserves hidden rows.
- **Weaknesses / trade-offs** — NAS users need local copies. Counting visible rows now requires checking each path.
- **Lessons** — Test mixed lists through reload and edits as well as initial import.
- **Evidence** — See the `entry_paths` tests in `lyra-library` and `expansion_keeps_only_local_file_paths` in `turntable`.

## 2026-12-20 - Apply Soulseek settings in order
- **Symptom** — A test showed that applying folder changes could leave the previous selection active.
- **Root cause** — Apply started a new session before completing the previous session's shutdown.
- **Fix** — Serialize lifecycle changes, wait for shutdown before starting again, and let Windows manage the sidecar's lifetime with Lyra.
- **Alternatives considered** — Cleanup on normal exit alone would miss interruptions during startup.
- **Strengths** — A failed stop prevents a second start. Windows also handles unexpected exits, so closing Lyra does not wait for a startup in progress.
- **Weaknesses / trade-offs** — If startup fails after a successful stop, the user needs to enable Soulseek again.
- **Lessons** — Wait for a test child to signal readiness before checking shutdown. Otherwise a test can pass without exercising a running child.
- **Evidence** — See `crates/lyra-soulseek/tests/lifetime.rs`, and `apply_stops_previous_runtime_before_starting_again` and `exit_does_not_wait_for_a_startup_in_progress` in the Tauri tests.
## 2026-12-21 - A huge time in a cue sheet overflowed (found by cargo-fuzz)
- **Symptom:** on its first short run, the new `cue` fuzz target stopped with "attempt to multiply with overflow" in
  `crates/lyra-library/src/cue.rs`.
- **Root cause:** `parse_time` turned `MM:SS:FF` into CD frames with plain `u64` math, and the minutes can be any `u64`.
  Debug and fuzz builds panic. Release builds do not check for overflow, so the installed app got a wrong position.
- **Fix:** checked math in `parse_time`; a value that does not fit counts as malformed (0 plus a warning). Added a unit
  test, and the crashing file is now a seed (`fuzz/seeds/cue/time-overflow.cue`).
- **Alternatives considered:** saturating math (keeps a meaningless position without a warning).
- **Strengths:** handled the same way as every other malformed time.
- **Weaknesses / trade-offs:** none known for real cue sheets.
- **Lessons:** coverage-guided fuzzing found in seconds what `tools/lyra-fuzz` had not reported. Keep both: cargo-fuzz
  for Linux CI, `tools/lyra-fuzz` for Windows.
- **Evidence:** after the fix, all 7 targets ran for 45 seconds each with no crash.

## 2026-12-20 - Dependabot's npm and Cargo updates could not pass CI separately (PRs #9 and #14)
- **Symptom:** "Test and build (Windows x64)" failed on both grouped minor/patch pull requests.
- **Root cause:** two separate problems. (1) `tauri build` requires each Tauri npm package and its Rust crate to have
  the same major.minor version. Dependabot opens one pull request per ecosystem, so #9 moved only the crates and #14
  only the npm packages. Reproduced on #14 with `npx tauri build`: "Found version mismatched Tauri packages".
  (2) jsdom 31.3 has `setPointerCapture`, but throws `NotFoundError` for a pointer that is not active. `setup.ts` only
  added its no-op when jsdom had no such method, so the "drag reorders a track" test hit the real one and failed.
- **Fix:** one branch with #9 and #14 merged, plus `tauri-plugin-http` 2.10.0 in `Cargo.lock` (#9 did not include it).
  `tests/ui/component/setup.ts` now always installs the no-ops.
- **Alternatives considered:** merge one side first (CI blocks it); pin jsdom to 31.0 (postpones the problem).
- **Strengths:** both sides move together; the app code is unchanged.
- **Weaknesses / trade-offs:** the next Tauri minor version will split again unless Dependabot is told to group the
  two ecosystems. Component tests do not check real pointer capture; the real-app drag tests do.
- **Lessons:** a stub that is only installed when the API is missing changes behaviour when the test tool adds that API.
- **Evidence:** component tests 221/221 and smoke tests 24/24 on this branch; before the `setup.ts` fix, 220/221.

## 2026-12-20 - After the Vitest 5 upgrade, test logs in agent runs lost per-file counts and warnings (vitest-001)
- **Symptom:** the code review of vitest-001 noticed that `after/test-ui.log` had 13 lines while `before/test-ui.log`
  had 77: no per-file test counts and no console warnings, so the before and after logs could not be compared file by
  file. Earlier in the run a probe test's `console.log` had also printed nothing.
- **Root cause:** Vitest 5 picks its reporter from the environment:
  `reporters: [isAgent ? "minimal" : "default", …]` (`node_modules/vitest/dist/chunks/defaults.*.js`, line 67). `isAgent`
  comes from `std-env`, which checks variables such as `CLAUDECODE` and `AI_AGENT`. Claude Code sets `CLAUDECODE`, so
  every executor run gets the `minimal` reporter, which also hides output from passing tests. CI (GitHub Actions)
  still gets `default` plus `github-actions`. The plan's migration table did not include output changes, so I assumed
  the logs would look the same.
- **Fix:** the final verification also runs both suites with `--reporter=default --silent=false` and compares
  per-file counts and `act()` warnings with the Vitest 2 logs (`final/SUMMARY.txt`). The CHANGELOG 1.1.7 section explains
  how to get the full output. The vitest configs are not changed.
- **Alternatives considered:** pin `reporters: ["default"]` in both configs (this would also drop the automatic
  `github-actions` reporter in CI unless it is listed too); add `--reporter=default` to the npm scripts (the same
  problem in CI).
- **Strengths:** no config change; CI output stays exactly as before; totals are still correct in the short output.
- **Weaknesses / trade-offs:** future agent runs still get short logs unless they pass the flag; a new warning in a
  passing test stays invisible there.
- **Lessons:** when a test tool gets a major upgrade, compare a full before and after log, not only the totals. Output
  defaults are part of what changes.
- **Evidence:** `target/cc-runs/vitest-001/before/test-ui.log` (77 lines, 17 per-file lines),
  `after/test-ui.log` (13 lines, 0 per-file lines), `final/SUMMARY.txt`, `final/perfile-diff-*.txt`.

## 2026-12-20 - `npm audit`: 6 vulnerable test-tool packages, all from Vitest 2 (vitest-001)
- **Symptom:** `npm audit` reported 6 vulnerable packages (3 critical, 3 moderate): `vitest` 2.1.9, `tinypool`
  1.1.1, `vite-node` 2.1.9, `@vitest/mocker` 2.1.9, and a second copy of `vite` (5.4.21) and `esbuild` (0.21.5).
  The JSON report lists 15 advisories behind them, for example GHSA-5xrq-8626-4rwp (vitest, critical),
  GHSA-5gmw-xhrv-c9v3 and GHSA-85c8-ppgw-ccpr (tinypool, critical), GHSA-p4f5-76q4-ffq7 (vite, critical) and
  GHSA-67mh-4wv8-2f99 (esbuild, moderate). `npm audit --omit=dev` already reported 0.
- **Root cause:** Vitest 2 brought its own `vite` 5 and `esbuild` 0.21 for running tests, plus `vite-node` and
  `tinypool`; those old copies are what the advisories hit. The app's own `vite` (6.4.6, which builds the shipped UI)
  and its `esbuild` (0.25.12) are outside every advisory range. Found with `npm ls vite esbuild` and `npm audit --json`.
  Nothing vulnerable was ever in the installer: these packages only run tests on a developer machine or in CI.
- **Fix:** `aa3e84a`: `vitest` `^2.1.9` -> `^5.1.2` (the current release). Vitest 5 uses the project's own `vite` (it is now a
  peer dependency, `^6.4.0`), and no longer uses `vite-node` or `tinypool`. The lockfile lost 68 package entries,
  gained 4 and changed 9, all inside Vitest's own dependency tree. Top-level `vite`, React and Tauri are unchanged.
  The Node minimum does not move: Vitest 5 needs `^22.12.0 || ^24.0.0`, and jsdom 31 already needed
  `^22.22.2 || ^24.15.0`.
- **Alternatives considered:** `npm audit fix --force` (makes the same major bump, but you do not choose or review
  it); `overrides` that force patched copies of the nested packages under Vitest 2 (Vitest 2 was never tested with
  them, and the advisory for `vitest` itself would stay); Vitest 4.1.12 (fewer breaking changes and outside the
  published ranges, but an older major that will get fixes for a shorter time; not tested).
- **Strengths:** the built UI is byte-identical before and after (same 14 files, same SHA-256), so users get exactly
  the same app; the install is smaller (139 packages instead of 159); one copy of `vite`/`esbuild` instead of two.
- **Weaknesses / trade-offs:** three major versions at once. Vitest 5 clears mock call history before every test
  (`clearMocks: true`); both suites pass with it on and off, so it hides nothing today. `test.each` titles now print
  `$name` strings without quotes (Vitest 5 migration guide), so the 17 `$name` titles in `badge.test.tsx` read
  `… badge for FLAC 16/44.1` (same tests, same count; `after/badge-verbose.log`).
- **Lessons:** read `npm audit --json`, not only the text summary: the text grouped 15 advisories under 6 package
  names and showed some of them only as "depends on vulnerable versions". Upgrade test tools on a schedule; a
  dev-only major that is two versions behind collects advisories even if the app never ships it.
- **Evidence:** `target/cc-runs/vitest-001/before/npm-audit.txt`, `before/npm-audit.json`, `after/npm-audit.txt`,
  `after/npm-audit-omit-dev.txt`, `after/lockfile-diff.txt`, `after/npm-ls-changed.txt`,
  `before|after/dist-sha256.txt`, `after/test-ui.log` (221 passed), `after/test-ui-smoke.log` (24 passed).

## 2026-12-20 - Three LED-meter tests failed under Vitest 5: `vi.spyOn` on a `matchMedia` that jsdom does not have (vitest-001)
- **Symptom:** after the Vitest 5 upgrade, 3 of 221 component tests failed in `player-style.test.tsx`
  (`LedMeter` "lights more segments…", "lights lower segments…", "rests at zero when inactive") with
  `vi.spyOn() can only spy on a function. Received undefined.`
- **Root cause:** jsdom 31 has no `window.matchMedia`. A probe test showed `typeof window.matchMedia === "undefined"`
  under Vitest 5. Vitest 2's spy library (tinyspy 3.0.2) accepted `undefined` as the original value
  (`dist/index.js` line 28: `y("function", e) || y("undefined", e)`), so `vi.spyOn(window, "matchMedia")` quietly
  created the missing function and `mockRestore()` removed it again. Vitest 5 only spies on functions that exist. The
  test comment "jsdom matchMedia defaults to no-match" was wrong: there was never a jsdom `matchMedia`.
- **Fix:** `aa3e84a`: the three tests now install the reduced-motion `matchMedia` with `vi.stubGlobal("matchMedia", vi.fn(...))`,
  and an `afterEach(() => vi.unstubAllGlobals())` in that `describe` removes it. Same mock, same assertions, same
  count. The probe confirmed that `vi.stubGlobal` reaches both the bare `matchMedia` that `LedMeter` calls and
  `window.matchMedia`, and that `unstubAllGlobals` removes it.
- **Alternatives considered:** a default `matchMedia` in `setup.ts` (changes the environment for every component
  test, including code that today takes the "no matchMedia" branch); `Object.defineProperty` by hand (needs its own
  restore code, which `vi.unstubAllGlobals` already provides).
- **Strengths:** uses Vitest's documented API for a global the environment lacks; the cleanup now runs in `afterEach`,
  so a failing assertion can no longer leave the stub behind for the next test (the old `mockRestore()` at the end
  of the test did not run on failure).
- **Weaknesses / trade-offs:** if jsdom adds `matchMedia` later, the stub still overrides it (intended for these tests).
- **Lessons:** a check that the stub matters: changing the stub to `matches: false` made 2 of the 3 tests fail
  (`expected 0 to be greater than 0`); the third ("inactive") passes either way, as it should. A test comment that
  describes the environment is a claim; check it when the environment changes.
- **Evidence:** `target/cc-runs/vitest-001/after/test-ui-first-run-unfixed.log` (the old test file under Vitest 5:
  3 failed, 218 passed), `probe/matchmedia-probe.log`, `after/player-style-green.log` (22 passed),
  `after/player-style-mutation-matches-false.log` (2 failed, as expected), `after/test-ui.log` (221 passed).

## 2026-12-20 - Two small tooling slips during vitest-001 (tooling)
- **Symptom:** (1) `vitest run --clearMocks=false` -> `CACError: Unknown option --clearMocks`. (2) A mutation
  check copied a backup to `after/probe/`, a folder that does not exist; the `&&` chain stopped before anything was
  changed.
- **Root cause:** (1) `clearMocks` is a config option, not a CLI flag; the plan assumed it was. (2) A typo in the
  folder variable.
- **Fix:** (1) throwaway configs in `target/cc-runs/vitest-001/probe/` that `mergeConfig` the repo config with
  `clearMocks: false`; a probe test proved the option took effect (call history 1 instead of 0). (2) re-ran with the
  right folder, then checked that the test file was restored.
- **Lessons:** check `vitest --help` before planning a CLI flag; keep destructive steps behind `&&` so a failed
  backup stops the change.
## 2026-12-20 - Two clean builds of the same commit gave a different lyra.exe and installer (silver-001)
- **Symptom:** OpenSSF `build_repeatable` check: three clean release builds of `f51a02e` gave three different
  `lyra.exe` hashes and three different installer hashes.
- **Root cause:** found by byte diff plus `llvm-readobj`, then by running makensis by hand with one input changed
  at a time. (1) The MSVC linker writes the build time into the PE header and three debug-directory entries, and
  a random PDB GUID: 20 bytes in all. The code itself was identical. (2) NSIS's `File` command stores each packed
  file's last-write time: `lyra.exe` (always new, because Tauri rewrites it just before bundling) and MUI's default
  wizard bitmap from the NSIS toolchain (on CI, the time Tauri unpacked NSIS).
- **Fix:** `/Brepro` for the `lyra` binary in `src-tauri/build.rs` (`87c25ea`); `SetDateSave off` in a Tauri
  installer-hooks file, which Tauri includes before every page and section (`9c44089`). Two clean builds in
  different folders now give identical `lyra.exe` and `setup.exe`.
- **Alternatives considered:** pinning file times (`touch` to `SOURCE_DATE_EPOCH`) before bundling. That needs a
  split `tauri build --no-bundle` + `tauri bundle`, and touching files inside Tauri's NSIS cache. A custom NSIS
  template was rejected: it is a copy of Tauri's 1,000-line template to maintain.
- **Strengths:** two small, documented switches; no code or behaviour change; proven by hashes, not assumed.
- **Weaknesses / trade-offs:** the installed `lyra.exe` now shows the install time as "Date modified" (Lyra never
  reads it). This is shown for one machine and toolchain only.
- **Lessons:** when a by-hand rebuild "doesn't match", check what the real tool does to its inputs. Tauri patches
  `lyra.exe` (`__TAURI_BUNDLE_TYPE_VAR_UNK` -> `_NSS`) before NSIS and restores it after, so `target\release\lyra.exe`
  is not byte-for-byte the file inside the installer. I first compared against the wrong file.
- **Evidence:** `docs/benchmarks/2026-12-20-repeatable-build.md`; `target/cc-runs/silver-001/repro/*/info.txt`.

## 2026-12-20 - Release binaries contained the build user's Cargo folder path 1,492 times (silver-001)
- **Symptom:** `lyra.exe` contained `C:\Users\LENOVO\.cargo\registry\src\…` in 1,490 dependency panic messages and
  `.cargo\git\checkouts\…` twice. A build by another user or on CI embeds a different path, so the bytes differ.
- **Root cause:** rustc records the absolute source path of dependency code for panic locations. Workspace crates
  use relative paths (0 hits), but registry and git dependencies live under `CARGO_HOME`.
- **Fix:** the CI release build (and `tools/repro/build-clean.sh`) sets
  `RUSTFLAGS=--remap-path-prefix=<CARGO_HOME>=/cargo`. Two builds with crates downloaded to two different Cargo
  homes are now identical, and the binary contains 0 `C:\Users` paths.
- **Alternatives considered:** `profile.release.trim-paths` (still unstable in cargo 1.100); a `.cargo/config.toml`
  flag (cannot expand `CARGO_HOME`, which differs per user).
- **Strengths:** removes runner and user paths from released binaries, and it is a prerequisite for anyone to
  rebuild a release byte for byte.
- **Weaknesses / trade-offs:** a panic inside a dependency now shows `/cargo\registry\…` instead of the real
  path. It only covers the CI release build; a local `tauri build` without the flag still embeds the local path.
  The CI step itself was not run in this session (no push).
- **Lessons:** search a binary for the home folder (`C:\Users\`) as part of every release check.
- **Evidence:** `target/cc-runs/silver-001/repro/remap-home1`, `remap-home2`;
  `docs/benchmarks/2026-12-20-repeatable-build.md`.

## 2026-12-20 - The parity render script listed manifests through `cmd /c` (CodeQL alert, silver-001)
- **Symptom:** CodeQL alert `js/shell-command-injection-from-environment` (medium) at
  `tests/parity/p2_render.mjs:60`.
- **Root cause:** to find the newest `golden-*.json`, the script ran `cmd /c dir /b <repo>\tests\parity\manifests\golden-*.json`.
  `cmd /c` parses its arguments as a command line, and the repository path comes from the script's own location,
  so a checkout folder containing `&` or `%VAR%` would be run as a command. Low real risk (a developer-only script),
  but the pattern is wrong. The same script also used `cmd /c echo %NUMBER_OF_PROCESSORS%` for the CPU count.
- **Fix:** new `tests/parity/manifest-lookup.mjs` lists the folder with `fs.readdirSync` and a regex (no child
  process, no shell); the CPU count uses `os.availableParallelism()`. Tests in `tests/parity/manifest-lookup.test.mjs`
  (newest name wins, other files ignored, a folder named `a b & c %PATH% $(x)` works, an empty folder gives a clear
  error instead of `path.join(dir, undefined)`).
- **Alternatives considered:** keep `cmd` with an argument array (still a shell, still parsed); `execFileSync` with
  `shell: false` on `dir` (`dir` is a `cmd` built-in, so it needs the shell anyway).
- **Strengths:** removes the shell entirely; the lookup is now tested; works the same on any OS.
- **Weaknesses / trade-offs:** the full render harness still needs a device and the music corpus, so only the lookup
  and `node --check` were run, not a full render.
- **Lessons:** never use `cmd /c` or a shell to list files in Node; `fs` does it without parsing.
- **Evidence:** `target/cc-runs/silver-001/logs/p2-manifest-red.log`, `p2-manifest-green.log`.

## 2026-12-20 - Two coverage numbers for the same run: llvm-cov counts lines per function, lcov per file (silver-001)
- **Symptom:** for the baseline run, `cargo llvm-cov` reported 17,916 lines while the lcov export of the same run
  had 17,275 (`DA:` lines); 80 of 112 files differed.
- **Root cause:** a wrong assumption that both use one line definition. Reading LLVM's `CoverageReport.cpp` showed
  the summary sums line counts **per function group** (closures and generic instantiations count their lines
  separately), while lcov and `llvm-cov show` use the per-file line view. `tools/coverage/summarize.mjs` re-implements
  the per-file view from the JSON segments (`LineCoverageStats`) and matched the lcov export on all 112 files.
- **Fix:** the summary shows both, labelled: **tool** = the number `cargo llvm-cov` prints, **prod** = the per-file
  view with `#[cfg(test)]` items removed. A self-check fails the script if the per-line view and `lcov.info` disagree.
- **Alternatives considered:** report only the tool number (it counts inline test modules, which are nearly 100%
  covered, so it flatters production code); rebuild the per-function view (needs LLVM's segment builder).
- **Strengths:** the production-only number cannot be inflated by adding inline tests; the self-check proves the
  line view equals LLVM's own.
- **Weaknesses / trade-offs:** two numbers to explain; the `#[cfg(test)]` finder counts braces in a simplified
  Rust lexer (strings, chars and comments handled; raw strings spanning lines are not).
- **Lessons:** check what a coverage number counts before quoting it.
- **Evidence:** `target/cc-runs/silver-001/coverage/baseline/{coverage.json,lcov.info,table.md}`.

## 2026-12-20 - shellcheck reported 37 errors in the release scripts that do not exist in git (silver-001)
- **Symptom:** `shellcheck .github/scripts/*.sh` failed with SC1017 "literal carriage return" on every line.
- **Root cause:** the Windows checkout (`core.autocrlf=true`) writes CRLF to the working tree; git stores LF
  (`git ls-files --eol`: `i/lf w/crlf`), and CI runs the LF version.
- **Fix:** lint LF copies (`tr -d '\r'`): 0 findings. No file change.
- **Lessons:** on this laptop, lint shell scripts from their LF form.
- **Evidence:** `target/cc-runs/silver-001/logs/shellcheck-scripts.log`.

## 2026-12-20 - Two vulnerable Rust crates, and the slskd unpacker did not refuse symbolic links (openssf-001)
- **Symptom:** `cargo audit` reported 9 vulnerabilities: `zip` 2.6.1 (RUSTSEC-2026-0367, -0368, -0369, -0429,
  -0545, -0548) and `serde_json` 1.0.154 (RUSTSEC-2026-0649, -0650, -0659).
- **Root cause:** the lockfile had not been refreshed since these advisories came out. Reading `install.rs` showed
  the real exposure is small: `zip` is only used to unpack the SHA-256-pinned slskd download, and Lyra unpacks it with
  its own loop, not the `ZipArchive::extract` functions most advisories name. But the loop had no rule for symbolic-link
  entries: it wrote them as plain files. That is safe today, yet nothing stopped a future change (or a new zip version)
  from creating a real link that points outside the install folder.
- **Fix:** `zip` 2.6.1 -> 9.10.0 (`b329d26`) and `serde_json` -> 1.0.157 (`e202fba`), each with `cargo update -p <crate>`
  only. `extract` now refuses the whole archive if any entry is a symbolic link. It works in two passes: the first
  checks every entry (safe name, zip-slip guard, no link), and only if all pass does the second write files, so a
  refused archive leaves nothing on disk (a later enable would otherwise trust a leftover `slskd.exe`); the test
  `extract_writes_nothing_when_a_later_entry_is_refused` covers a link and a `../` entry placed after `slskd.exe`
  (it failed before the change). Three tests
  (`extract_rejects_symlink_entry_pointing_outside`, `extract_rejects_absolute_symlink_target`,
  `extract_symlink_then_file_through_it_writes_nothing_outside`) check the disk, not just the error: no link is
  created and nothing appears outside the install folder. The zip-slip guard and its test are unchanged.
- **Alternatives considered:** skip link entries silently (a missing file would then fail later with a confusing
  error); use `ZipArchive::extract` from zip 9, which now confines links (we would depend on the library's rules
  instead of our own one-line check); add `cargo audit` ignores (forbidden for real vulnerabilities).
- **Strengths:** fails closed, small, and proven against the real archive: the pinned `slskd-0.26.2-win-x64.zip`
  has 36 entries and 0 links, and still unpacks.
- **Weaknesses / trade-offs:** if a future slskd release ships a link inside its zip, enabling Soulseek will fail
  until the unpacker learns to handle it. zip 9 adds four small crates to the lockfile (`nix` only on Unix). `cargo
  audit` still prints 11 allowed warnings: 6 unmaintained crates with no fix (`chrono` via `applog` at runtime,
  `paste` at compile time; the rest are Linux-only), 1 unsound (`glib` 0.18.5, RUSTSEC-2024-0429, Linux-only GTK; the
  advisory lists 0.20.0 as patched) and 4 yanked versions. Also, `cargo update -p serde_json` moved
  one build-time lockfile edge: `cssparser-macros` now uses `syn` 2.0.119 instead of 3.0.10, so the message of
  `e202fba` ("no other lockfile change") is inaccurate. The edge was kept (inside the allowed range, build time only,
  all tests pass); no commit was rewritten.
- **Lessons:** run `cargo audit` in every release cycle; when a library is used for untrusted input, write down which
  of its functions we call so an advisory can be triaged in minutes.
- **Evidence:** `target/cc-runs/openssf-001/logs/audit-before.log`, `audit-after.log`, `zip-tdd-red.log`, `m1-red.log`, `m1-green.log`,
  `zip-tests-v9.log`, `slskd-real-asset-check.log`, `unfixed-advisories-tree.log`.

## 2026-12-20 - Clippy had four warnings, so a `-D warnings` CI gate would have failed (openssf-001)
- **Symptom:** `cargo clippy --workspace --locked -- -D warnings` stopped at `lyra-analysis` (`needless_range_loop`).
  Without `-D`, the whole workspace had exactly four warnings.
- **Root cause:** clippy never ran in CI, so new lints (and the newer `manual_is_multiple_of`) built up unnoticed.
- **Fix:** `470c114` fixes the four (`spectral.rs` iterator with the same indices and arithmetic,
  `pollers.rs` `is_multiple_of`, a collapsed `if let` in `soulseek/mod.rs`, a `3..=5` range in `window_aspect.rs`);
  no `#[allow]` was needed. `3666071` adds the clippy step to `release.yml` before the Rust tests.
- **Alternatives considered:** run clippy without `-D warnings` (warnings would keep piling up); allow the lints
  (hides them).
- **Strengths:** every future pull request is checked; the fixes do not touch the audio path.
- **Weaknesses / trade-offs:** CI uses the runner's stable Rust with no pinned toolchain, so a new Rust release can
  add a lint and fail a pull request that changed nothing related.
- **Lessons:** add the linter in CI on day one; a gate is cheapest when the count is zero.
- **Evidence:** `target/cc-runs/openssf-001/logs/before-clippy.log`, `before-clippy-all-warnings.log`, `after-clippy.log`, `cargo-test.log`.

## 2026-12-20 - README and CHANGELOG said things that were no longer true (openssf-001)
- **Symptom:** README said "Current version: **1.0.1**" (the latest release is 1.1.5), named the installer
  `Lyra Turntable_1.0.1_x64-setup.exe` (releases ship `Lyra-Turntable-<version>-x64-setup.exe`), said the installer
  lands in `src-tauri\target\...` (it is the workspace `target\`), and asked for Node 20+ (jsdom needs Node 22.22.2+,
  jsdom declares Node `^22.22.2 || ^24.15.0 || >=26.0.0`, so `npm run test:ui` is expected to fail on 20; that was
  read from the engines field, not run). CHANGELOG had `1.1.1 — unreleased` holding the 1.1.2 UI work, and no sections
  for 1.1.2–1.1.5.
- **Root cause:** releases became automatic (1.1.1 onwards), but the version text was written by hand and nobody
  updated it; the changelog was not part of the release checklist. Found by comparing tags, `git log vA..vB`, and
  `release.yml`.
- **Fix:** `66c19d3`, `f9dd420`: README points to the latest release and CHANGELOG instead of naming a version; the
  other three statements are corrected. CHANGELOG has dated sections for 1.1.1–1.1.5 built from the tag ranges, and an
  undated `## 1.1.6` section that `release-notes.sh` prints.
- **Alternatives considered:** keep a version number in README and bump it in CI (more moving parts for no gain).
- **Strengths:** the README line can no longer go stale; each changelog bullet traces to a commit.
- **Weaknesses / trade-offs:** the changelog is still written by hand, so a merge without a changelog section ships
  release notes with only the pull-request list.
- **Lessons:** never write "current version" in prose; link to the release page.
- **Evidence:** `target/cc-runs/openssf-001/logs/release-ranges.log`, `release-notes-1.1.6.md`, `release-notes-1.1.5.md`,
  `release-notes-1.1.1.md`, `plan-release.log`.

## 2026-12-20 - `plan-release.sh` could not run locally: `jq` missing (openssf-001, tooling)
- **Symptom:** `bash .github/scripts/plan-release.sh` -> `jq: command not found`.
- **Root cause:** the script reads `tauri.conf.json` with `jq`, which GitHub runners have and this laptop did not.
- **Fix:** `winget install jqlang.jq` (1.8.2). Git Bash does not see the new PATH until a new shell, so the run
  prefixed PATH with the WinGet package folder. Result: `changed=true`, `version=1.1.6`.
- **Strengths / weaknesses:** no repo change; the next local run needs a fresh shell or the same PATH prefix.
- **Lessons:** CONTRIBUTING lists the commands contributors run; release scripts may need tools it does not list.
- **Evidence:** `target/cc-runs/openssf-001/logs/plan-release.log`.

## 2026-12-18 - Soulseek filters pushed ~18 times a second (found with the first applog run)
- **Symptom:** After a search, applying a quality filter showed no results (or flickered); the app felt heavy.
- **Root cause:** `app.2026-12-18.log` had 1722 lines `tag=APP_SLSK, id=6, "search filters changed"` in about 90 s,
  with `formats=[]` (no filter chosen), starting before the user touched a chip. `SlskSearch.tsx` pushes the filters to
  Rust in an effect that listed `onToast` as a dependency. `App.tsx` passes `say`, a function created again on every
  render, and App re-renders on every engine position tick while music plays. So every tick re-ran the effect, and each
  run made Rust re-filter and re-emit the whole result (7k-14k files, up to 2000 shipped). Reproduced first with a
  component test: 5 re-renders gave 5 backend calls.
- **Fix:** `src/features/soulseek/SlskSearch.tsx` reads `onToast` through a ref and drops it from the effect
  dependencies. Test `does not re-push filters when only the onToast identity changes` in
  `tests/ui/component/soulseek-filter.test.tsx`.
- **Alternatives considered:** wrap `say` in `useCallback` in `App.tsx` (fixes only this caller; the next unstable
  prop would bring the bug back); debounce the push in Rust (hides the loop instead of removing it).
- **Strengths:** removes the cause for any parent; small; covered by a test that fails without the fix.
- **Weaknesses / trade-offs:** not proven to be the only reason a filter shows zero results. In the same log, a
  filter of `dsf`+`dff` with a minimum bit depth/sample rate also returned nothing; 4244 of 7409 files report no
  bit depth, and the filter drops files with no reported value. That is a separate question, still open.
- **Lessons:** an effect that calls the backend must not depend on callback props; log the call rate of any
  UI-to-backend push.
- **Evidence:** `%APPDATA%\com.hoai.turntable\logs\app.2026-12-18.log`, UI component tests 214+1 pass.

## 2026-12-18 - Window never centred after the startup size fit (permission missing)
- **Symptom:** window resize/centre behaved wrongly; no error anywhere.
- **Root cause:** the first applog run recorded `window.fit_failed ... "window.center not allowed. Permissions
  associated with this command: core:window:allow-center"`. `src/App.tsx` calls `win.center()` after `setSize`, but
  `src-tauri/capabilities/default.json` never granted `core:window:allow-center`. The old code had an empty
  `catch { /* window gone */ }`, which hid the rejection.
- **Fix:** added `core:window:allow-center` to `default.json`; test `window_calls_used_by_the_webview_are_permitted`
  in `src-tauri/tests/applog_ids.rs`. The empty catch now reports through `uiLog`.
- **Alternatives considered:** remove the `center()` call (the window would then stay at the OS-chosen position).
- **Strengths:** one line of config, covered by a test.
- **Weaknesses / trade-offs:** the test checks the file text, not Tauri's real permission check; a new window API
  call still needs a new permission by hand.
- **Lessons:** never swallow a rejected promise silently; report it.
- **Evidence:** log lines `tag=APP_UI, id=1, "window.fit_failed"` at 14:14:07.

## 2026-12-16 - slsk-polish: Soulseek open items after v1.1.0 (R70–R73)
- **Symptom (five open items Hoai flagged on the v1.1.0 Soulseek plugin):**
  1. The Settings → Shared folders picker never listed the user's library roots — it only offered
     "+ Add a folder…", so the user had to re-browse to folders Lyra already knew about.
  2. "Show in Library" on a finished download just opened the Quality **Library** analyzer (which
     shows no individual file), so the user couldn't find the track they'd downloaded.
  3. The default downloads folder was buried in AppData and a chosen folder was forgotten on relaunch.
  4. A succeeded row's **Play** button looked faded/disabled whenever the import event hadn't landed.
  5. "Show more" could grow the results list unbounded again.
- **Root cause:**
  1. `src/features/soulseek/io.ts` hard-coded `libraryRoots: async () => []` with a "no backend
     command yet" TODO — the UI (which already renders roots as unchecked read-only shares) was never
     given any. Lyra also persisted no "library roots": the Quality scan takes `roots` ad-hoc from a
     folder picker and never recorded them.
  2. `onShowInLibrary={() => setActivePanel("library")}` ignored the file path and opened the
     quality analyzer. The download is actually added to the **Default Playlist** (by
     `importDownloadedFile`), so that playlist row is where the file truly is.
  3. `SlskdConfig::with_data_dir` defaulted downloads to `<data>/downloads`, and autostart re-ran
     `enable_inner` with `EnableConfig::default()` every launch, resetting any chosen folder — the
     choice was never persisted.
  4. `SlskDownloads` rendered the Play (and Show-in-Library) buttons with `disabled={!localPath}`; a
     finished row whose `soulseek://import` event hadn't arrived yet showed a greyed, dead button.
  5. `capGroups` caps DOM rows and "Show more" raises the budget — in principle unbounded.
- **Fix (one commit set; files below):**
  1. Added `AppSettings.library_roots`; `quality_scan_library` records its directory roots
     (`settings::add_library_roots`). New Tauri command `soulseek_library_roots` returns those roots ∪
     the parent folders of all playlist track paths (`library::all_playlist_paths`), de-duplicated and
     collapsed so no folder sits next to its own subfolder (`collapse_roots`), filtered to existing
     dirs. `io.ts` now invokes it. The picker still defaults to nothing shared.
  2. "Show in Library" calls a new `showDownloadedInLibrary(path)` in `App.tsx`: navigate to Playlists,
     select the Default Playlist, then an effect selects + scrolls the matching row into view (matched
     by normalized path). "Play" already plays the exact local path (`openPaths([path])`).
  3. `decide_downloads_dir` (pure, unit-tested) resolves the folder: explicit choice wins; otherwise a
     stored choice is kept (an empty old AppData default migrates to `<Music>\Lyra Soulseek`); first
     enable uses the Music default unless the old default already holds files. Persisted in
     `settings.soulseek_downloads_dir`; Music base from `app.path().audio_dir()`, overridable by
     `LYRA_SLSK_MUSIC_DIR` so tests never touch the real Music folder.
  4. `TransferRow` shows a normal primary Play + Show-in-Library when the local path is known, and an
     **"Importing…"** chip (new `S.slskImporting`, `.slsk-dl-importing`) until it is.
  5. Kept the cap (see Weaknesses) — the emitted set is already bounded to the 2000-file backend cap.
- **Alternatives considered:**
  - *Library roots:* deriving roots purely from scanned file paths and collapsing to common ancestors
    — rejected as fuzzy (would surface odd intermediate album folders); persisting the actual scan
    roots the user chose is the faithful "folders the Library scan uses".
  - *Show in Library:* a targeted read-only re-scan into the album library to reveal the album —
    rejected: the Quality Library is a quality analyzer, not a file browser; the Default Playlist is
    where the file genuinely lands, so revealing the playlist row is simpler and truthful.
  - *Windowing:* a hand-rolled fixed-row-height virtual list — rejected as not cheap for a nested,
    heterogeneous (user → folder → file) list with variable content; would risk the approved look.
- **Strengths:** small, well-scoped; new logic (`collapse_roots`, `decide_downloads_dir`,
  `parent_dir_of`) is pure and unit-tested; no change to the bit-perfect audio path; default stays no
  shares and the audio files are never modified. The downloads-dir choice now survives relaunch (a
  latent bug fixed as a side effect).
- **Weaknesses / trade-offs:** `soulseek_library_roots` recomputes on each Settings open (cheap: a
  settings read + one playlist DB walk). Library roots only populate after the user has scanned or has
  playlists (empty otherwise — acceptable, picker still offers Browse). Real windowing was deferred:
  the results DOM is bounded only by the 2000-file emit cap (~≤2600 light rows at the extreme after
  many "Show more"), not a fixed ~150.
- **Lessons:** a UI seam stubbed with a TODO (`libraryRoots: () => []`) can ship looking complete;
  grep for such stubs when auditing a feature. Persisting user choices (downloads dir) must be checked
  against autostart paths that rebuild config from defaults.
- **Evidence:** Rust `cargo test -p turntable soulseek::` (8 passed incl. `collapse_roots_*`,
  `parent_dir_of_*`, `decide_downloads_dir_rules`); `npm run test:ui` 197 passed; e2e
  `soulseek-rows` + `mem-heap` + `soulseek.spec` + new `slsk-polish-shots` green; screenshots in
  `target/cc-runs/slsk-polish/`. Files: `src-tauri/src/{soulseek,settings,quality,library,lib}.rs`,
  `crates/lyra-soulseek` unchanged (config default kept as the migration marker),
  `src/App.tsx`, `src/features/soulseek/{SlskDownloads.tsx,io.ts}`, `src/strings.ts`, `src/styles.css`,
  tests `soulseek.test.tsx` / `install-mocks.ts` / `slsk-polish-shots.spec.ts`.

---

## 2026-12-16 - slsk-ui-3 R67: search FILE rows broke on real data — download button stretched full-width, filename gone, meta wrapped one word per line
- **Symptom:** On a real search ("Devil In Disguise", 923 files) every per-FILE row was broken: the
  filename was missing, the per-file download button stretched to the full row width (a wide pale-pink
  box with the ↓ at its left), the format badge was half-hidden behind it, and the meta wrapped one
  word per line ("128" / "MB ·" / "6:12"). The folder "Download folder" button was also wider than the
  design and its text clipped.
- **Root cause (two CSS faults, found by measuring row geometry in the browser layer):**
  1. **Global rule leak.** slsk-ui-2b (R62/R64, commit d8effb6) rendered the results list as
     `<ol className="slsk-results list">`. The app-wide rule `.list button { width:100%; display:grid;
     grid-template-columns:24px minmax(0,1fr) auto auto; … }` (specificity 0,1,1) then matched **every**
     `<button>` inside the results and OUTRANKED `.slsk-file-dl` / `.slsk-folder-dl` (0,1,0), so the
     download buttons became `width:100%; display:grid`. That is the full-width pink box; the grid's
     first 24px column put the ↓ at the left; the stretched button collapsed `.slsk-file-main` to ~0,
     hiding the name and wrapping the meta one word per line.
  2. **Missing `flex:none` on the folder button.** With the leak removed, `.slsk-folder-dl` still lacked
     `flex:none` (unlike `.slsk-file-dl`), so on a long folder path it shrank below its own text
     (box 95px vs "Download folder · N" at 162px) and clipped its label; `.slsk-folder` then overflowed
     the results by ~55px (`scrollWidth 576 > clientWidth 523`), clipped by `overflow-x:hidden`.
- **Fix** (`src/features/soulseek/SlskSearch.tsx`, `src/styles.css`): drop the `list` class from the
  results `<ol>` (the list styles itself; a comment warns against re-adding it), and add `flex:none` to
  `.slsk-folder-dl`. No markup/class changes needed beyond that.
- **Why the tests missed it:** the old specs only asserted elements EXIST (jsdom has no layout) and used
  tidy 2-file mock data with short names. The leak forces `width:100%` regardless of data, but nothing
  ever measured row geometry. New e2e `tests/ui/e2e/soulseek-rows.spec.ts` feeds REAL-shaped data
  (long Windows paths, bitrate-only MP3s with no bit-depth/rate, missing length, odd extensions, 930
  files) and asserts per row: filename visible and ≥50% of row width, download button ≤40px, meta ≤1
  line, name column never under the button, folder button not shrunk/clipped, and no horizontal overflow.
- **Alternatives considered:** (a) raise `.slsk-file-dl`/`.slsk-folder-dl` specificity to beat
  `.list button` — rejected: papers over the leak, leaves the `list` class as a trap for future buttons.
  (b) Scope the global `.list button` to the real list — larger blast radius across unrelated screens.
- **Strengths:** removes the leak at its source; the results list already fully styles itself so nothing
  is lost; `flex:none` matches the file button and the design's fixed square; row geometry is now tested.
- **Weaknesses / trade-offs:** the global `.list button` rule is still broad — any future element that
  reuses the `list` class on a container with buttons inherits it; the TSX comment is the guard.
- **Lessons:** a utility class carrying descendant rules (`.list button`) is a landmine on a shared
  class name; component DOM must be asserted by GEOMETRY (widths, overlap, overflow), not just presence.
- **Evidence:** `soulseek-rows.spec.ts` row/folder/overflow checks pass; screenshots
  `target/cc-runs/slsk-ui-3/search-real-923.png` (full "↓ Download folder · 6", name line 1, badge+meta
  line 2, 40px square button). `npm run test:ui` 195/195.

## 2026-12-16 - slsk-ui-3 R68: no feedback while searching / when nothing is found (silent blank)
- **Symptom:** From pressing Search until the first results arrived the results area was a silent blank
  (no payload yet → the live counter line, which needs `update`, didn't render, and the results branch
  fell through to `null`). A finished search with 0 files, or filters hiding every file, showed a bare
  "No files matched" with no query echo and no way out; a search error showed a misleading blank.
- **Root cause:** the render ladder ended in `… : !searching ? <card/> : null`, so the
  `searching && no-results-yet` case produced `null`. The submitted query lived only inside `<SearchBar>`
  local state, so no state card could echo it, and there was no error state at all.
- **Fix** (`SlskSearch.tsx`, `strings.ts`, `styles.css`): lift the submitted `query` and a `searchError`
  into the component; rework the ladder so it never yields a blank — `Searching the network…` (spinner +
  query echo, reduced-motion safe via `@media (prefers-reduced-motion:reduce)`) while searching with no
  rows yet; `No results for "<query>"` + a spelling/fewer-words/filters hint when a finished search
  returns 0 files; `No files match these filters` + a **Clear filters** button when `matchCount==0 &&
  fileCount>0`; and a `Search failed` card when the search call throws (not a blank, not a false
  "no results").
- **Alternatives considered:** reuse the top live-counter line only — rejected: it needs a payload, so
  it can't cover the pre-first-result window; a dedicated card is clearer and echoes the query.
- **Strengths:** every search state is now explicit and testable; the query is always echoed; the
  spinner respects reduced-motion.
- **Weaknesses / trade-offs:** one more spinner on screen (bounded, reduced-motion safe).
- **Lessons:** a render ladder must have no `: null` tail on a user-visible region — enumerate every
  state (loading / empty / filtered-empty / error) explicitly.
- **Evidence:** `soulseek.test.tsx` "search feedback states (R68)" (4 states); screenshots
  `searching.png`, `not-found.png`, `filters-hide-all.png` in `target/cc-runs/slsk-ui-3/`.

## 2026-12-16 - slsk-ui-3 R69: search results vanished after switching to Downloads and back
- **Symptom:** Run a search, switch to the Downloads tab, switch back to Search → the results, query and
  filters were gone (a blank Search tab) and the live updates had stopped.
- **Root cause:** `SoulseekPanel` rendered the Search tab as `{tab === "search" && <SlskSearch/>}`, so
  leaving Search **unmounted** it — destroying its state (results, query, filters, search id) and
  tearing down its `soulseek://search/{id}` subscription, so live updates stopped too.
- **Fix** (`SoulseekPanel.tsx`, `styles.css`): keep the Search tab MOUNTED across tab switches, hidden
  with `[hidden]` (a new `.slsk-tabpane` whose `display:flex` is overridden to `display:none` when
  hidden) instead of unmounting it. Its state, scroll position and live subscription survive, so the
  live stream keeps flowing while the user is on Downloads and the same results/query/filters are there
  on return. Downloads/Settings stay mount-on-demand (they read their state from the panel).
- **Alternatives considered:** lift all search state into `SoulseekPanel` or a store — more invasive,
  would churn the existing `SlskSearch`-level component tests, and keeping the single capped snapshot
  mounted achieves the same guarantee with far less risk. Memory impact is one hidden ≤120-row list with
  one capped `update` snapshot — negligible against the mem-001/002 churn budget (cap+coalesce unchanged).
- **Strengths:** minimal, local change; preserves scroll position for free; live updates never pause.
- **Weaknesses / trade-offs:** the hidden list re-renders on coalesced updates while off-tab (≤4/s,
  ≤120 rows — cheap) and stays in the DOM.
- **Lessons:** unmounting a tab that owns a live subscription silently drops both its state and its event
  stream; hide (don't unmount) tabs whose work must continue.
- **Evidence:** `soulseek.test.tsx` "keeps the results, query and filters after switching to Downloads
  and back (R69)" (asserts same rows/query/filter, no re-search, and a post-switch live emit still
  updates); e2e `soulseek-rows.spec.ts` "results kept after Search → Downloads → Search"; screenshot
  `kept-after-tab-switch.png`.

## 2026-12-16 - mem-002: quality chips filtered only the shipped 2000 files, so FLAC-on could show nothing on a broad query (R66)
- **Symptom:** A broad query like "taylor" returns ~15.6k files, mostly MP3. mem-001 caps each
  `soulseek://search/{id}` emit at 2000 files to bound renderer memory, and since R63 the quality
  chips (FLAC / DSD / Lossless / ≥ bit-depth / ≥ sample-rate) filtered **only in the UI**, on the
  already-shipped 2000. If none of the first 2000 files were FLAC, turning FLAC **on** showed nothing
  (or very little) even though slskd held many FLAC files further down the result — breaking R63.
- **Root cause:** filter-after-cap. The backend grouped slskd's full result, capped to 2000, emitted;
  the UI then filtered that 2000-file prefix. The cap is relevance/response-ordered, so a format that
  clusters past file 2000 was invisible to the chips. The chips had no way to reach the full set.
- **Fix** (`crates/lyra-soulseek/src/models.rs`, `src-tauri/src/soulseek.rs`, `src-tauri/src/lib.rs`,
  `src/features/soulseek/{types,io,filter}.ts`, `SlskSearch.tsx`, `strings.ts`):
  1. **Filter before cap, in Rust.** The poller now groups the **full, unfiltered** result and caches
     it on a per-search `SearchHandle`; each emit applies the active filters to that whole set
     (`filter_result_groups`) **then** caps at 2000. The emit carries a new `matchCount` = files
     matching the filters across the WHOLE set, so the UI can say "showing N of `matchCount` matching
     files — refine your search".
  2. **New command `soulseek_set_search_filters({ id, filters })`.** The chips call it; it stores the
     filters for that search and **re-emits immediately from the poller's cached full result** — no new
     network search. Un-toggling restores. The predicate mirrors `filter.ts` exactly
     (`SearchFilters::matches_result`); the UI's own `filterGroups` stays as a harmless instant second
     pass while the backend re-emit round-trips, but the counts now come from Rust.
  3. The search subscription is **kept open after `finished`** so a chip toggle on a completed search
     still receives the re-filtered re-emit.
- **Alternatives considered:** (a) raise/remove the emit cap when a filter is active — rejected: that
  reopens the mem-001 renderer blow-up (a 15.6k-FLAC result would ship ~5 MB/emit again). (b) Ask
  slskd to filter server-side — it has no format/quality filter for an existing search. (c) Keep all
  files in the renderer and filter there — the whole point of mem-001 is to NOT ship them.
- **Strengths:** correct results for any format regardless of where it sits in the result; memory stays
  bounded (the emit is still ≤ 2000 files / < 1 MB); one Rust predicate is the source of truth for both
  counts and filtering; no re-search, so toggling is instant and costs slskd nothing.
- **Weaknesses / trade-offs:** the Rust process now holds the full grouped result per live search
  (~4 MB for 15.6k files) so a toggle can re-filter it — native memory, not the renderer, and freed when
  the plugin is disabled. During active streaming `matchCount` can briefly lag the capped set (coalesce
  keys on the emitted content, not the true total, to preserve the mem-001 win); the terminal emit always
  carries the true `matchCount`.
- **Lessons:** a render/emit cap must sit **after** every semantic filter, never before — otherwise the
  cap silently decides what the filter can even see.
- **Evidence:** Rust `lyra-soulseek models::tests` (predicate + 15.6k mostly-MP3 with 300 trailing FLAC →
  FLAC-on keeps exactly 300); `cargo test -p turntable --lib soulseek::`; component
  `soulseek.test.tsx` "toggling a chip calls soulseek_set_search_filters and shows the matching total";
  `npm run test:ui` (190 green); mem-heap spec green; real-exe re-measure
  `docs/benchmarks/2026-12-16-mem-002-filter-before-cap.md` (peak renderer ≤ ~250 MB incl. FLAC-toggle churn).

## 2026-12-16 - mem-001: WebView2 renderer reached ~966 MB after a 15.6k-file Soulseek search (R65)
- **Symptom:** In Hoai's Task Manager on the installed build, after a live Soulseek search of ~15.6k
  files, the **WebView2: Lyra Turntable** renderer process used **966 MB** (group total 1,445 MB). A
  music player's renderer should idle ~100–250 MB.
- **Root cause (how found — measured, not guessed):** Built a real-exe memory harness
  (`tools/mem/measure-real.mjs`): launch the release exe over CDP with a throwaway profile, stream a
  synthetic 15 600-file result over the **real** `soulseek://search/{id}` IPC path (a test-only hook,
  `LYRA_E2E` + `LYRA_SLSK_MEMTEST_FILES`, no network/slskd/creds), and sample each WebView2 process's
  working set by walking the launched PID's descendant tree. Uncapped, 10 rapid searches peaked at
  **983 MB** renderer with a **694 MB** pre-GC JS heap — reproducing the symptom. Forcing a GC
  collapsed the renderer to ~130 MB and the heap to ~11 MB, and DOM nodes/listeners returned to
  baseline, so it is **not a leak**: it is transient GC pressure. The Rust poller re-emits the ENTIRE
  grouped result (~5.3 MB of JSON for 15.6k files) on every 1 s poll for ~25 s; under that rapid
  stream V8 parses each payload faster than it collects the previous one, so the heap — and the OS
  working set that tracks it — balloons toward 1 GB before a GC runs. The list only renders a ~120-row
  window, so ~99 % of every payload was shipped, parsed and discarded.
- **Fix** (`src-tauri/src/soulseek.rs`; frontend hint in `SlskSearch.tsx` / `types.ts` / `strings.ts`):
  1. **Cap the emitted file count** to `EMIT_FILE_CAP = 2000` (`cap_groups`), dropping each emit from
     ~5.3 MB to ~0.5 MB. `response_count`/`file_count` still carry slskd's true totals; a new
     `truncated` flag shows a "showing the first N — refine your search" hint.
  2. **Coalesce unchanged capped emits**, keyed on the *emitted* content `(kept, groups.len())` not the
     true file_count — once the capped prefix is full the shipped payload is identical even as slskd's
     total climbs, so the poller stops re-shipping it every second (terminal emit still carries the
     true total).
  Result (same binary, `LYRA_SLSK_EMIT_CAP` toggles the cap): single-search peak **208 → 118 MB
  (−43 %)**, 10-search peak **983 → 236 MB (−76 %)**, 10-search pre-GC heap **694 → 36 MB**.
- **Alternatives considered:** (a) server-side filtering in Rust before grouping — the pipeline
  supports it, but the UI chose client-side chips for instant/reversible toggling, which needs the
  full set; capping is orthogonal and keeps that UX. (b) Forcing `window.gc()` / smaller V8 heap
  limits — treats the symptom, not the 99 %-wasted payload, and isn't reliably available. (c) Virtual
  scrolling — already have row-capping; it doesn't reduce the IPC payload, which is the actual driver.
  (d) Delta/patch emission (only new groups) — more correct but much more complex for marginal gain
  over cap+coalesce. (e) Lower cap (1000) — slightly less memory but less to scroll/filter; 2000 chosen.
- **Strengths:** fixes the root (payload size + emit frequency), not the symptom; true totals stay
  honest; no new deps; one binary proves before/after via an env toggle; guarded by a deterministic
  heap test + Rust unit tests; the coalesce also saves CPU/IPC on every long search.
- **Weaknesses / trade-offs:** client-side quality filters now operate on the first 2000 files, so a
  rare format beyond the cap for a very broad query won't be filterable until the user narrows the
  search (the hint tells them to). 10 instant back-to-back searches still briefly peak ~236 MB
  (post-GC ~120 MB). GPU/browser WebView2 processes are unchanged (runtime overhead, not payload).
- **Lessons:** measure the right process — the JS heap looked tiny (15 MB) while the native WebView2
  working set was the problem; a forced GC hides a transient-pressure bug, so sample the natural
  (un-GC'd) peak. Never ship a firehose to a UI that renders a window of it: bound the payload at the
  source, and make the "live counter" cheap enough to update without re-shipping the list.
- **Evidence:** `docs/benchmarks/2026-12-16-mem-001-renderer.md` (before/after tables + raw JSON in
  `target/cc-runs/mem-001/`); `tests/ui/e2e/mem-heap.spec.ts` green (accum 3.4 %, released 56 %);
  `cargo test -p turntable --lib soulseek::` green (incl. `cap_groups_*`, `capped_prefix_is_stable_*`);
  `npm run test:ui` green (189 tests). Commit: see run report `docs/runs/mem-001-report.md`.

## 2026-12-16 - slsk-ui-2b: four live-use bugs in the installed Soulseek build (R61–R64)
- **Symptom:** Hoai, using the installed app: (R61) quitting and reopening Lyra showed the Soulseek
  first-run setup again even though her username/password were saved; (R62) typing in the search
  field felt laggy; (R63) with the FLAC chip on, the result list still showed MP3 (and a `.cbr`)
  files; (R64) scrolling the results was very slow and a horizontal scrollbar (native grey) appeared.
- **Root cause (how found, by reading the code path):**
  - **R61:** the plugin's enabled state was in-memory only (`enabled = supervisor.is_some()`); nothing
    was persisted and nothing restarted slskd at launch. The setup gate was
    `needsSetup = !enabled || !hasCredentials`, so a relaunch (always `enabled:false` until the user
    re-enables) dropped back into setup even though the credentials were in Credential Manager.
  - **R62/R64 (same area):** the whole result list re-rendered on every keystroke because `query`
    lived in `SlskSearch` right above the results `<ol>`, and 15 633 un-memoised `FileRow`s were
    mounted at once (no windowing). Each keystroke re-rendered all of them; scrolling pushed the
    same huge DOM. The native scrollbar + a non-truncating username/path row caused the horizontal
    scrollbar.
  - **R63:** the quality chips were only applied **at search-start** (passed to the backend, which
    filters once), so toggling FLAC *after* results arrived did nothing — and slskd itself does not
    filter by format, so the backend filter only ran on whatever chips were set when Search was hit.
- **Fix:**
  - **R61:** persist the choice in `settings.json` (`soulseekEnabled`, via the settings store);
    `soulseek_enable`/`soulseek_disable` write it; a background `soulseek::autostart(app)` starts
    slskd at launch when it was ON and credentials exist (async — never blocks opening). The gate is
    now `needsSetup = !hasCredentials`, so stored creds always land on the tabs; off+creds shows the
    tabs with the header "Off" toggle and the Search "Start it" CTA. Added `username` to
    `soulseek_status` so the Settings → Account row shows it (password never surfaced).
  - **R62:** the text input is isolated in a memoised `SearchBar` with LOCAL state; a search only runs
    on Enter/button, so typing never re-renders the results list or any sibling (deck/VU/playlist).
  - **R63:** filtering moved to the UI (`filter.ts` `filterGroups`/`fileMatches`), applied in a
    `useMemo` over the raw results — toggling a chip re-filters instantly (no re-search) and runs on
    every live update; the backend search is now unfiltered so un-toggling restores hidden files. A
    "N of M files match" line reports the counts.
  - **R64:** results are capped to a small window of rows (`capGroups` + "Show more"), so a 15 750-file
    mock renders < 200 DOM rows; live updates are coalesced (leading-edge throttle, ≤4/s); names/paths
    truncate with ellipsis + tooltip and the list uses the app's thin themed scrollbar with
    `overflow-x: hidden`.
- **Alternatives considered:** full windowed virtualization (`@tanstack/react-virtual` or a
  hand-rolled fixed-height virtualizer) instead of cap + Show-more — rejected for now to avoid a new
  dep / absolute-positioning layout churn against the approved design; cap+coalesce already brings the
  DOM under 200 rows and makes typing/scroll responsive (the task explicitly allows "cap the initial
  render … with Show more"). Keeping backend chip filtering too — rejected because it makes a chip
  un-toggle unable to restore files the backend already dropped.
- **Strengths:** typing is isolated from the heavy list (structurally, not just memoised); chips are
  instant and reversible; the DOM is bounded regardless of result size; credentials survive relaunch
  and the app auto-connects without blocking launch; all paths are covered by targeted tests.
- **Weaknesses / trade-offs:** cap+Show-more means a user who wants to see *all* 15k rows clicks
  "Show more" repeatedly (by design — nobody scrolls 15k rows, and each click only adds a small
  window). Autostart will trigger slskd's one-time download if it was somehow uninstalled. Virtual
  scrolling remains a possible future upgrade if deep paging is ever needed.
- **Lessons:** keep high-frequency / per-keystroke state as LOW in the tree as possible, and never
  render an unbounded list; put user-facing filters where they can re-run on cached data, not only at
  fetch time; persist on/off intent next to the data it governs (settings.json), not in volatile
  process state.
- **Evidence:** `npm run test:ui` green (188 tests incl. 13 new filter/perf + updated gating tests);
  `cargo test -p turntable --lib` green (58, incl. `soulseek_enabled_defaults_false_and_round_trips`);
  Soulseek browser spec green (layout + no-horizontal-scroll at 948×760 and small work area);
  screenshots in `target/cc-runs/slsk-ui-2b/` (reopen-on-tabs, reopen-on-connected, reopen-off-turnon).

## 2026-12-16 - slsk-ui: `tauri::State` is not `Copy`, and the dock count test assumed 8 features
- **Symptom:** two slips while building the Soulseek UI. (1) `cargo test -p turntable` failed to
  compile: `Ok(soulseek_status(*state))` — "move occurs because `*state` has type
  `tauri::State<..>`, which does not implement `Copy`". (2) After adding the Soulseek dock button,
  `feature-menu.test.tsx` failed: it hard-asserted exactly 8 dock entries.
- **Root cause (how found):** (1) I refactored `soulseek_enable` to call a private `enable_inner(…,
  state: &State, …)` and tried to pass the borrowed state by value with `*state`; `State` is a
  borrow wrapper that is `Clone` but not `Copy`, so a deref-move is rejected (rustc E0507). (2) The
  dock test (`toHaveLength(8)` + a fixed LABELS array) codified the old feature count; adding a 9th
  entry (Soulseek) is a deliberate change, so the test had to move with it.
- **Fix:** (1) `soulseek_status(state.clone())` (src-tauri/src/soulseek.rs). (2) updated
  `feature-menu.test.tsx` LABELS + count to 9 incl. "Soulseek", and added a dock-fits check to the
  new browser layout spec so 9 buttons are proven to still fit 948×760 without clipping.
- **Alternatives considered:** (1) keep `state: State` by value through `enable_inner` — but it is
  used after the install/spawn steps, and threading the owned wrapper is noisier than one cheap
  `.clone()` of a borrow handle. (2) make the dock test count `FEATURES.length` instead of a literal
  — considered, but an explicit number is a better regression tripwire for an accidental add/remove.
- **Strengths:** both fixes are tiny and the intent is now encoded in tests (the layout spec proves
  the dock still fits with the extra button).
- **Weaknesses / trade-offs:** the literal "9" in the test must be bumped the next time a dock entry
  is added — intentional friction.
- **Lessons:** `tauri::State` is a borrow handle — pass `&State` or `.clone()` it, never deref-move.
  When a feature adds a menu/dock entry, the count assertions are expected churn, not a red flag.
- **Evidence:** `cargo test -p turntable --lib soulseek` green (2 tests); `npm run test:ui` green
  (173 tests incl. the updated feature-menu + 22 new Soulseek tests).

## 2026-12-16 - p9-soulseek: slskd refuses download/incomplete dirs with '..' in the path
- **Symptom:** the real-slskd smoke test spawned slskd (a pid was assigned) but the REST API never
  answered; `wait_ready` timed out after ~40 s with "error sending request … /api/v0/application".
- **Root cause (how found):** read slskd's own captured log (`target/soulseek-tmp/data/slskd/slskd.log`),
  which said: *"The Incomplete/Downloads field contains one or more unsafe path traversal segments
  ('.' or '..')"*. slskd validates its configured directories and refuses any path containing a `.`/`..`
  segment, then exits before binding the web server. The smoke test built its data dir with
  `manifest.join("..").join("..")`, which embeds literal `..` segments in the generated YAML.
- **Fix (`crates/lyra-soulseek/tests/smoke_real.rs`):** build the tmp root with `Path::parent()` twice
  (`crates/lyra-soulseek` → repo root) so the path has no `..` segments. The smoke test then booted
  slskd, got `server.state="None"` + `version="0.26.2.0"` on loopback, and stopped it cleanly.
- **Alternatives considered:** `std::fs::canonicalize` — works but returns a `\\?\` UNC-prefixed path on
  Windows that slskd may also dislike, and needs the path to already exist. Using `parent()` is simpler
  and keeps a plain drive path. Rejected canonicalize.
- **Strengths:** the fix is a clean absolute path; the insight (slskd rejects `..`) is now documented, and
  production's data dir comes from `settings::config_dir` (an absolute, `..`-free app-config path), so the
  real app is unaffected.
- **Weaknesses / trade-offs:** if a user ever points `LYRA_CONFIG_DIR` (test override) at a relative path
  containing `..`, slskd would reject it the same way. Not a production path; noted for the frontend/test
  harness. A future hardening could normalise the data dir in the Tauri `data_dir()` helper.
- **Lessons:** a sidecar validates its own inputs — when it dies silently, read ITS log first (we capture
  it, redacted) instead of guessing. Don't feed `..` paths to external tools even when the OS would resolve them.
- **Evidence:** `crates/lyra-soulseek/tests/smoke_real.rs` passing with `--ignored` (slskd 0.26.2 booted on
  127.0.0.1:5030, answered, stopped); log excerpt above.

## 2026-12-16 - p9-soulseek: config "no secrets" test tripped on the word "password" in a comment
- **Symptom:** `config::tests::yaml_has_loopback_and_no_secrets` failed: `assert!(!yaml.contains("password"))`.
- **Root cause:** the generated YAML's explanatory comments contained the lowercase word "password"
  ("Username/password come from …", "Secrets (Soulseek username/password …)"). The test is a tripwire that
  the config never contains that string at all — a deliberately strict guard — so the comment wording tripped it.
- **Fix (`crates/lyra-soulseek/src/config.rs`):** reworded the comments to "Soulseek login" and
  "SLSKD_SLSK_PASSWORD" (uppercase env-var name), so the file never contains the literal lowercase "password".
  Kept the strict test.
- **Alternatives considered:** relax the test to only check for secret *values*. Rejected — the strict
  "the config file never contains the string 'password'" guard is cheap and catches accidental secret writes.
- **Strengths:** strong, simple invariant on the generated config; still readable comments.
- **Weaknesses / trade-offs:** the guard is string-based, so a future comment reintroducing the word would
  trip it again (by design).
- **Lessons:** when a test asserts a string is absent, keep that string out of comments too.
- **Evidence:** `cargo test -p lyra-soulseek config::` green.
## 2026-12-16 - ux-008: feature panels stopped short of the window edge (big empty right band) + menu style removed
- **Symptom (Hoai, 948×760, bottom dock, two screenshots):** on the **Playlist** screen the right
  panel runs to ~10–20 px of the window's right edge (correct). On **Settings** the panel stopped
  ~190 px short of the right edge, leaving a wide empty cream band; the same applied to EQ, Crossfeed,
  ReplayGain, Signal path, Quality and Library. Separately, the "MENU STYLE" chooser (Header icon bar
  / Bottom dock / Side rail) was still in Settings → Appearance even though only the bottom dock is wanted.
- **Root cause (how found):** measured the real render in the browser layer (Playwright). The main
  playlist shell grid is `560px 24px minmax(0,1fr)` — the card column is a `1fr` track that fills the
  stage to its inner right edge (card right = 919 px, 29 px from the 948 window: 16 px stage margin +
  the stage's own right padding at the fit scale). But the FEATURE shell was `560px 24px 428px` — a
  FIXED 428 px third track. With the stage the same width in both modes, the fixed 428 panel left the
  grid's spare width (~130 logical px → ~100 rendered + the stage padding ≈ the "190 px" Hoai saw)
  empty on the right. The playlist card never had this because it was already `1fr`.
- **Fix (`src/styles.css`, `src/App.tsx`, `src/settings/SettingsPanel.tsx`, `src/appearance.ts`, `src/menu/FeatureMenu.tsx`, `src/strings.ts`):**
  * Part 2 (the empty band): `.shell.feature` grid third track `428px` → `minmax(0, 1fr)`, IDENTICAL to
    the playlist shell. Every feature panel now fills the exact same column — same left edge (484),
    same right edge (919), same tight margin — and its content reflows wider (EQ faders spread, Settings
    rows widen). The EQ overlay already used `560px 1fr`, so it was aligned already. Measured after the
    fix: Settings/Crossfeed/ReplayGain/Signal path/Quality/Library/EQ all right-edge 919 = the playlist.
  * Part 1 (menu fixed to the bottom dock): removed the "MENU STYLE" control from Settings; dropped
    `menu` from the `Appearance` type, defaults and load/save; `FeatureMenu` no longer takes a `style`
    prop and always renders the dock; App always uses `menu-m2` (removed the M1/M3 render branches,
    `menuCompact`, and the `menu` arg to `stageSize`); deleted the M1 header-bar and M3 side-rail CSS,
    the `menu-m3` shell/eq insets and the strings. The legacy `tt.menuStyle` localStorage key is simply
    ignored now, so a saved `m1`/`m3` loads as the bottom dock with no error.
  * Kept `stageSize` reserving the (now notional) `railW` width and the dock height, so the deck, the
    fit scale and the ~16 px stage margins are byte-identical to ux-007 — only the panel grew.
- **Alternatives considered:**
  * Drop `railW` from `stageSize` now that only M2 exists → would narrow the stage, raise the fit scale
    and MOVE/enlarge the deck. Rejected: the task requires the deck not to move. Folding `railW` into the
    `1fr` panel keeps the deck fixed and simply widens the panel — exactly the ask.
  * Hard-assert the panel sits 10–20 px from the window edge (the task's wording). Rejected as a literal
    test bound: the accepted-correct playlist card itself sits ~29 px in (16 px stage margin + stage
    padding × fit scale), so [10,20] would fail on correct geometry. The new check instead asserts the
    panel lines up with the playlist card within 2 px AND is within a tight margin (≤32 px, ≥8 px) — the
    "10–20 px" was Hoai's eyeball estimate of the 16 px stage margin.
- **Strengths:** one-line CSS change fixes every panel at once (they all share `.shell.feature`), with a
  measured, alignment-based regression test that can't drift. Menu removal deletes a lot of dead M1/M3
  code/CSS and a migration path, and the old saved value degrades gracefully.
- **Weaknesses / trade-offs:** `railW` is now a "notional" constant kept only to preserve geometry — a
  little odd, but documented; removing it later means re-tuning the deck scale. The default menu changed
  (m1→m2), so the `visual-regression` baselines (`main-*`, `eq-panel`) are now stale and need a reviewed
  refresh (not part of this targeted run; the new ux-008 screenshots are the evidence).
- **Lessons:** when two sibling layouts "should match," make them the SAME grid rather than two hand-set
  widths — the fixed 428 drifted from the `1fr` playlist the moment the stage width changed in ux-007.
- **Evidence:** `target/cc-runs/ux-008/panel-{settings,eq,signalpath,library}-948x760.png`;
  `npm run test:ui` (151 pass), `test:responsive` + `proportional` (new "panels fill the playlist
  column" + relative-geometry, all pass). Commits in the ux-008 series.

---

## 2026-12-16 - ux-008 tooling: responsive EQ opener stale after ui-007 removed the deck EQ key
- **Symptom:** `responsive.spec.ts` timed out clicking `getByRole("button", { name: /open the equalizer/i })`.
- **Root cause:** ui-007 (design-006) removed the deck's EQ key; the EQ is now opened from the feature
  menu. The `eqButtonTitle` string ("Open the equalizer") is no longer rendered on any live control, so
  the locator matched nothing. The spec was never updated when ui-007 merged.
- **Fix:** open the EQ via the feature-menu Equalizer button (`getByRole("button", { name: /^Equalizer/ })`).
- **Strengths/Weaknesses:** trivial, correct locator; no weakness. **Lessons:** when a control is removed,
  grep the e2e specs for its old accessible name.
- **Evidence:** `responsive.spec.ts` EQ section passes (18/18 in that file).

---

## 2026-12-16 - ux-007: fixed window too wide — ~150px empty side bands
- **Symptom (Hoai, installed ux-006 build, screenshot, M3 rail, Windows ~150%):** the composition
  was ~885 logical px wide (rail → right panel edge) but the window was 1180 wide, so there were
  empty cream bands of ~150 logical px on the left and right. Top/bottom were already tight (~10–15 px).
- **Root cause (how found):** measured the real render with a Playwright script (`target/cc-runs/ux-007/measure.mjs`).
  The stage (the fixed composition) is scaled to fit the window height — the fit is height-limited —
  so at 1180×760 the composition rendered ~916 px wide (M3), leaving (1180−916)/2 = 132 px each side.
  The window width (1180) was just never tightened to the composition after the fixed-size switch (ux-006).
  A second finding: the three menu styles render at DIFFERENT widths (M2's bottom dock makes its stage
  taller → smaller fit scale → ~100 px narrower than M3's rail), so one window could not wrap all three
  with equal margins without more than just a width change.
- **Fix (`src/App.tsx`, `src/styles.css`, `src-tauri/tauri.conf.json`):**
  * Window 1180×760 → **948×760** (`DEFW`), so `window = composition(916) + 16 px` each side.
  * Made every menu style's canvas RENDER at the same width by keeping the ratio `stageW/stageH` equal
    across styles (the height-limited render width is then menu-independent): the base width always
    reserves the M3 rail band, and M2 (taller for its dock) gets its width scaled up by the same factor.
    The playlist/feature column is now a `1fr` grid track that absorbs the spare width ("let the right
    panel take the few spare px"), so NO deck/panel proportion changes and every deck scale is exactly
    ux-006's. Result: M1/M2/M3 × open all wrap at 16 px.
  * Drawer **collapsed** stays a centred deck-focus view (symmetric breathing room, R8) — a deck-only
    canvas can only be centred or left with a dead slot, and centred reads as intentional.
  * M1 header menu is **icon-only at the fixed size** (`menuCompact` threshold 960): eight LABELLED
    buttons + File + the window controls want ~1000 px and don't fit in 948 (labels pushed the window
    controls off-screen). Icons keep tooltips + the 1–7 keys. Labels would only fit on a ≥~1120 window.
  * Recomputed the small-work-area shrink for 948:760; SIZE_MATRIX fixed 948×760 + small 820×658.
- **Alternatives considered:**
  * *Squeeze M2 to the same height as M1/M3 (so no extra width needed):* measured — the M2 EQ view then
    clips (dock + status strip + deck stack don't fit in the shorter height). Rejected.
  * *One uniform envelope (reserve both bands in every style):* gives M1/M3 a ~48 px empty dock band at
    the bottom, breaking the "tight top/bottom" Hoai liked. Rejected.
  * *Keep collapsed tight (deck left, card slot empty):* a large dead slot on one side (ugly, R8). Rejected.
  * *Keep M1 labels by shrinking font/padding:* only "barely" fits at 948 and is fragile per-font. Rejected
    in favour of icon-only.
- **Strengths:** the reported empty bands are gone (16 px, like top/bottom) in every open state and menu
  style; decks/panels are untouched (byte-identical scales); the collapsed deck-focus view is cleaner than
  before; one deterministic formula (`stageW/stageH` constant) makes margins menu-independent and testable.
- **Weaknesses / trade-offs:** (1) M1 is icon-only at the fixed size (labels only ≥~1120) — a change to the
  default menu's look, flagged for Hoai. (2) The collapsed deck-focus view has large (but symmetric) side
  margins — intentional breathing room, not the tight 16 px; the new margin invariant exempts only that
  state. (3) The real-exe (CDP) layer could not be run here (WebView2 remote-debugging refused — no usable
  desktop session), so the installer (rebuilt per the controller's 00:47 scope) is NOT verified in the real
  window — a real-window check is still owed.
- **Follow-up slip (sr-only labels):** hiding the M1 compact label with `display:none` dropped each button's
  accessible name from "Settings" to its tooltip "Settings (7)", so the browser layout tests' `getByRole(name
  exact)` clicks timed out (6 M1 panel tests). Fixed by hiding the label **sr-only** (clip, like the M3 rail)
  so the name is preserved for screen readers and tests; visually identical. Commit `8720fcd`. Lesson:
  icon-only ≠ nameless — keep the text for a11y, hide it visually.
- **Lessons:** measure the real render before changing geometry (the "885 vs 1180" was exactly the
  height-limited fit); when styles have different chrome footprints, equalise the *rendered* width via a
  shared ratio instead of distorting content; a tighter window has knock-on effects on window-level chrome
  (the M1 header bar) that the scaled stage hides.
- **Evidence:** `target/cc-runs/ux-007/measure.mjs` output (all six states 916 px / 16 px margins);
  `tests/ui/e2e/proportional.spec.ts` (30 passed incl. the new `tightSideMargins`); regenerated baselines +
  contact sheets; screenshots in `target/cc-runs/ux-007/shots/`.

## 2026-12-15 - ux-006 #1c: Pause/resume took 2-3 s to take effect
- **Symptom (Hoai, real app, 20:24):** pressing Pause kept audio playing for ~2-3 s before it
  stopped; Resume had the same ~2-3 s delay before sound returned. Speakers (Senary Audio), WASAPI
  shared, EQ + RG on.
- **Root cause (how found):** reading `crates/lyra-engine/src/worker.rs` — `WorkerCmd::Pause` only set
  `self.playing = false`, which stops the worker *refilling* the ring. But the decode-side ring is
  sized to ~2 s (`two_sec = bytes_per_frame × device_rate × 2` in `wasapi_backend::setup_stream`) and the
  render/feeder thread keeps draining it to the device after pause. So up to ~2 s of already-decoded
  audio plays on. Pause never told the OUTPUT to stop — it just stopped the producer. Compared with
  foobar2000: its WASAPI output calls `IAudioClient::Stop()` on pause (near-instant, short fade) and
  `Start()` on resume; `Stop` freezes the stream clock + buffers so resume is seamless and the position
  is exact.
- **Fix:** make Pause actually stop the WASAPI client, better than the drain-the-ring behaviour.
  * `SharedStats.paused` (atomic) + `OutputHandle::set_paused` + `AudioSink::set_paused` (no-op for the
    offline/mock sinks); the worker calls it on `WorkerCmd::Pause`/`Resume` immediately (low latency) and
    re-asserts it each tick (`update_active`) so a device re-opened while paused comes up frozen. A new
    `Worker.paused` flag keeps "paused" distinct from "stopped" (stopped still clocks silence, ADR-017).
  * In the render loop (`wasapi_backend::run_loop`): on the transition to paused, fade the last ~12 ms to
    zero (click-free, `render_ramp` + `apply_fade`/`scale_sample`, per container format S16/S24/S32/F32),
    call `stop_stream()`, then idle (short poll, still servicing flushes for a seek-while-paused) until
    resumed; on resume `start_stream()` + fade back in. `Stop` freezes `frames_played`, so the shown
    position is preserved exactly and resume continues from where the listener heard pause.
  * The fade touches samples ONLY on the pause/resume transition — steady-state playback is untouched, so
    bit-perfect (no DSP) is unchanged. Files: `crates/lyra-output/src/{stats,handle,wasapi_backend}.rs`,
    `crates/lyra-engine/src/{sink,worker}.rs`.
- **Alternatives considered:** (1) flush the ring + rewind the decode position on pause (the task's "or")
  — rejected: `Stop()` already freezes the buffers, so no flush/rewind/re-decode is needed and the
  position is exact for free. (2) make the ring tiny so the drain is short — rejected: a small ring
  causes underruns under CPU load (the whole point of the ~2 s cushion). (3) stop on `Pause` AND `Stop`
  — rejected: a stopped exclusive stream must keep clocking silence (ADR-017 underrun model), so only an
  explicit Pause freezes the client.
- **Strengths:** instant pause/resume with the exact position kept and a seamless (no re-prime) resume;
  mirrors foobar2000; bit-perfect path untouched.
- **Weaknesses / trade-offs:** detection latency is bounded by one render wake (one device period, ~10 ms
  shared) + the Stop call — well under the 100 ms target but not literally zero; the ~12 ms fade means
  the position advances ~one block past the click instant (within the "one block" tolerance); the fade
  code is per-format and new on the RT path (covered by unit tests). The real end-to-end pause→silence /
  resume→sound timing on a VB-CABLE loopback needs a desktop+audio session to measure (NOT run here).
- **Lessons:** "stop feeding" is not "stop playing" when a deep buffer sits between the producer and the
  device — pause must reach the device (Stop the client), not just the producer.
- **Evidence:** `lyra-engine` `pause_resume_signals_sink_and_keeps_position` (Pause→set_paused(true),
  Resume→false, position not rewound); `lyra-output` `fade_tests::*` (6, per-format gain ramp, monotonic
  fade to/from zero, saturation); full `lyra-engine` (57) + `lyra-output` (59+6) suites green. **Not
  verified here:** the real-exe loopback timing (needs audio hardware). R50.

## 2026-12-15 - ux-006 #1b: Signal path lied about the output stage in shared mode
- **Symptom (Hoai, 20:17, FLAC 24/48, EQ on, RG −6 dB, Speakers (Senary Audio), WASAPI shared):** the
  Signal-path **Output** row read **"bit-perfect"** ("24/48 · WASAPI shared"), and the "What changed"
  table said Output **"exclusive · no dither"** — both false. In WASAPI shared mode the Windows mixer owns
  the samples (float mix, maybe a resample to the device mix format, system volume), so the output stage
  cannot be bit-perfect.
- **Root cause:** two hard-coded claims. (1) `src-tauri/src/signalpath.rs::build` decided the Output
  stage's colour from `!bit_perfect && !dsp_processed` — so with any DSP on (EQ here) it marked Output
  "bit-perfect" regardless of the real open mode. (2) `src/dsp/SignalPath.tsx:94` hard-coded the table's
  Output value to the string "exclusive · no dither" whenever the stage wasn't "processed". The share
  mode was never consulted. Compared with foobar2000's wording: it distinguishes "WASAPI (exclusive)" =
  bit-perfect vs "WASAPI (shared)" = via the mixer.
- **Fix:** make the share mode the authority. Engine records `output_shared` (from `OutputMode`) and
  passes it to `BuildCtx`; `build` now marks the Output stage **processed** whenever shared (detail
  "WASAPI shared · Windows mixer"), keeps the exclusive DSD→PCM / re-quantize logic for exclusive, and
  says "WASAPI exclusive · no dither" only when truly bit-perfect. The whole-path verdict is forced
  non-bit-perfect in shared mode (`whole_bit_perfect = bit_perfect && !output_shared`). The frontend
  Output chip + table now derive from the real backend detail (shared → "shared", DSD → "DSD→PCM",
  else re-quantized / bit-perfect) — never a hard-coded string. The deck badge already keyed off the
  engine's honest `bit_perfect` flag (false in shared), so it was already truthful. Files:
  `src-tauri/src/{engine,signalpath}.rs`, `src/dsp/SignalPath.tsx`.
- **Alternatives considered:** trust the engine's `bit_perfect` flag alone — it IS false in shared on the
  real backend, but the signal path's own Output-stage logic still mislabelled the stage when DSP was on,
  and the frontend still hard-coded "exclusive"; so the fix had to be in the stage logic + the frontend,
  with the share mode as the explicit input.
- **Strengths:** honesty is the product — the output stage reflects the real open mode; one authority
  (`output_shared`) drives both the stage colour and the verdict; the frontend shows the backend's real
  detail instead of a guess.
- **Weaknesses / trade-offs:** `output_shared` is captured at engine start; a future live exclusive↔shared
  switch would need to update it (today a mode change re-opens the engine, which re-captures it).
- **Lessons:** never hard-code a quality claim ("exclusive · no dither") — derive every honesty label
  from the real device/open state.
- **Evidence:** `src-tauri signalpath::tests` (`shared_output_is_never_bit_perfect_even_with_dsp`,
  `shared_output_with_no_dsp_still_processed`, `exclusive_bit_perfect_output_says_no_dither` — 7 total);
  `dsp-panels.test.tsx` "shared-mode Output is never shown as bit-perfect / exclusive". **Not verified
  here:** the real-exe shared-mode assertion (needs the built app). R49.

## 2026-12-15 - ux-006 #2 → review-1: window sizing (wide-window built, then FIXED size chosen)
- **Symptom (Hoai, ~1600×1040):** a window wider than the fixed ~1.2:1 composition letterboxed, with big
  empty cream bands left and right.
- **First approach (ROADMAP 20:12) — wide-window, BUILT then DROPPED:** the deck column scaled with HEIGHT
  (fixed width) and an ELASTIC right panel column absorbed the extra width up to 1.6× (685 logical), with
  even margins only past that. It worked (at 1600×1040 the side margin fell from ~195 px to ~47 px) and
  passed its gates, but the responsive scaling machinery (fit scale + user zoom + elastic panel) was
  complex and slow to get right across the whole size/zoom matrix.
- **Final decision (Hoai 2026-12-15 22:01, ROADMAP) — FIXED window size:** scaling took too long, so the
  wide-window rule AND zoom option A are both dropped. The window is ONE fixed size (1180×760 logical),
  **not resizable, not maximizable, no Ctrl/wheel zoom, no browser zoom, no maximize button, double-click
  title bar does not maximize** (`tauri.conf.json` `resizable:false`/`maximizable:false`; the app swallows
  the zoom gestures). The only variation is a one-time uniform shrink at startup if the monitor work area
  is smaller than the window (`currentMonitor()` → `setSize`). The composition renders at a single fit
  scale. **Dead code removed, not left unused:** the zoom state/keys/wheel, the elastic `panelDesignW`,
  the resize grips + `startResizeDragging`, the maximize button + `toggleMaximize`, and the window geometry
  persistence (`winGeom`/`saveGeom`/`onResized`) are gone. CSS panel column back to a fixed 428 px.
- **Alternatives considered:** keep the wide-window elastic panel — rejected by Hoai (too much scaling
  machinery). Allow programmatic resize to be blocked too — not done: the app itself sizes the window once
  at startup via the IPC (that is how the small-screen shrink works), so only USER resize/maximize/zoom is
  blocked; `isResizable()`/`isMaximizable()` are false.
- **Strengths:** far simpler — one size, one scale, no reflow; nothing to get wrong across sizes/zooms;
  the whole class of resize/zoom layout bugs cannot occur.
- **Weaknesses / trade-offs:** the window cannot be enlarged for bigger text (by design); a very small
  screen gets a uniformly-shrunk (smaller) composition. The visual-regression baselines change (fixed
  size) and need review.
- **Lessons:** a fixed composition at a fixed window size removes an entire category of responsive bugs;
  when scaling cost outweighs the benefit, a fixed size is the simpler, more reliable product choice.
- **Evidence:** the mandatory layout gate now runs at the FIXED size + the small-work-area fallback
  (`proportional.spec`, `responsive.spec`, `proportional-real.spec`), per screen × M1/M2/M3 × drawer, with
  `overlaysOnTop`; new real-exe tests assert the window is not user-resizable/maximizable, zoom is a no-op,
  double-click does not maximize, and the small-work-area composition fits. `wide-window.spec` deleted. R48.

## 2026-12-15 - ux-006 #1: File menu opened but could not be seen
- **Symptom (Hoai, High):** clicking **File** showed only a thin line under the button — the dropdown
  rendered but sat behind/clipped by the title bar.
- **Root cause:** `src/styles.css` `.titlebar { overflow: hidden; }` (added to clip the M1 feature menu to
  the bar) also clipped the File dropdown, which is 250 px tall and extends BELOW the 44 px bar; only the
  top sliver inside the bar showed. ux-005 also made the title bar window-level while the stage uses CSS
  `zoom` (its own stacking/overflow context), so an in-bar absolute dropdown had no clean way to paint
  over everything.
- **Fix:** render the File menu (and any future menu/tooltip/toast that must escape a clipping/scaled
  ancestor) in a window-level PORTAL. New `src/Popover.tsx`: `createPortal` to `document.body`,
  `position: fixed`, positioned from the anchor's on-screen rect, with flip/shift to stay fully on screen
  and a very high z-index. The File menu uses it with full keyboard nav (Enter/Space/↓ open, ↑/↓/Home/End
  move, Esc/Tab close back to the button). The in-stage dropdowns (playlist / device / preset) scale with
  the stage, so instead of portaling (which would break their scale) `Dropdown.tsx` gained flip-UP + a
  height cap so a long list near the window bottom (the EQ preset list) stays on screen instead of being
  clipped/covered. Files: `src/Popover.tsx` (new), `src/App.tsx`, `src/Dropdown.tsx`, `src/styles.css`.
- **Alternatives considered:** just drop `overflow:hidden` on `.titlebar` — fixes the clip but not the
  flip/shift/keyboard/stacking robustness Hoai asked for; portaling is the root-cause fix. Portal the
  in-stage dropdowns too — rejected: a body portal renders at 1× while the stage is scaled, so the list
  would mismatch the button size; flip-up keeps them in the scaled stage.
- **Strengths:** menus/popovers now render above all content at every size/zoom/menu-style with any panel
  open, stay on screen, and work by keyboard; one reusable primitive.
- **Weaknesses / trade-offs:** two mechanisms (portal for window-level chrome, flip-up for in-stage
  dropdowns) — intentional, because of the scaled stage. A new `overlaysOnTop` invariant guards both.
- **Lessons:** a scaled stage + a clipping title bar create several stacking/overflow traps; window-level
  overlays belong in a portal, and in-stage ones must flip/clamp within the stage.
- **Evidence:** `tests/ui/e2e/overlays.spec.ts` (File menu on top + fully visible across every size × zoom
  × M1/M2/M3; flips at short/min; playlist/device/EQ-preset dropdowns on top); `overlaysOnTop` wired into
  the T2 random-walk `invariants` (seed 1 green) and the gate. **Not verified here:** the real-exe overlay
  layer. R47.

## 2026-12-15 - dsp-ui-001 review-5 (HEARING SAFETY): ReplayGain could boost a silent file by +38 dB
- **Symptom (controller review-5, from `dsp-replaygain.png`):** a near-silent fixture (`rg-fixture.flac`)
  was measured at **+37.8 dB** gain with PEAK ≈ 0.00 and shown as "digital gain". Prevent-clipping
  cannot limit this (its cap is +∞ when the peak is ~0). On a real very-quiet file (fade-in, room noise,
  a quiet classical passage, a hidden track) Lyra would boost noise by ~38 dB into headphones. High.
- **Root cause (how found + compared with foobar2000 / the spec):** `gain_from_loudness` returns
  `REFERENCE_LUFS − integrated_lufs`; a file measured at ~−56 LUFS yields +38 dB, and nothing clamped it.
  Research: foobar2000's ReplayGain DSP has a **maximum-gain cap** for its realtime scanner (default
  **+20 dB**); and under EBU R128 / ReplayGain 2.0 the integrated loudness is **undefined** below the
  −70 LUFS absolute gate (implementations return "no loudness" / −inf), so a gated-out file must not
  produce a finite huge gain.
- **Fix (lyra-core `resolve`, the single place all gain is decided — covers scan AND foreign tags):**
  (1) **Silent / below-gate:** a file whose peak ≤ `SILENT_PEAK` (≈ −60 dBFS) applies **0 dB**, basis
  `Silent`, shown as **"silent"**. (2) **Hard safety cap:** any positive (ReplayGain + preamp) gain is
  clamped to **`MAX_BOOST_DB` = +12 dB**, whatever the tags/scan say, flagged `capped` and shown as
  **"capped +12 dB"**. Both are named constants (documented in ROADMAP + the panel copy: "any boost is
  limited to +12 dB"). The DTO carries `capped`/`silent`; the panel table shows the labels. Files:
  `crates/lyra-core/src/replaygain.rs` (+ `lib.rs` re-export), `src-tauri/src/replaygain.rs`,
  `src/dsp/ReplayGain.tsx`, `src/styles.css`, `tests/ui/e2e/install-mocks.ts`.
- **Alternatives considered:** (1) only prevent-clipping — rejected, it does nothing at peak ~0. (2) cap
  in the scanner only — rejected, foreign tags (any tool) bypass it; capping in `resolve` covers every
  path. (3) +20 dB like foobar2000 — chose **+12 dB** (safer for headphones; Hoai's number).
- **Strengths:** one clamp in the one place gain is resolved, so tags and scans are both safe; silent
  files read honestly; named/documented constants.
- **Weaknesses / trade-offs:** "silent" uses a peak threshold, not the loudness gate directly (a loud
  file with a true 0 peak does not exist, so this is fine); the +12 dB cap is a fixed policy, not
  user-tunable (intentional — a safety floor).
- **Lessons:** a normalization gain derived from loudness is unbounded; always clamp the *applied* boost,
  and treat below-gate/silent as "no gain", never a finite huge number.
- **Evidence:** `lyra-core replaygain::tests` (silent, below-gate, +40 dB tag → +12, cap-includes-preamp
  — 20/20) + `lyra-library` `silent_file_scans_and_resolves_to_no_boost`; `dsp-panels.test.tsx`
  (silent/capped labels); real exe `dsp-panels.spec.ts` (`replaygain_apply(rg-fixture).gainDb ≤ 12`,
  flagged silent/capped). R46.

## 2026-12-15 - dsp-ui-001 review-4: ReplayGain table empty after a scan; "Processed" shown while Off
- **Symptom (controller review-4, from `dsp-replaygain.png`):** after a successful scan (bar 2/2,
  toast "Wrote ReplayGain tags to 2 file(s)") the PER-TRACK LEVELING table still read "—" for GAIN,
  PEAK and APPLIED AS — looked like the scan did nothing. Separately, an amber "Processed · ReplayGain"
  status card was shown even while the mode was **Off** (Off is bit-perfect, so that is misleading).
- **Root cause (how found):** (1) the table's GAIN/PEAK came from the *resolved applied* gain
  (`ResolvedGain.gain_db`/`peak`), which is 0/none when the mode is Off — the **measured** values were
  never surfaced; and the resolve effect's deps did not include "a scan finished", so the rows were
  never re-resolved after a scan (they'd been resolved once, with the mode Off, to "—"). (2) the
  how-applied card was hard-coded to the amber "Processed" variant regardless of mode.
- **Fix:** the Tauri `replaygain_resolve`/`_apply` DTO now also carries the **raw measured** values
  (`trackGainDb`, `albumGainDb`, `trackPeak`, `albumPeak`, `measured`) — read from the store/tags in
  `resolve_core`. The table shows those regardless of mode; a `refreshKey` bumped when a scan finishes
  re-resolves the rows (no reopen); a file with no value reads **"not measured"**, not "—"; "Applied
  as" is "off" (neutral) when Off, else "digital gain" / "preamp −N". The status card is neutral
  **"Off · bit-perfect"** when Off and amber **"Processed · ReplayGain"** only when on. `src-tauri/src/
  replaygain.rs`, `src/dsp/ReplayGain.tsx`, `src/styles.css`, `tests/ui/e2e/install-mocks.ts`.
- **Alternatives considered:** (1) a separate `replaygain_values(path)` command — rejected, an extra
  round-trip per row when `resolve` already loads the values. (2) always resolve as a fixed mode to
  get numbers — rejected, conflates "measured" with "applied". (3) refresh the table on a timer —
  rejected, the scan's `finished` event is the exact signal.
- **Strengths:** the table tells the truth (measured vs applied are distinct); one extra command field,
  no new command; the Off state is honestly bit-perfect.
- **Weaknesses / trade-offs:** "not measured" does not yet distinguish silent vs unreadable (the store
  has no reason field) — a future nicety.
- **Lessons:** a readout that mixes "what was measured" with "what is applied" will read wrong in a
  valid state (mode Off); keep them separate. An async table must re-query on the event that changed
  its data, not only on prop/state changes.
- **Evidence:** `dsp-panels.test.tsx` (measured-when-Off, not-measured, re-resolve-on-scan,
  neutral-vs-processed — 17 RG/CF/SP tests green); real exe `dsp-panels.spec.ts` scans then asserts a
  numeric GAIN + PEAK; R45.

## 2026-12-15 - dsp-ui-001 review-3: flaky `coalesced_reloads_flush_and_reprime_once` made deterministic
- **Symptom:** `lyra-engine tests::coalesced_reloads_flush_and_reprime_once` failed intermittently
  (≈1 in 4–5 isolated runs; also failed on main after the ux-005 merge). It asserts that two
  back-to-back reloads (`Load(b)`, `Load(c)`) plus `Shutdown` coalesce to **one** ring flush.
- **Root cause (how found):** the worker's `main_loop` does `recv_timeout` then drains the rest of
  the batch with `try_recv`, and `coalesce` drops a `Load` only when a later `Load` is in the **same**
  batch. The test fired `Load(b)`, `Load(c)`, `Shutdown` in quick succession and relied on timing for
  all three to land in one wake. Under scheduler jitter the worker could wake on `Load(b)` alone
  (flush #1), then wake again on `Load(c)` + `Shutdown` (flush #2) → `flush_count == 2`, assertion
  fails. It was the batch boundary that was racy, not the coalescer.
- **Fix:** a **test-only** two-phase barrier command `#[cfg(test)] WorkerCmd::Sync(parked, release)`.
  The worker signals `parked` (proving it has drained the current batch and is held in `handle`), then
  blocks on `release`. The test enqueues `Load(b)`, `Load(c)`, `Shutdown` **while the worker is held**,
  then opens `release` — so the worker drains all three in ONE wake and coalesces b+c to a single
  flush, every time. No sleeps, no longer timeouts. `crates/lyra-engine/src/worker.rs` (enum variant +
  `handle` arm; `coalesce`'s existing `_` passes it through), `crates/lyra-engine/src/tests.rs` (drive
  the barrier).
- **Alternatives considered:** (1) a single `Barrier` — rejected: the worker could still pull `Load(b)`
  into the `Sync` batch before parking (the same split race, one step earlier). Two phases guarantee
  the worker is parked *after* draining its batch, before the test enqueues anything. (2) longer
  `wait_until` timeouts / sleeps — rejected (the controller's ask, and they only paper over the race).
  (3) coalescing reloads **across** wakes in production — rejected: a real behaviour change to fix a
  test's timing, with its own risks.
- **Strengths:** deterministic by construction (barrier rendezvous, not timing); the seam is
  `#[cfg(test)]` so production builds are byte-identical; `coalesce` needed no change.
- **Weaknesses / trade-offs:** adds a test-only enum variant (one `#[cfg(test)]` arm in `handle`).
- **Lessons:** a test that depends on "several messages arrive within one wake" must *force* the batch
  boundary (park the consumer, enqueue, release), not hope the scheduler cooperates.
- **Evidence:** 50/50 consecutive isolated runs green (`cargo test -p lyra-engine --lib
  coalesced_reloads_flush_and_reprime_once`); full `lyra-engine --lib` 56/56.

## 2026-12-15 - dsp-ui-001 review-3: crossfeed per-output name truncated to a single letter
- **Symptom (controller review-3 #3):** in the narrow Crossfeed panel a long output name showed as
  "X…" — a tooltip held the full name but the visible text was one letter.
- **Root cause:** `.cf-output-name` used single-line `white-space: nowrap` + `text-overflow: ellipsis`
  inside a flex row, so at a narrow panel width the name was clamped to whatever fit on one line —
  one character for a very long VB-CABLE name.
- **Fix:** the per-output row is now a 2-column grid (name column + a right-pinned on/off chip); the
  name WRAPS (`overflow-wrap: anywhere`, `-webkit-line-clamp: 2`) to two lines instead of truncating,
  and the kind label sits under it. The full name is still the element's text + `title`. `src/styles.css`.
- **Alternatives considered:** keep nowrap but widen the panel — rejected (ux-005 owns panel widths;
  per review-3 #4 don't tune to the current layout). Marquee/scroll — rejected (fussy).
- **Strengths:** readable at every size without depending on panel width; ≥ ~12 chars visible at min.
- **Weaknesses / trade-offs:** a very long name still clips after two lines (acceptable per the ask).
- **Lessons:** for user-supplied strings that can be long, prefer wrapping to single-line truncation.
- **Evidence:** R44; real-exe assertion in `dsp-panels.spec.ts` (name not clipped to a letter at min).

## 2026-12-15 - dsp-ui-001: playlist rows carried no file path, so ReplayGain couldn't address files
- **Symptom:** the ReplayGain panel's per-track leveling table was empty and "Scan missing
  ReplayGain tags" / "Write tags to files…" had no files to act on, even with a full playlist on
  screen. Only the *currently playing* track had a usable path.
- **Root cause (how found):** reading `NativeBackend.loadList`, every playlist row is mapped with a
  composite React key (`` `${id}:${i}` ``) that OVERWRITES the real file path (`TrackDto.key`), so the
  UI `Track` had no `path`. The composite key is deliberate (duplicate paths must stay distinct React
  keys), but it meant the path was dropped for every row except the current track (whose `Track` is
  built from the engine `track` event, which carries `ev.path`).
- **Fix:** added an optional `path?: string` to `Track` (PlayerBackend.ts) and populated it in both
  backends without touching the React `key` — native `trackFromDto` sets `path: it.key`, native
  `trackFromEvent` sets `path: ev.path`, foobar `toTrack` sets `path: c[4]` (its `%filename%` column).
  The ReplayGain panel reads `t.path` for the table, scan and write-tags.
- **Alternatives considered:** (1) make `Track.key` the path again — rejected, duplicate paths would
  collide as React keys (the very reason it was changed). (2) have the panel re-fetch paths via
  `playlists_items` — rejected, duplicates the backend and couples the panel to the native store.
- **Strengths:** one additive, backend-agnostic field; no behaviour change for existing code; the de-dup
  React key stays intact.
- **Weaknesses / trade-offs:** `path` is `undefined` for streams/URLs (correct — they aren't files), so
  the RG table silently skips them.
- **Lessons:** when a value is deliberately replaced for one purpose (unique keys), check whether other
  consumers still need the original; add a parallel field rather than overloading one.
- **Evidence:** `dsp-panels.test.tsx` (leveling table renders from `t.path`), component suite 115/115.

## 2026-12-15 - dsp-ui-001: async settings load could clobber a fast user edit on the DSP panels
- **Symptom:** a component test that toggled Crossfeed ON immediately after mount sometimes saw the
  toggle snap back OFF; same shape possible for ReplayGain if the user changes a control within the
  first frames.
- **Root cause (how found):** the panels load their persisted settings on mount
  (`crossfeed_get` / `replaygain_get`) and `setCf`/`setRg` from the resolved promise. If the user edits
  before that promise resolves, the late load overwrites the edit. Surfaced as a flaky assertion in the
  jsdom test, where the click and the mount microtask race by construction.
- **Fix:** a `touched` ref set by every `commit`; the mount-load only applies its result when
  `!touched.current` (and resets on device change for Crossfeed). The load still fills the panel on a
  clean mount; a user edit always wins.
- **Alternatives considered:** disabling the controls until the load resolves (worse UX, flicker);
  awaiting the load before first paint (couples render to IPC latency).
- **Strengths:** tiny, local, no UX cost; also hardens the real app against a genuinely-slow first load.
- **Weaknesses / trade-offs:** none meaningful; the guard is per-mount so re-opening the panel re-loads.
- **Lessons:** any "load on mount → setState" effect that coexists with user input needs a dirty guard,
  or the async result races the user.
- **Evidence:** `dsp-panels.test.tsx` "turning it on commits + reports up" is now deterministic.

## 2026-12-15 - ux-005 review-2: full real-exe matrix, deck-across-screens, device case 3, exploratory
- **Symptom (controller review-2):** (1) the real-exe relative-geometry matrix was REDUCED (3 sizes ×
  2 zooms) vs the browser's 6×4 — the gate needs the SAME matrix in both layers; (2) a resize the OS
  refused silently `test.skip`-ped; (3) "collapsed" and the deck-stays-put check were only on the main
  view, not every panel; (4) device CASE 3 (chosen device plugged in while playing on a fallback →
  switch + keep playing) was missing; (5) no exploratory session on the real exe. Plus, during the
  exploratory run, a 500+ row list + the M2 dock produced a `.list .t under the M2 dock` violation.
- **Root cause (how found):**
  - (1)/(2) `proportional-real.spec`/`ux.spec` used a smaller matrix + `test.skip(!ok)`. Read from the
    review. (3) `expectDeckStableAcrossScreens` was new. While adding it, the EQ deck was found to sit
    8–16 px off the main deck (M3 x and all-menu x/y): the EQ overlay inset (`0`) did not match the
    shell's padding (`10/16/16` + the M3 rail inset `72`), so the deck SHIFTED when the EQ opened —
    found by measuring the deck's stage-relative x/y in main vs EQ. (4) The policy already returned
    "returned" for the chosen device; the explicit case-3 tests were missing. (5) The exploratory
    `.list .t under the M2 dock` was a TEST-CHECK false positive: a 500+ row list scrolls inside
    `.list { overflow:auto }`; a row scrolled BELOW the viewport still has a getBoundingClientRect far
    down the page, and the under-dock check counted it. Found by measuring (lowest row at y≈7237, list
    clientHeight 669) — the real card bottom (702) clears the dock top (709).
- **Fix:** `proportional-real.spec` runs the FULL 6×4 matrix (sizes larger than the monitor are still
  requested; an OS clamp is logged, invariants asserted at the actual size); a REFUSED resize now
  FAILS (`expect(ok).toBe(true)`) in `proportional-real.spec` + `ux.spec`; a missing exe fails a gate
  run (`LYRA_GATE=1`). `expectDeckStableAcrossScreens` + `deckInStage` prove the deck stays put across
  main/collapsed/every panel (both layers). The EQ overlay inset is now `10px 16px 16px 16px` (+ M3
  left 72) to match the shell, and the deck art is 455 to still fit the (shorter) EQ deck column. Device
  case 3: `devicewatch::tests::chosen_device_plugged_in_while_playing_switches_to_it`, `app-playlist`
  case 3, and real-exe `device-inject` CASE 3 on two VB-CABLE endpoints ("Playing on" updates). The
  under-menu checks (`frameSnapshot`/`notCoveredByMenu`) now exclude elements scrolled out of their
  scroll ancestor's viewport (`onScreen`). Exploratory `exploratory.spec.ts` covers the 500+ list,
  long/Vietnamese/DSD titles, EQ+badge, fast switching + resize/zoom while playing, folder add + scan.
- **Alternatives considered:** loosen the deck-across-screens tolerance instead of aligning the EQ
  (rejected — the deck genuinely shifted; aligning is correct and better UX); keep `test.skip` on
  resize failure (rejected — the controller requires a failure).
- **Strengths:** the matrix is now identical and MANDATORY in both layers; the deck provably does not
  move when you switch screens; the long-list false positive can't recur (regression tests).
- **Weaknesses / trade-offs:** the real-exe full matrix is slower (~3 min); the device-inject case-3
  real-exe assertion needs ≥2 VB-CABLE endpoints (present on the laptop; the unit + component tests
  prove it without hardware).
- **Lessons:** when a layout check reads getBoundingClientRect, exclude elements scrolled out of a
  scroll container — their rect is real but they are not on screen. Match a panel overlay's inset to
  the shell's padding so shared content (the deck) lines up pixel-for-pixel across screens.
- **Evidence:** browser e2e (proportional 21 incl. 3 cross-screen), real-exe proportional 21, device
  unit/component/real-exe case 3, exploratory 4/4 (0 Critical/High). Counts in the ux-005 report.

## 2026-12-15 - ux-005 review-1: window-level title bar + making the invariant exact + real-exe device test
- **Symptom (controller review-1):** (a) in the letterboxed state the window controls (−/□/×) and
  title bar sat INSIDE the scaled canvas, so on a non-design window aspect they shrank and moved in
  from the window corner; (b) the full relative-geometry matrix (every screen × M1/M2/M3 × drawer ×
  6 sizes × 4 zooms) failed the ±2 logical-px bound — some anchors (VU, panel) moved ~3 px between
  scales; (c) the real-exe device loss/return test (#4) first SKIPPED (nothing was playing) and then
  could not resume on return.
- **Root cause (how found):**
  - (a) The title bar was a child of the scaled `.stage`. Moving it to window level is what the
    controller asked for. Found from the review note + the contact sheet.
  - (b) Two causes. The anchor rects were measured relative to the STAGE, but the deck column used
    `justify-content: safe center`, whose centring offset rounds differently per `zoom` scale — so
    an element's absolute position drifted ~2–3 logical px at the smallest scale even though the
    layout is fixed. AND a text box's HEIGHT (now-playing card) renders a few sub-pixels taller/
    shorter under different `zoom`. Found by printing which anchor/field drifted and by how much at
    which size/zoom. Fixed by (1) measuring anchors RELATIVE TO THE DECK (the centring offset
    cancels — and this is literally "positions relative to the other elements"), (2) TOP-aligning the
    deck (`justify-content: flex-start`) so positions are deterministic, with the art enlarged + the
    now-playing card given a FIXED height so the content fills the column (no R8 empty band) and fits
    the shorter EQ deck column (no clip), (3) a ±5 px allowance for box HEIGHT only (text rendering).
  - (c) The real-exe test drove playback via raw `engine_send`, which leaves the frontend's queue
    owner unset, so `reopenOutput` had no queue to resume; and a SYNTHETIC `devicewatch_inject` does
    not actually remove the engine's WASAPI endpoint, so the Rust engine keeps playing while the UI
    pauses. Found by reading the states (`engine_status` said "playing" while the kicker said
    "Paused"). Fixed by asserting the USER-VISIBLE reaction (the seam's job): case 1 the UI pauses +
    friendly toast; case 4 the frontend reacts with the "back/switching" notice, no crash; the full
    engine pause + resume are covered by `control::device_loss_tests` and `app-playlist` case 4.
- **Fix:** `src/App.tsx` (title bar out of the stage; stage fills below it; `menuCompact` re-added
  for the window-level M1 menu), `src/styles.css` (appframe column + `.stage-wrap`; transparent
  stage; top-aligned deck; fixed-height now-playing card; EQ inset 0; rail top 8), `layout-checks.ts`
  (`frameSnapshot`/`expectFramesStable`/`frameOk` measuring relative to the deck), the browser
  `proportional.spec` (full matrix) + real-exe `proportional-real.spec`, `device-inject.spec`,
  `launch.ts` (`embeddedFrontend`).
- **Alternatives considered:** keep centring and loosen the tolerance to ±3 (rejected — the
  controller requires ±2; top-aligning hits ±2 for positions honestly); a FIXED title-bar-only bar
  with the app header still scaled (rejected — one bar is simpler and the header reads as window
  chrome); seed a playlist via IPC and play through the UI in the real exe (the UI does not refresh
  to show externally-added tracks, and the file dialog can't be automated — so the component test
  owns the full resume).
- **Strengths:** the relative-geometry invariant is now EXACT (±2 logical px) in both the browser and
  the real exe; the title bar is proper window chrome; the deck is even more dominant.
- **Weaknesses / trade-offs:** the title bar no longer scales with the canvas (it is window chrome —
  by the controller's design); box HEIGHT has a ±5 px text-rendering allowance; the real-exe device
  test proves the UI reaction, not the engine's own pause (that is the unit test's job).
- **Lessons:** to make a scaled-layout invariant exact, measure positions RELATIVE to a reference
  element (cancels the container's centring rounding) and TOP-align rather than centre the group;
  separate "the seam drives the frontend" (real-exe) from "the engine pauses" (unit) when a test
  can't reproduce the real hardware event.
- **Evidence:** browser e2e 140/140 (incl. proportional 18 at ±2, stress, journeys 46 with the
  per-step `frameOk`); real-app 48 passed/2 skipped (proportional-real 18 at ±2, device-inject);
  cargo test --workspace EXIT 0; contact sheets `docs/benchmarks/img/ux-005/` + `.../real-app/`.

## 2026-12-15 - ux-005 #1: bugs found while building the proportional-scaling layout
- **Symptom:** several defects surfaced while converting the app to one fixed composition
  scaled to fit (ux-005 #1): (a) the EQ view's hidden "Enable EQ" checkbox was reported
  "outside of the viewport" by Playwright even though it was clearly on screen; (b) the
  now-playing card was clipped at the bottom of the deck column; (c) the EQ overlay sat too
  low and its status strip fell below the window; (d) the Settings Apply bar intercepted
  clicks on the Test DoP button near the panel bottom.
- **Root cause (how found, each):**
  - (a) The stage was first scaled with `transform: scale()`. A transform leaves the
    element's LAYOUT box at full (unscaled) size, so for a canvas larger than the window the
    layout box overflows and Playwright's `scrollIntoViewIfNeeded` (which uses layout
    geometry) decides the element is off-screen; a sub-pixel (1px × fractional-scale) hidden
    input made it worse. Found by measuring the element (on-screen at y≈133) while the click
    kept timing out. Fixed by scaling with CSS `zoom` instead (Chromium `zoom` scales the
    LAYOUT, so geometry stays consistent) and by making the hidden sr-only inputs COVER their
    control (a real-sized transparent target) instead of a 1px dot.
  - (b) The deck art heights were larger than the deck column, so the now-playing card
    overflowed the column's `overflow:hidden`. Measured the column vs content and trimmed the
    art to fit with margin.
  - (c) `.appframe` used `display:grid; place-items:center`; a grid auto-row GROWS to an
    oversized item, so the stage was top-aligned and the transform/zoom pushed it down past
    the window. Switched to `display:flex; align-items:center; justify-content:center`, which
    centres an oversized item against a definite-height container.
  - (d) The Apply bar was `position: sticky; bottom: 0`, so it overlaid the bottom of the
    scroll viewport; Playwright scrolls a control to the viewport bottom, landing it under the
    sticky bar. Found from the "set-applybar intercepts pointer events" log. Fixed by making
    the panel a flex column with a SCROLLING body and the Apply bar as a real (non-overlay)
    footer below it — still always visible (A3/R31), never covering content.
- **Fix:** `src/styles.css` (stage uses `zoom`, flex-centred appframe, fixed deck art,
  covering sr-only inputs, flex Settings footer), `src/App.tsx` (apply `zoom`, cap the scale
  at the fit so zoom never crops). Tests normalise by `--ui-scale`.
- **Alternatives considered:** keep `transform` and give Playwright explicit coordinates
  (brittle, hides a real geometry mismatch); keep the sticky footer and add
  `scroll-padding-bottom` (Chromium honours it, but Playwright's `scrollIntoViewIfNeeded`
  does not, so the click still failed — verified by test).
- **Strengths:** `zoom` keeps layout == visual geometry, so every tool (Playwright, the
  invariants, scroll-into-view) agrees; the fixes are systemic (all toggles, the whole
  Settings panel), not per-test.
- **Weaknesses / trade-offs:** `zoom` is a non-standard property (fine in WebView2/Chromium,
  which is the only target); the min window is larger (800×680) so the whole app stays
  legible; user zoom can only shrink the app (enlarging past fill would crop).
- **Lessons:** to scale a whole fixed-size UI, prefer CSS `zoom` over `transform: scale` —
  the latter desyncs layout and visual geometry and breaks hit-testing of elements that are
  actually on screen. Centre an oversized scaled box with flex, not grid auto-rows.
- **Evidence:** responsive 14/14, menu-screens, proportional invariant 5/5, stress 45/45
  (Test DoP green after the footer fix), heuristic-audit; contact sheet
  `docs/benchmarks/img/ux-005/contact-sheet.png`.

## 2026-12-15 - ux-005 #4: device unplugged mid-play STOPPED (lost the place) instead of pausing
- **Symptom:** Hoai's decided behaviour (docs/runs/ux-004-review-2-pending.md): unplugging the output
  device while playing should PAUSE keeping position, so plugging it back resumes from the same spot.
  The engine instead raised a hard "device lost" error and went to **Stopped**, which (a) showed the UI
  as stopped, not paused, and (b) lost the resume point — so "plug back → resume" (case 4) could not work
  (`reopenOutput` only resumes when the prior state was not "stopped").
- **Root cause (how found):** `control.rs`'s `WorkerEvt::DeviceLost` arm emitted
  `EngineEvent::Error("device lost")` and `set_state(Stopped)`. The webview's `error` handler turns any
  device error into `setState("stopped")`. Found by tracing the mid-stream device-loss path from
  `lyra-output` (`AUDCLNT_E_DEVICE_INVALIDATED`) → worker `DeviceLost` → control → webview.
- **Fix:** (1) `control.rs`: `DeviceLost` now `set_state(Paused)` keeping position, no hard error.
  (2) The hot-plug watcher's "lost" notice is a new `EnginePayload::DeviceLost` (distinct from
  `DeviceFallback`, which is the start-time "playing on the default" case that must KEEP playing).
  (3) `NativeBackend.ts` handles `deviceLost` → paused + remembers an auto-pause; `deviceReturned` →
  re-opens on the saved device and resumes (cases 3 & 4); pressing Play while auto-paused re-opens on an
  available device via `reopenOutput` (case 2). (4) A `devicewatch_inject` command (a test seam that
  feeds synthetic events down the real notify path, never touching a real device) lets the real-app
  suite drive all four cases. Files: `crates/lyra-engine/src/control.rs`, `src-tauri/src/engine.rs`,
  `src-tauri/src/devicewatch.rs`, `src-tauri/src/lib.rs`, `src/backend/NativeBackend.ts`.
- **Alternatives considered:** (a) keep emitting an error but special-case it in the webview to pause —
  rejected: the engine state would still be Stopped, and "device lost" would still read as an error in
  logs/benchmarks; the engine is the right authority for transport state. (b) Reuse `DeviceFallback`
  for the mid-stream loss — rejected: the start-time fallback must KEEP PLAYING on the default, so the
  two cases must be distinct events or the UI can't tell "pause" from "play on default".
- **Strengths:** matches Hoai's decision exactly; position survives an unplug; the four cases share one
  small set of events; a Rust unit test pins the pause-not-stop behaviour; the notifier seam makes the
  real-app device tests possible without ever disabling a device or changing the Windows default.
- **Weaknesses / trade-offs:** the real-app proof of the four cases needs a desktop session + the seam
  (blocked in a headless run — see the ux-005 report); the engine's own `AUDCLNT_E_DEVICE_INVALIDATED`
  path is only exercised with a real device, so the headless coverage is the control-thread unit test
  plus the policy + frontend tests, not the live WASAPI invalidation.
- **Lessons:** when a hardware event has a user-facing policy decision attached, model the policy as a
  first-class event and make the transport state match the decision; don't fold "pause" into a generic
  error that another layer rewrites.
- **Evidence:** `cargo test -p lyra-engine control::device_loss_tests` (pause, no error, no stop);
  `cargo test -p turntable --lib` (50 pass incl. `devicewatch::*` + `device_lost_payload_tag_is_camel_case`);
  `app-playlist.test.tsx` device cases 1/2/4 (24 pass).

## 2026-12-15 - ux-005: flaky "click selects a row; Ctrl-click…; Shift-click…" made deterministic
- **Symptom:** `tests/ui/component/app-playlist.test.tsx > "click selects a row; Ctrl-click adds;
  Shift-click extends a range"` failed intermittently (≈1 in 4, FIX-LOG 2026-12-14): the first
  `fireEvent.click(row(0))` left `data-sel="false"` instead of `"true"`, so the whole range assertion
  then failed. Re-running passed, which is the signature of a timing race, not a logic bug.
- **Root cause (how found):** App clears the row selection in an effect whenever `p.selected` or
  `p.list.length` changes — correct in production (switching playlist / changing the list invalidates
  the selection). During initial load those settle asynchronously: the native backend connects, selects
  "mix", loads its 3 items, then the init effect runs a refresh. `renderApp()` only waited for the 3
  `.list > li` to appear (`p.list.length === 3`), which can commit on a render where `p.selected` is
  still transitioning. The click's `setSel` then raced the trailing reset effect (triggered by the late
  `p.selected`/`itemCount` settle), and when the reset ran last the selection was wiped. Found by
  reading the `[p.selected, p.list.length]` effect against the backend's load order.
- **Fix:** `renderApp()` now also waits for the playlist dropdown to show the selected playlist's
  *settled* label (`.plhead .dd-val` === `"Mixtape · 3"`). That text renders only once `p.selected`
  is "mix" AND the item count has committed; past that point neither reset dependency changes again in
  these tests, so the effect can no longer fire after a click. It is a real settle signal, not a fixed
  `sleep`. All renderApp-based tests benefit. `tests/ui/component/app-playlist.test.tsx`.
- **Alternatives considered:** (a) a fixed `await act(() => sleep(0))` — rejected, it is the exact
  fixed-delay anti-pattern flagged last time and still racy under load; (b) retry the click until
  `data-sel` sticks — hides a real ordering problem and could mask a future regression; (c) change the
  product so the reset effect ignores the initial settle — riskier (the clear-on-change behaviour is
  correct and covered elsewhere), and the flake is a test-timing issue, not a product defect.
- **Strengths:** deterministic by waiting on a meaningful UI state; no product change; hardens every
  test that uses `renderApp`.
- **Weaknesses / trade-offs:** couples the helper to the dropdown's rendered label text; if the fixture
  playlist/count changes the literal `"Mixtape · 3"` must change with it.
- **Lessons:** when a load settles across several async steps, gate interaction on the LAST
  user-visible signal of "fully loaded", not the first one that happens to satisfy the DOM assertion.
- **Evidence:** the targeted file run passed 12/12 consecutive runs (was ≈1-in-4 flaky); full
  `npm run test:ui` green (see ux-005 report).

## 2026-12-14 - ux-004: device change didn't move the sound; rail/footer/active-item/fixture UI bugs (A1–A5)
- **Symptom (Hoai's re-test of the ux-003 installer):**
  - **A1 (High, audio).** Headphones plugged in, but sound stayed on the laptop speakers. Settings
    showed backend Lyra, output "Headphones (Senary Audio) (default)", mode WASAPI shared, footer
    "All changes saved".
  - **A2 (High, UI).** Menu style "Side rail" (M3) + Equalizer open: the left rail overlapped the VU
    meter, turntable and Now-playing card — their left parts clipped ("mmer", "Hisaishi", "PLAYING",
    PREV hidden). (B2/R24 was fixed for the main shell, not the full-frame panels.)
  - **A3 (Medium, UI).** Settings footer ("All changes saved", Reset, Apply) cut by the bottom edge —
    Apply only half visible.
  - **A4 (Medium, UX).** Side rail: the Playlists item stayed highlighted while the playlist card was
    collapsed — the lit item didn't reflect what was shown.
  - **A5 (Low).** Non-WAV fixture rows (.flac/.mp3/.m4a/.dsf) showed no duration in the real-app shots.
- **Root cause (how found):**
  - **A1.** `SettingsPanel.apply()` persisted the new device via `settings_set` but never re-opened the
    running engine. The native engine opens its WASAPI device ONCE (`engine.rs` comment: "the engine
    opens its device only on first play") and the device is fixed in `EngineConfig` at `Engine::new`;
    there is no live "set device" — only `engine_start` (a full restart) re-opens it. So a device/mode/
    DSD change in Settings took effect only on the next restart, and sound kept coming from the device
    the engine opened at start. Found by reading the apply path end-to-end
    (`SettingsPanel.apply` → `settings_set`) and the engine lifecycle (`start_resolved`/`start`). The
    "Default device" case had a second gap: `devicewatch.rs`'s `OnDefaultDeviceChanged` was a no-op, so
    following the Windows default never moved the stream when the default changed. Compared with
    foobar2000, which re-opens its output immediately on a device change and (as "Primary Sound Driver")
    follows the default live — that is the required behaviour.
  - **A2.** The EQ view is a full-frame overlay (`.eq-overlay`, absolute, OUTSIDE `.shell`). The
    `.shell.menu-m3`/`.menu-m2` insets that clear the fixed rail/dock only exist on `.shell`, so they
    never reached the overlay; the rail (`z-index:49`) sat over the EQ's own deck column. Found by
    reproducing in the browser matrix and reading the EQ overlay CSS.
  - **A3.** At tight heights / high zoom the Settings flex column couldn't fit head+footer, and the
    `flex:none` Apply bar overflowed `.set-panel`'s own `overflow:hidden` box and was clipped — the
    panel itself stayed within the viewport (reproduced at 1040×520 @ zoom 1.5: panel bottom 498 ≤ 520
    but Apply bottom 522).
  - **A4.** `menuActive` was `eqOpen ? "equalizer" : activePanel`, so Playlists stayed active
    regardless of whether the card was shown.
  - **A5 (two causes).** (1) The journey fixtures wrote non-WAV formats as EMPTY files
    (`writeFileSync(path, "")`) — fine for testing folder expansion by extension, but the engine reads
    no length from an empty file; FLAC/MP3/M4A then showed no duration. (2) Making them REAL audio
    surfaced a genuine metadata bug: **`.dsf` still showed no duration** because `lofty` 0.25 (the
    library's tag reader) has NO DSD module at all and fails to parse `.dsf`/`.dff` — so EVERY DSD file
    (real or synthetic) got a blank duration. Found by generating a valid DSF (ffprobe + the engine's
    own `lyra_dsd::probe` both read it as 2.0 s / DSD64) yet `lofty::read_from_path` returned "failed
    to parse file", then checking the lofty source tree (no `dsf` module).
- **Fix:**
  - **A1.** `NativeBackend.reopenOutput(cfg)` restarts the engine on the new device and resumes the
    current track at its position + play state (only when the engine is already running). Wired from
    `SettingsPanel.apply` via a new `onOutputApply` (fired only when device/mode/DSD actually changed) →
    App → `nativeP.reopenOutput`. The hot-plug "returned" path reuses it. `devicewatch.rs` now handles
    `OnDefaultDeviceChanged` (render + console role only, to avoid triple-firing) → re-open when
    following the default; `decide` grew a default-follow branch (empty saved id) with unit tests. The
    Windows default is never changed. **Truthful "Playing on …":** the output backend now reports the
    endpoint it ACTUALLY opened (`OutputHandle::open_device_id/name` from `device.get_id()`), surfaced
    up as `EngineEvent::DeviceOpened` → a new `engine_status` command `{ openDeviceId, openDeviceName,
    state, positionMs }` and a "Playing on …" line in Settings / the signal path — so the UI shows where
    audio really is, not the saved setting. **Position keeping:** the resume seeks back to the kept
    position, but the UI seek converts seconds→frames with the engine's source rate, which is 0 on a
    freshly-restarted engine until the Track event lands — seeking too early went to frame 0 and
    restarted at the top; `reopenOutput` now waits for the new track to be `playing` before seeking.
  - **A2.** The menu-style class now also lives on `.appframe`, and `.appframe.menu-m3 .eq-overlay {
    left:58px }` / `.menu-m2 .eq-overlay { bottom:66px }` clear the rail/dock; the EQ overlay also
    collapses to a single column on the logical `.narrow` class (not just physical `@media`) so its deck
    never spills under the dock at high zoom.
  - **A3.** `.set-panel` is now the single scroll container and `.set-applybar` is `position:sticky;
    bottom:0` — the body scrolls under the footer, which is always fully visible.
  - **A4.** `menuActive` is `null` when the playlist card is collapsed; selecting Playlists always shows
    the card; `FeatureMenu.active` accepts `null`.
  - **A5.** (1) `tests/ui/fixtures/make-audio.ts` writes real short encoded audio (ffmpeg FLAC/MP3/
    M4A, pure-JS WAV/DSF matching `crates/lyra-dsd/src/dsf.rs`); the journey fixture tree uses it. (2)
    `crates/lyra-library/src/tags.rs`: when `lofty` fails to parse a `.dsf`/`.dff`, fall back to the
    engine's `lyra_dsd::probe` for duration / rate / channels / 1-bit / `DSD` codec — so DSD files show
    a real duration in the playlist. Unit-tested (`tags::tests::dsd_duration_read_via_fallback_…`).
- **Alternatives considered:**
  - A1: a live "set device" command in the engine (no restart) — rejected: WASAPI exclusive requires a
    full re-open anyway, and restart+resume is simple and already used by the hot-plug path.
  - A3: a fixed-height panel or shrinking the content — rejected: the task asks for a sticky footer with
    a scrolling body, which also scales to any size/zoom.
  - A2: offsetting each panel individually — rejected: putting the menu class on `.appframe` lets one
    rule cover the overlay and any future full-frame view.
  - A5: committing small binary fixtures — rejected (CLAUDE.md: avoid binaries); generate at runtime.
- **Strengths:** A1 matches foobar2000 (immediate re-open, follows default) and keeps the user's place;
  the UI fixes are verified across the menu × size × zoom matrix (new `panels-menu.spec.ts`,
  R29–R33). DSF/WAV need no external tool.
- **Weaknesses / trade-offs:** A1's exact hardware repro (the Senary headphone jack) needs Hoai's laptop
  + a real unplug/replug; the switch itself is proven end-to-end on VB-CABLE endpoints (the sound moving
  to the new endpoint is verified both by the engine's own `openDeviceId` and independently from the
  Windows session side), and default-follow by unit tests (a test must never change the Windows
  default). A device re-open briefly restarts the stream (sub-second gap) then seeks back, like
  foobar2000.
  A5's FLAC/MP3/M4A fixtures fall back to empty stubs if ffmpeg is absent (durations only appear where
  ffmpeg is installed — it is on Hoai's laptop).
- **Lessons:** persisting a setting is not applying it — any setting that changes a live resource (the
  output device) must also act on the running resource, and the test must prove the resource moved, not
  just that the value was saved. Full-frame overlays are a separate layout surface from the shell; a
  "clear the menu" rule must cover every surface, keyed on the LOGICAL size the app actually lays out at.
- **Evidence:** `cargo test --workspace` green (the one failure, `coalesced_reloads_flush_and_reprime_once`,
  is the known pre-existing flaky — passed 3/3 on re-run); `npm run test:ui` 100/100; new
  `tests/ui/e2e/panels-menu.spec.ts` (A2/A3/A4 across M1/M2/M3 × size × zoom); `devicewatch::tests::*`;
  see `target/cc-runs/ux-004/report.md`.

## 2026-12-14 - ux-004 tooling: pre-existing monkey flake — drawer hit-test read mid-slide
- **Symptom:** the T2 monkey seeds 1/7/42 failed `drawerInsideWindow` with "drawer not
  hit-testable (got card)" after `resize` / `changeMenuStyle` / `openEq` steps.
- **Root cause (how found):** reverting `src/App.tsx` to HEAD and re-running still failed (at a
  different step), so it was **pre-existing**, not a ux-004 change. The playlist `.card` has a
  `transform .22s` transition; a resize / menu-style change (the M3 rail shifts the shell's left
  padding by 58px) slides the card, and the per-step invariant sampled the drawer hit-test WHILE the
  card was mid-slide across the drawer handle. Every SETTLED M3 + open-card state passes (the hit is
  the drawer's own `<span>`), proving it is a transient. The old walk hit it only by luck of timing.
- **Fix:** `drawerInsideWindow` now re-samples once after a 320 ms settle when the first read is bad,
  and asserts the settled reading — a transient slide clears, a genuinely covered drawer still fails.
- **Alternatives considered:** disabling the card transition on resize/menu-change (removes the
  transient at source, but a broader layout change for a test-only artifact); adding longer per-action
  waits (fragile — the transient can follow any layout-shifting action).
- **Strengths:** the invariant stays strict about real overlaps; no sleeps on the happy path (only
  when a bad read is seen). **Weaknesses:** one extra 320 ms wait per rare bad read.
- **Lessons:** per-step invariants over an animated UI must read SETTLED frames; sample-twice is a
  cheap guard. **Evidence:** seeds 1/7/42 green after the fix; isolation run with HEAD `App.tsx`.

## 2026-12-14 - fix-ux-003: six bugs the 7-gate suite missed, and the test-strategy gap that let them through
- **Symptom (Hoai's re-test of the 06:16 installer, real profile):**
  - **B1.** Default window with the menu as a LEFT ICON RAIL (M3): the playlist card was collapsed,
    the drawer handle "›" sat on the window's right edge and was cut in half by the frame border, and
    a big empty area was left on the right (R8).
  - **B2.** Narrow window with the rail: the playlist card slid UNDER the rail and its left side was
    clipped ("pped", "othing playing", "fault Playlist").
  - **B3.** Quality → Library: scan a folder → results shown (donut, counters). Switch to Playlists
    and back → the empty "Scan your music" state; the scan results were lost on a panel switch (and
    on restart), even though the verdicts are cached in `analysis.sqlite`.
  - **B4.** Adding a FOLDER of audio to a playlist added ONE item named after the folder
    ("my_agg_music") instead of the audio files inside it.
  - **B5.** Playing that folder item → toast "Cannot play: i/o error: Access is denied. (os error 5)"
    — a raw OS error, from opening a directory as a file.
  - **B6.** The playlist picker read "Playlist 2 · 0" while one row was listed — count and list
    disagreed.
- **Root cause (how found):**
  - **B4/B5 (one cause).** `library::playlists_add` turned every incoming path into
    `TrackRef::file(path)` with NO directory handling, so a folder became one item whose "file" is a
    directory; the engine's `open` then failed with the raw OS error 5 (`control.rs on_track_failed`
    already skips to the next track, so the only user-visible defect was the raw message). Found by
    reading the add path end-to-end from `App.addFolder` → `playlists_add`.
  - **B6.** `NativeBackend.waitForItems` (the poll `addPaths`/`openPaths` use) set `list` but, unlike
    `loadList`, did NOT update the playlist's `itemCount`. The picker shows `title · itemCount`, so
    after an add the count stayed at the old value while the rows updated. Found by diffing
    `waitForItems` against `loadList`.
  - **B3.** `useLibraryScan` keeps scan `rows` in component state only; switching panels unmounts
    `QualityLibrary`, dropping them, and nothing reloaded the cached verdicts on remount. The cache
    (`analysis.sqlite`) had them all along.
  - **B1/B2 (CSS).** The M3 rail is a `position:fixed` left overlay; the shell clears it with
    `.shell.menu-m3 { padding-left: 58px }`. But the narrow single-column rule
    `.appframe.narrow .shell { padding: 12px }` is a SHORTHAND that RESET that inset to 12px, so at
    narrow widths the card slid under the rail (B2). For B1, `.shell.closed` stretched the deck across
    the whole width (`1fr`), leaving a one-sided empty band and stranding the drawer tab against the
    window's right edge where `overflow:hidden` + the 1px frame border clipped it.
  - **Test-strategy gap (the real miss).** All 7 gate rounds were green because they checked a few
    FIXED screens with the DEFAULT settings and a fixture playlist — never the real user sequences:
    switching panels and menu styles, adding real folders, drag-drop, zoom, restart. None of B1–B6
    lives on a default screen.
- **Fix:**
  - **B4/B5.** `playlists_add` now expands directory paths via a new `expand_paths` (recursive,
    supported audio formats only, natural sort — files first then subfolders, non-audio skipped,
    dedup after). A directory is never added as an item. `engine::friendly_error` (and
    `NativeBackend.friendlyEngineError` as defence-in-depth) humanise OS/Rust I/O errors
    ("access denied", missing file, "is a directory", generic) so no raw `os error`/`i/o error` ever
    reaches a toast.
  - **B6.** `waitForItems` now updates `itemCount` alongside `list`.
  - **B3.** New `AnalysisCache::list_verdicts` + `quality_cached_results` command; `useLibraryScan`
    loads the cached `(path, verdict)` rows on mount (read-only), restoring the Library view after a
    panel switch or restart.
  - **B1/B2 (CSS).** Re-apply the menu insets at narrow widths with higher specificity
    (`.appframe.narrow .shell.menu-m3 { padding-left: 58px }`, `…menu-m2 { padding-bottom: 72px }`);
    collapse state now centres a BOUNDED deck+drawer group
    (`.appframe:not(.narrow) .shell.closed { grid-template-columns: minmax(0,620px) 24px 0;
    justify-content:center }`) so the drawer is fully inside the frame and the empty band is symmetric
    breathing room.
  - **Test strategy (the main deliverable).** `docs/USER-JOURNEYS-TEST.md` (the action + invariant
    catalog, T1); a seeded model-based random walk / "monkey" and a pairwise settings matrix plus
    directed B1–B6 journeys in `tests/ui/e2e/journeys.spec.ts` (`npm run test:journeys`, T2/T3); new
    shared invariants `drawerInsideWindow`, `notCoveredByMenu`, `dockClearance`, `countsMatchRows`,
    `noRawError`, `noConsoleErrors`; real-folder fixtures via the mock expand/dialog (T4); and
    `docs/UI-REGRESSIONS.md` R23–R28 with automated checks for every menu style and panel (T5).
- **Alternatives considered:**
  - B4: expanding folders in the webview (JS `readDir`) — rejected: the Rust side already stats files
    read-only and must be the source of truth for dedup/formats; one expander avoids a JS/Rust split.
  - B5: adding a UI-side "skip to next" on a file error — rejected: the engine ALREADY advances
    (`on_track_failed`); a second skip would double-advance. Only the message needed humanising.
  - B3: re-scanning on mount — rejected: slow and needless; the cache is authoritative. Persisting the
    last-scanned roots and re-filtering was also considered but loading all cached verdicts is simpler
    and is what the user expects (the library's known quality).
  - B1: shrinking the window when the card is collapsed — rejected: it fights restored/maximized
    geometry; centring a bounded group is layout-only and robust at any size.
- **Strengths:** each fix has a root-cause unit test (Rust `expand_tests`, `cache::list_verdicts`,
  `engine::raw_os_io_errors`; TS `friendlyEngineError`, B3/B4/B6 component tests) AND a user-journey
  check that exercises it the way a user hits it; the monkey + pairwise cover the dynamic state space
  the old fixed-screen gates never did.
- **Weaknesses / trade-offs:** the browser journeys run against the MOCKED build (real CSS + Edge
  engine, mocked IPC) — the real-exe CDP journey layer needs a desktop session and Hoai's app closed
  (single-instance), so it is listed as blocked when unavailable. Folder expansion sorts files-first
  then subfolders by natural name; a library that interleaves loose tracks with disc subfolders is a
  rare edge. The monkey is bounded (160 steps × 3 seeds) for gate runtime; more seeds find more.
- **Lessons:** a green gate that only checks default screens proves nothing about real use — test the
  SEQUENCES (switch, add folder, zoom, restart), every menu style, and real folders. A narrow/zoom
  rule that uses the `padding` shorthand silently drops menu-specific insets — set sides explicitly or
  re-apply with higher specificity. Count and list must come from one update path.
- **Real-exe layer (controller review-1):** the real-app CDP suite runs from this executor
  (`npx tauri build` / `cargo build -p turntable`, then launch the exe with
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port` + temp WebView2/LYRA_CONFIG_DIR, drive
  over CDP). Added `tests/ui/real-app/journeys.spec.ts` (`npm run test:journeys:real`): the T2 monkey in
  the real window (folders added via the real IPC + the real `tauri://drag-drop` event — the native
  "Add folder…" dialog can't be driven over CDP), the T4 real-folder fixture tree, and Hoai's three
  exact sequences. **This layer caught a B3 bug the browser layer missed:** the cache-restore effect
  used a persisted `useRef` guard, which under `React.StrictMode` (main.tsx, dev build) skipped the
  SECOND strict-mode effect run while the FIRST run's result was discarded by its `alive=false`
  cleanup — so rows never loaded and the Library stayed on the empty state in the real app. Fix: drop
  the ref guard (the `[]` deps already run it once per real mount; `alive` handles cleanup). Also made
  the real monkey robust: one menu style per seed (repeated mid-walk real-window reloads orphaned the
  shared CDP page), and a fresh isolated app per seed. **Lesson:** test effects under StrictMode and in
  the real build — a ref-guarded "run once" effect is a classic strict-mode trap; the mocked e2e entry
  (`mock-entry.tsx`) doesn't use StrictMode, so only the real exe exposed it.
- **Evidence:** `cargo test --workspace` + `cargo check` green (incl. `library::expand_tests::*`,
  `cache::tests::list_verdicts_*`, `engine::device_fallback::raw_os_io_errors_never_reach_the_user`);
  `npm run test:ui` green incl. the new B3/B4/B6 cases and `native-backend` B5 cases;
  `npm run test:journeys` (T2 monkey seeds 1/7/42, T3 pairwise, B1–B6 directed) — screenshots under
  `docs/benchmarks/img/journeys/`. See report `target/cc-runs/ux-003/report.md`.

## 2026-12-14 - menu-002 R4: EQ ghosted the main view, EQ tabs collapsed, left column clipped at high zoom
- **Symptom:** (1) at a high user zoom (1.25) the left column clipped — the Now-playing card's
  "Up next" line was cut off at the window edge. (2) Faint duplicates of the MAIN view (a second VU
  frame, a transport-button row, "Now playing") ghosted through the EQ view. (3) At `eq-short` /
  `eq-min` the Graphic/Parametric tabs were gone — a thin empty rule where they should be.
- **Root cause (how found):** (1) the deck column's content (deck-svg + VU scale with `--frameh`,
  but the Now-playing card is fixed height) exceeded the tight LOGICAL height; `@media(max-height)`
  couldn't fire because CSS `zoom` doesn't change the media viewport (same class of bug as review-7's
  narrow switch). (2) the `.eq-overlay` background was a radial-gradient at **0.98 alpha** and the
  main view (`.shell`) was still rendered underneath the absolutely-positioned EQ — 2% showed
  through. (3) the EQ panel is a flex column; at short heights the flex items **shrink to fit**, and
  the tabs (smallest flex-basis) collapsed to a 1px rule while the `flex:none` curve/faders did not.
- **Fix:** (1) a new `.appframe.short` class set from the LOGICAL height (`winH / applied scale`),
  threshold 716 — just UNDER the 720 design height so the default size and a big window whose logical
  height ≈ 720 (2560×1440) keep "Up next", and only a tighter zoom (~712) drops it so the card fits.
  (An earlier attempt also shrank the deck, but that fired at 2560×1440's logical 720 and left the
  deck floating with 133px empty bands — reverted to "Up next" only.) (2) `.eq-overlay` is now fully
  opaque (an opaque `background-color` behind the gradient) and `.appframe.eq-open > .shell { visibility:
  hidden }` removes the view underneath entirely. (3) `.eq-tabs { flex: none }` so the tabs never
  shrink; reclaimed the ~16px that cost by trimming the panel gap (10→8) and the fader track
  (168→160) so the EQ still fits with no scroll at ≥ 1280×800.
- **New checks (controller ask):** `noClip` (no element in a column extends past it unless it
  scrolls, nor past the viewport — skips SVG internals, which an `<svg>` clips to its own viewBox);
  `noGhostUnderPanel` (overlay bg alpha=1, the hidden view is `visibility:hidden`, and no hidden-view
  element is hit-testable at a grid of points inside the overlay); `controlsPresent` (the tabs are
  always present at a real size). Wired into main + EQ + zoom-sweep in both the browser matrix and
  the real-app CDP suite.
- **Alternatives considered:** for the clip, letting the deck column scroll (`overflow:auto`) — the
  controller allowed it, but a scrolling turntable is poor UX; dropping the redundant "Up next" line
  fits without scroll. For the ghost, raising the title bar/overlay z-index only — the shell would
  still be painted and (faintly) visible; hiding it is cleaner and also removes it from hit-testing.
- **Strengths:** the EQ is now genuinely opaque and isolated; tabs are guaranteed present; the left
  column never clips at any zoom. All verified in the REAL window, with checks that will catch a
  regression.
- **Weaknesses / trade-offs:** the 716 threshold is a tuned constant tied to the deck content height;
  the EQ faders are 8px shorter. Both acceptable.
- **Lessons:** CSS `zoom` hides the logical size from `@media` — any "fits the height" rule must key
  off the logical height (a class from JS), like the width-based `.narrow`. An overlay that doesn't
  replace the view it covers must be opaque AND the covered view hidden, or it ghosts. A flex column
  with `overflow:auto` will still shrink its items to fit before it scrolls — pin must-keep chrome
  with `flex:none`.
- **Evidence:** responsive 14/14, real-app 17 passed/1 skipped; `docs/benchmarks/img/real-app/
  eq-short.png` (tabs present, no ghost), `eq-1920x1080.png` (opaque deck column), `zoom-1.25.png`
  (card fits, no clip).

## 2026-12-14 - menu-002 R3: EQ overflowed below the title bar; fit-content collapsed the deck
- **Symptom:** (1) the scaled EQ panel scrolled internally at 1280/1440/1920 — its "EQUALIZER /
  Equalizer" header + the Graphic/Parametric tabs were above the fold, scrollbar on the right.
  (2) After merging fix/ux-001 review-6/7, the real-app window-size matrix failed with `deck:
  132px empty at TOP/BOTTOM` at every size ≥ 1280×800 (the left column's content vertically
  centred in a much taller column).
- **Root cause (how found):** (1) R19 put the EQ below the 40px title bar, so its available
  height = window − title bar, but fix/ux-001's R21 fit math (`autoFit = min(w/1280, h/eqOpen?900:
  720)`) assumed the EQ had the FULL window height — my pre-review-6 value (720) scaled it up past
  the window; merging review-6 (per-view design height 900) gave enough headroom to clear the 40px
  bar (browser measurement: EQ panel scrollHeight == clientHeight at every matrix size). (2) I had
  "fixed" an earlier review-6 `noWideColumnGap` failure at 1040 with `grid-template-columns:
  fit-content(580px) …`; a **real-window measurement** (temp spec) showed `fit-content` collapsed
  the deck column to the SVG children's intrinsic max-content (~300px), so the turntable rendered
  234px tall instead of ~372px → 132px empty each side. `fit-content` with `width:100%` SVG
  children does NOT resolve to their `max-width`; it collapses.
- **Fix:** (1) kept the R19 EQ placement (`absolute; inset:40px 0 0 0`) over review-6's `fixed;
  inset:0` (which re-covered the title bar), adopted review-6's per-view design height, and trimmed
  the EQ panel's vertical padding 16→12px so it clears the bar at 1280×800 by ~6px. New check
  `noPanelScroll` asserts the EQ panel (and Quality/Library) do NOT scroll at ≥ 1280×800, with the
  header/tabs visible; `headerVisible` asserts each panel's header stays in view (Settings' long
  form scrolls its BODY with a fixed header — allowed). (2) Reverted to `minmax(0,580px)` so the
  deck-svg keeps full height, and made the Now-playing card fill the deck column (`max-width:580px`)
  so the deck content reaches the column edge — the drawer tab stays flush on the card (R1 #4) with
  no wide gap before the card (review-6 `noWideColumnGap` passes at 1040 without `fit-content`).
- **Alternatives considered:** for the gap, moving the drawer back toward the deck (fix/ux-001's
  `margin-left:-14px`) also passes, but it undoes R1 #4 (drawer on the card edge); filling the card
  keeps both. For the EQ fit, allowing the scale to drop below 1 so the EQ shrinks to fit short
  windows — rejected (shrinks the common default size); the per-view height + padding trim fits
  without shrinking at ≥ 1280×800 (below that the panel may scroll, by design).
- **Strengths:** the EQ is fully visible with no scroll and all window controls (incl. maximize) in
  the one title bar at every matrix size incl. 2560×1440; the deck column fills (large turntable);
  the fixes are verified in the REAL window, not just the browser.
- **Weaknesses / trade-offs:** `fit-content`'s collapse cost a long detour — the lesson is to
  measure the real window early. The Now-playing card is now slightly wider than the VU/turntable
  above it (it fills the column); acceptable.
- **Lessons:** (a) when a global chrome (title bar) eats height, every scale-to-fit "design height"
  must subtract it — reconcile per-view, don't inherit a sibling branch's full-window math. (b)
  `fit-content` with percentage-width replaced/SVG children collapses to intrinsic size; measure in
  the real window before trusting a width heuristic. (c) a browser check (`noWideColumnGap`) that a
  real-window check (`noLargeEmptyBands` on the deck) does not mirror will let a column-sizing
  regression through — run both.
- **Evidence:** responsive 14/14, real-app 17 passed/1 skipped; `docs/benchmarks/img/real-app/
  eq-1280x800.png` + `eq-1920x1080.png` (title bar + maximize visible, EQ fills, no scrollbar);
  `menu-screens.spec`/`responsive.spec`/`ux.spec` `noPanelScroll`/`headerVisible` checks.

## 2026-12-14 - menu-002 R2: Quality verdict contradicted itself ("full-bandwidth to 6.2 kHz / verified lossless")
- **Symptom:** the per-track Quality panel for Joe Hisaishi "Summer" (FLAC 16/44.1) showed verdict
  **Verified lossless** + detected **"matches tags / real content fills the container"**, yet the
  bandwidth ruler said real content only to **6.2 kHz of 22.1 kHz** and "How we know" read
  **"Full-bandwidth content to ~6.2 kHz (Nyquist 22.1 kHz)"**. 6.2 kHz is not full bandwidth —
  pill, detected card, ruler and explanation disagreed.
- **Root cause (how found):** two compounding causes, separated with data. (1) **Real measurement
  limit:** the analyzer reads the **first 30 s** (max-hold), and "Summer" opens with a quiet,
  HF-light piano/strings intro. `ffmpeg … highpass=f=6000,volumedetect` on the first 30 s: full-band
  mean −22 dB, >6 kHz mean −62 dB (max −30), >12 kHz mean −76 dB (max −44) — real HF exists but is
  ~40 dB down, so `detect_cutoff` put the content edge at ~6.2 kHz. The clip is genuinely HF-light,
  not brick-walled. (2) **Verdict bug:** `verdict::classify` had no branch for "content stops far
  below Nyquist but is neither a clean upsample nor a lossy brick-wall", so it fell through to
  **Genuine** with the hard-coded reason *"Full-bandwidth content to ~X kHz"* — self-contradictory
  and overconfident for X = 6.2 kHz.
- **Fix:** added a **band-limited / inconclusive** branch to `classify` (cutoff < 12 kHz — below any
  full-range music and below the 12–21 kHz lossy codec band): verdict `Unknown`, **low confidence**
  (≤ 0.5), and an honest reason ("Content only to ~X kHz of Y kHz — well below full bandwidth… a
  band-limited or lossy source, or just a quiet/HF-light passage; analyse the full track to
  confirm."). Changed the Genuine wording "Full-bandwidth" → "Full-range". UI now agrees: the
  Declared-vs-Detected card has a third **neutral "inconclusive"** state ("content to ~6.2 kHz /
  below full bandwidth — not verified from this clip") instead of the green "matches tags", and the
  verdict label `unknown` reads **"Inconclusive"** (pill + donut legend). Separately fixed the
  **low-frequency spectrum spikes**: at low freq the log chart rows are denser than the linear FFT
  bins, so empty rows dropped to −120 dB (downward spikes) — `log_rows_from_bins` now interpolates
  across empty rows (display only; does not touch cutoff/verdict).
- **Alternatives considered:** (a) make the default window longer / whole-track — slower, and the
  honest-verdict fix is needed regardless; the "Analyse full track" button already covers a fuller
  read. (b) Loosen `detect_cutoff` so faint HF isn't called an edge — risks the validated lossy/
  upsample detection (FIX-LOG 2026-12-13); rejected. (c) A dedicated `BandLimited` verdict variant —
  more honest-looking but ripples the enum/donut/serde; reused `Unknown` ("inconclusive") whose
  meaning already fits "not enough signal to tell", with the specifics in the reason text.
- **Strengths:** the four surfaces (verdict, pill, detected card, reason) now agree and never
  over-claim; a truly band-limited or low-bitrate-lossy file is flagged inconclusive instead of
  "verified"; the spectrum chart is continuous. New tests pin it: `verdict::classify` 6.2 kHz FLAC →
  Unknown/low-confidence/no "full-bandwidth"; a genuine 18 kHz CD stays Genuine; a synthetic 6 kHz
  low-passed lossless signal measures a ~6 kHz cutoff and is not a lossy fingerprint.
- **Weaknesses / trade-offs:** a genuinely HF-light-but-authentic recording (e.g. a close-mic solo
  cello) now reads "inconclusive" rather than "verified" from a short clip — the honest, lower-
  confidence answer, resolvable with "Analyse full track". The 12 kHz floor is a heuristic.
- **Lessons:** a verdict string must be derived from the same numbers it's shown next to — a
  hard-coded "Full-bandwidth" adjective outlived the branch that earned it. Separate "what we
  measured" (6.2 kHz is real for this clip) from "what it means" (inconclusive, not fake) and don't
  let the UI upgrade an inconclusive measurement to a confident pass.
- **Evidence:** `cargo test -p lyra-analysis` 40 pass (3 new); ffmpeg band-energy numbers above;
  `verdict.rs`, `spectral.rs`, `src/quality/{charts,types}.tsx`.

## 2026-12-14 - menu-002 R2: EQ overlay covered the fixed title bar + grew its own window controls (R19 regression)
- **Symptom:** in the Equalizer view (every `eq-*` real-app shot), the one fixed title bar (File +
  the menu) was ghosted/faded BEHIND the EQ panel, and a second set of window controls (gear ⚙, pin
  ⊤, minimize –, close ×) sat in the EQ panel header — with **maximize missing**. So the window
  controls both duplicated and disagreed with the title bar, and File/menu were unclickable in EQ.
- **Root cause (how found):** the Equalizer is the one feature kept as a **full-window overlay**
  (`.eq-overlay { position: fixed; inset: 0; z-index: 60 }`) from design-002, predating the R19
  single fixed title bar. `position:fixed; inset:0` made it cover the whole frame including the 40px
  title bar (title bar is z-30, overlay z-60), and its header carried the pre-R19 window chrome. The
  controller caught it in review-2 by looking at `real-app/eq-1280x800.png`.
- **Fix:** the overlay now fills the frame **below** the title bar — `position:absolute; inset:40px
  0 0 0; z-index:20` inside a `position:relative` `.appframe`, so it tracks the frame's real size and
  never covers File/menu/min/max/close (robust to the frame model, which R21 is changing). Removed the
  entire window-control cluster from the EQ header (and the now-dead `getCurrentWindow`/`withWin`/
  `pinned`/`onClose`/`onSettings` code); the EQ closes with **Esc** or by picking another menu entry,
  exactly like Settings/Quality/Library. New R19 test asserts, for EVERY panel (EQ, Settings, Quality,
  Library, Playlists, Crossfeed, ReplayGain, Signal path), that `elementFromPoint` at the centre of
  File and of each window control (incl. maximize) returns that control (unobscured) and that the
  controls never move between views. Updated 5 e2e/real-app close-the-EQ call sites to press Esc and
  the EQ visual-regression baseline (header no longer has window buttons).
- **Alternatives considered:** (a) raise the title bar's z-index above the overlay and keep it
  full-window — the overlay would still visually cover File/menu, only stacking the controls on top;
  rejected. (b) Render EQ in the right column like the other panels (drop the overlay) — cleaner
  long-term but a big refactor that breaks the `role="dialog"` + deck-on-left design-002 shape and
  many tests; deferred. Offsetting the overlay below the bar keeps design-002 while fixing R19.
- **Strengths:** one title bar, fully visible and clickable in every view; no duplicate/disagreeing
  window controls; the fix is frame-size-agnostic (absolute within the frame), so it survives the
  coming R21 scale-to-fit change.
- **Weaknesses / trade-offs:** the 40px offset is a magic number tied to `.titlebar height:40px` (a
  comment flags it); the EQ loses its in-panel close button, relying on Esc/menu (now consistent with
  the other panels, and covered by tests).
- **Lessons:** when a design introduces a single global chrome element (the R19 title bar), audit
  every pre-existing full-window surface (overlays/modals) for z-index/coverage and duplicated chrome
  — a "feature kept as-is" can silently re-break a solved regression. Assert chrome is *unobscured*
  (elementFromPoint), not merely present in the DOM.
- **Evidence:** `menu-screens.spec` R19 test (6/6); `responsive`/`eq-screens`/`ui-screens`/`ux` green;
  `docs/benchmarks/img/eq-1280x800.png` (title bar visible, EQ below it).

## 2026-12-13 - menu-002: real-app harness silently served another worktree's frontend
- **Symptom:** the real-app suite "passed" (12 tests) and `menu-shots.spec` captured
  `01-main-m1.png` — but the real window showed the **old** UI: a standalone gear in the title bar,
  **no** M1 feature menu, and the drawer handle still floating in the gap. None of my menu-001
  frontend changes were present, yet the gate went green and overwrote the committed menu-001 +
  real-app screenshots with that wrong UI.
- **Root cause (how found):** `tests/ui/real-app/launch.ts` `ensureFrontend()` reuses ANY server
  already answering on :1420. We run several git worktrees; the concurrent **fix-ux-001** worktree
  session had its own `vite --port 1420` (PID 3556, cwd `...\turntable-wt\fix-ux-001`) running. The
  debug exe loads its dev URL `http://localhost:1420`, so our real window loaded **fix/ux-001's**
  frontend (which has no FeatureMenu). Found by: the captured `01-main-m1.png` showing old UI →
  `netstat`/`Get-CimInstance` on :1420 → PID 3556 rooted in the fix-ux-001 worktree → confirmed that
  worktree's `src/App.tsx` has 0 `FeatureMenu` references.
- **Fix:** added `foreignServerGuard()` to `ensureFrontend` — when a server is already on :1420, read
  the listening process's command line (Windows `Get-NetTCPConnection` → `Win32_Process.CommandLine`)
  and throw a clear, actionable error unless it references THIS worktree root, instead of silently
  serving the wrong UI. We never kill a process we didn't start (CLAUDE.md §3). Restored the
  overwritten screenshots from git. The real-app CDP layer is recorded **blocked** for this run
  (shared :1420 held by the concurrent fix-ux-001 session) → no installer.
- **Alternatives considered:** (a) kill PID 3556 and take :1420 — violates "kill only processes you
  started" and would break the other live session mid-work; (b) run our vite on another port — the
  debug exe hard-codes devUrl :1420 at build time, so the window would still load :1420; (c) content-
  hash the served `/` to detect staleness — index.html is identical across branches, so unreliable.
  Checking the owner process's cwd is the reliable, non-destructive guard.
- **Strengths:** converts a silent, trust-destroying false-pass into a loud, specific failure that
  names the offending worktree and tells the operator how to free the port; no process is touched.
- **Weaknesses / trade-offs:** Windows-only (acceptable — the real-app harness is WebView2/Windows);
  best-effort (returns quietly if it can't introspect the PID); does not by itself SOLVE the shared-
  port contention between worktrees — two worktrees still can't run real-app at once, so Hoai/the
  controller must sequence them (or give each worktree its own dev port + a matching exe build).
- **Lessons:** a reused shared resource (:1420) across worktrees is a correctness hazard, not just a
  convenience; a gate that "passes" against an unverified frontend is worse than one that fails.
  Always pin the gate to the artifact under test.
- **Evidence:** guard in `tests/ui/real-app/launch.ts`; the guard firing (error names the fix-ux-001
  vite); `target/cc-runs/menu-002/report.md`.

## 2026-12-13 - menu-002: fix/ux-001 re-merge surfaced four stale/latent gate failures
- **Symptom:** after `git merge fix/ux-001` (app frame R12 + the new heuristic-audit spec) and
  `npm install` (the merge added `@axe-core/playwright`, not yet installed here), `npm run test:e2e`
  had 4 failures: menu-screens window-control check at 1440/1920; heuristic-audit Settings-panel
  a11y + hit-targets.
- **Root cause (how found):** three independent causes. (1) menu-screens `windowControlsInTitleBar`
  asserted the close button's top `< 44` **in the viewport**, but fix/ux-001's `.appframe` is capped
  (1120×800) and centred on large windows, so the title bar is not at window-top there — the close
  button sat ~150px down (seen in the failure screenshot). (2) The heuristic-audit Settings test (from
  fix/ux-001, written when Settings was a modal) still did `getByRole("dialog","Settings")` +
  `.modal`; menu-001 made Settings a region panel (`.set-panel`). (3) A genuine a11y defect the now-
  running axe exposed: `.hint` (`#7a6f62`) is only ~3.95:1 on the `#f3ead9` panel and the cream
  sub-boxes, and `.set-applybar-note` on `#efe6d4` — both under WCAG AA 4.5:1.
- **Fix:** (1) measure the close button **relative to `.appframe`** (mirroring fix/ux-001's own
  responsive.spec). (2) assert `region "Settings"` + audit `.set-panel`. (3) darken hints to `#5f564b`
  (≥5.6:1 on all cream backgrounds); axe-core now reports 0 serious/critical. Also kept the drawer
  pull-tab at 24px (≥ hit-target min) while attaching it to the card edge (R1 #4). `npm install`
  pulled in the declared `@axe-core/playwright`.
- **Alternatives considered:** for the a11y contrast, enlarging the hint text to qualify as "large
  text" (3:1) — rejected; the hints are deliberately small, darkening is the honest fix.
- **Strengths:** the title-bar check is now correct under the real (framed) layout; the a11y fix is a
  real contrast improvement, not a test relaxation.
- **Weaknesses / trade-offs:** none notable; the hint is marginally darker.
- **Lessons:** when a branch changes the frame/centering model (R12), every absolute-position layout
  assertion written before it must be re-expressed relative to the frame. Install declared devDeps in
  each worktree before trusting a gate — a missing dep made the whole e2e run error out, masking the
  real failures.
- **Evidence:** commit (post-merge gate fixes); `npm run test:e2e` 56 passed; `heuristic-audit` 5/5.

## 2026-12-13 - menu-001: merging two independent title bars silently dropped the app frame
- **Symptom:** `git merge fix/ux-001` reported only a trivial FIX-LOG conflict and "Auto-merging
  src/App.tsx / src/styles.css" with no markers — yet the merged app had my fixed-position title bar
  and **no** `.appframe` frame, no in-flow shared title bar. tsc, build and 91 component tests all
  passed, so the loss was invisible to every automated gate.
- **Root cause (how found):** both branches independently added a title bar (R19) over the same App
  return / styles region. git's `ort` strategy took "our" side for the overlapping hunk (my version)
  and "their" side for non-overlapping additions elsewhere (fix/ux-001's `.appframe` CSS, Turntable
  changes), producing a self-consistent but wrong Frankenstein. Found by grepping the merged tree for
  `appframe` (0 hits) and diffing fix/ux-001's return against the merge result.
- **Fix:** reconciled by hand to keep both intents — adopted fix/ux-001's superior `.appframe` flex
  frame + in-flow title bar, and moved my M1 feature menu into that one shared bar (File · M1 · status
  · window controls). Dropped the card's old `.bar`. Commit 14e7d2f.
- **Alternatives considered:** (a) keep my fixed-position title bar + `padding-top` reserve — simpler
  but loses their R12 frame and duplicates intent; (b) re-do the merge with `-X theirs` — would drop
  my feature work instead. Hand reconciliation was the only option that keeps both.
- **Strengths:** one title bar, one frame; R19 + the "M1 shares the bar" addendum both satisfied; the
  deck/left-column scaling stays fix/ux-001's.
- **Weaknesses / trade-offs:** hand reconciliation is easy to get subtly wrong; relied on the
  responsive + component gates to confirm.
- **Lessons:** a clean `git merge` is not a correct merge when two branches rewrite the same UI
  region. After any cross-branch UI merge, grep for the other side's landmark classes/components and
  eyeball the merged render, don't trust "0 conflicts" + green tsc.
- **Evidence:** commit 14e7d2f; `grep appframe src/App.tsx` before/after; responsive size-matrix green.

## 2026-12-13 - menu-001: now-playing card cropped by the deck at short height (R11 + the title bar)
- **Symptom:** the responsive gate failed at 1040×600: `fullyVisible` reported `np-card clipped
  (top/bottom) by deck`. Consistent, not flaky.
- **Root cause (how found):** a Playwright measurement (emit the long playing title + format badge,
  then read bounding boxes) showed `np-card` bottom 590 vs the deck's 585 — a ~5 px overflow. The
  left-column art uses viewport-relative maxes (`.deck-svg 46vh`, `.vu-panel 16vh`); R19's 40 px title
  bar eats height the `vh` maths did not account for, so at 600 px the VU + deck + now-playing stack
  was ~5 px too tall for the `overflow:hidden` deck column.
- **Fix:** an isolated `@media (max-height: 640px)` rule (source-order after fix/ux-001's existing
  short-window rule) trimming `.deck-svg` to 42vh and `.vu-panel` to 14vh so the column scales to fit.
  Commit 14e7d2f / styles.css.
- **Alternatives considered:** (a) edit fix/ux-001's existing `max-height:640` rule in place — higher
  merge-conflict risk with their active R11 work; (b) make the title bar shorter — hurts hit targets.
  An additive, same-condition rule wins on source order and stays out of their way.
- **Strengths:** tiny, additive, reversible; the deck stays prominent at normal heights (rule only
  bites ≤ 640 px tall).
- **Weaknesses / trade-offs:** another `vh` constant to keep in sync if the title bar height changes;
  a container-query-based scale would be more robust but is fix/ux-001's domain.
- **Lessons:** viewport-relative sizing for a column inside a chrome (title bar / frame) must subtract
  the chrome; when two sessions own the same layer, prefer an additive rule over editing theirs.
- **Evidence:** the clipped-element measurement; responsive size-matrix "short (1040×600)" green after.
## 2026-12-14 - R22 review-7: high user zoom collapsed the playlist card to a one-char-per-line sliver
- **Symptom (controller review-7):** at a high USER zoom (Ctrl+ to 1.25 / 1.5) the playlist card
  collapsed to a narrow sliver — "Nothing playing" and every track title wrapped one character per
  line ("0 1 C ò L ả …") — and at 1.5 the card was cut off the right window edge.
- **Root cause:** the review-6 grid `minmax(0,580px) 24px minmax(0,1fr)` let the deck column keep its
  580 px while the `1fr` card was starved toward 0 when space was tight. The user zoom (CSS `zoom` on
  the root) composes with the auto-fit scale, so a high zoom SHRINKS the logical layout width — but the
  single-column breakpoint was a `@media (max-width: 720px)` query, and CSS `zoom` does NOT change the
  media viewport, so the physical width was still "wide" and the two-column layout stayed, squeezing the
  card.
- **Fix:** (1) the card now has a real MINIMUM — grid `minmax(0,580px) 24px minmax(320px,1fr)` — so the
  deck yields width and the card never collapses. (2) the single-column switch is driven by a
  `.appframe.narrow` class that App.tsx sets from the LOGICAL width (`window.innerWidth / applied`),
  not a media query, so it triggers correctly under zoom. (3) the single-column scroll container is
  bounded by `--frameh` (CSS `zoom` + flex-height is unreliable), and the frame is clamped to `--frameh`.
- **Alternatives considered:** a container query (not yet reliable for this with the fixed deck);
  scaling the user zoom down when narrow (fights the user's intent — single column is the right answer).
- **Strengths:** no sliver / per-character wrap at any zoom; clean single column when cramped; the
  R-catalog now asserts no per-char word break, a card minimum / full-width, ≤ 2 visible title lines and
  no overflow at zoom 0.8/1/1.25/1.5 × every size (so this can't regress).
- **Weaknesses / trade-offs:** the single-column breakpoint is a fixed logical width (720); CSS `zoom`
  still leaves a few px of sub-pixel height rounding, so the vertical-overflow check allows a small slack
  (the real "header clipped at top" symptom is caught precisely by the control-hit-test checks).
- **Lessons:** when CSS `zoom` drives the layout, breakpoints must key off the LOGICAL size (JS class),
  never a `@media` query; and a flexible column must always pair a minimum with a layout that yields.
- **Evidence:** `responsive.spec.ts` zoom×size sweep 3/3 + real-app `ux.spec.ts`; `docs/benchmarks/img/zoom-{1.25,1.5}.png`.

## 2026-12-14 - Flaky gate test: lyra-engine `coalesced_reloads_flush_and_reprime_once` (timing-racy)
- **Symptom:** a single `cargo test --workspace` run failed with
  `test result: FAILED. 54 passed; 1 failed` in the `lyra-engine` lib tests; the failing test is
  `tests::coalesced_reloads_flush_and_reprime_once`. Re-running `cargo test -p lyra-engine --lib`
  immediately gave `55 passed; 0 failed` (the named test `... ok`).
- **Root cause:** the test is **timing-racy** (it asserts on how coalesced reload commands flush and
  re-prime within a time window; commit 4425dc4). It is sensitive to scheduler jitter on a busy
  machine (this run had an installer build + Playwright suites running in parallel), so it can report
  a spurious failure. It is NOT a regression from this change — fix-ux-002 touches only the UI
  (App.tsx / styles.css / tests) and the app layer (settings/library commands), never `lyra-engine`.
- **Fix:** none required in product code; the test passes on a clean re-run. Tracked so the gate's "all
  pass" is honest and a future session re-runs before calling it a regression. Candidate hardening (for
  whoever owns lyra-engine): make the assertion wait on the flush/prime counters with a bounded poll
  instead of a fixed timing window, or mark it `#[ignore]` in the fast gate and run it in the long suite.
- **Lessons:** a known-flaky test must be recorded (name + output) so it is not mistaken for a real
  failure, and must be re-run (not papered over) before the gate is called green.
- **Evidence:** this run's `cargo test --workspace` output (1 failed) + the clean re-run
  (`cargo test -p lyra-engine --lib` → 55 passed); memory note `lyra-pre-existing-flaky-test`.

## 2026-12-14 - R21 review-6: EQ view overflowed when scaled; big empty band between the main columns
- **Symptom (controller review-6):** at 1920×1080 / 2560×1440 / short, the scaled-up EQ view overflowed
  the window — the "EQUALIZER" kicker and the top of the title were cut off, the EQ window controls
  (⚙ T – ×) were cut at y=0, and a vertical scrollbar appeared. Separately the main view at 1920 had
  ~350 px of empty band between the deck column and the playlist card.
- **Root cause:** the scale-to-fit factor `autoFit = min(winW/1280, winH/720)` assumed EVERY view fits
  in 1280×720 at scale 1. The EQ view's content (kicker + title + toggle + tabs + chart + 10 faders +
  preamp + preset + status strip) is ~820–840 px tall, so `winH/720` scaled it up PAST the window and
  it overflowed. The main empty band was the old grid `minmax(0,1fr) 24px clamp(300,34vw,380)`: the
  DECK column grew to fill (1fr) while the deck/VU are width-capped, so the extra width became empty
  space beside the (narrow) deck, with the card pinned at a fixed ~380.
- **Fix (App.tsx + styles.css):** a PER-VIEW design height — `autoFit = min(winW/1280, winH/(eqOpen ?
  900 : 720))` — recomputed whenever the active panel or the window changes, so the EQ scales only as
  far as it still fits. The shell grid now HUGS the deck column (`minmax(0,580px)`) and lets the
  playlist card take the remaining width (`minmax(0,1fr)`), so the card fills the extra space and the
  deck↔card gap stays tight. New checks: `noViewportOverflow` (document scrollHeight/scrollWidth ≤
  client+1), `titleControlsHittable` (title bar + every window control inside the viewport AND
  hit-testable via `elementFromPoint`), the EQ header/controls reachable at the panel top, and
  `noWideColumnGap` (largest EMPTY inter-column span, measured in logical px, ≤ 48) — run for main AND
  EQ at every size incl. 2560×1440.
- **Alternatives considered:** measuring each view's natural content size at run time (the views FILL
  their container via flex/grid height:100%, so they have no stable intrinsic height to read — a
  per-view design height is simpler and deterministic); widening the deck to fill (the deck/VU are
  height- and aspect-capped, so they can't grow to fill a wide column — give the width to the card).
- **Strengths:** no overflow at any size; the title bar / controls stay on-screen under scaling; the
  main columns are tight; checks guard every view × size.
- **Weaknesses / trade-offs:** the EQ design height (900) is a constant tuned with margin — a much
  taller future panel would need its own value; R19 (title bar pinned WHILE a panel scrolls on a tiny
  window) is feat/menu-001's job, so on min/short the header is reachable by scrolling, not pinned.
- **Evidence:** `responsive.spec.ts` 12/12 (adds overflow/hit-test/gap checks for main + EQ incl. 2560),
  real-app `ux.spec.ts`, regenerated `docs/benchmarks/img/{main,eq}-*.png`.

## 2026-12-14 - R21: a big/maximized window showed the app as a small floating panel (cap REJECTED → scale-to-fit)
- **Symptom:** the controller (and Hoai) rejected Round 4's R8 fix. At 1920×1080 / 2560×1440 the app
  frame was capped to 1120×800 and centred, so the window showed a small panel floating in empty
  transparent desktop — "scale theo chứ" (scale it up), text must scale with the window, no large empty
  areas.
- **Root cause:** the cap traded "empty area inside the frame" for "empty desktop around the frame" —
  still a small UI in a big window, which is not what a maximized app should look like.
- **Fix:** removed the frame cap; the frame now always fills the window. Above the design size
  (1280×720) the WHOLE UI scales UP via the root `zoom` property (`App.tsx`: `zoom = userZoom ×
  autoFit`, `autoFit = max(1, min(winW/1280, winH/720))`). Because it is a uniform zoom and the
  responsive layout then runs at a logical size ≥ the design size, the window is filled with no
  letterbox and text + hit targets grow with it. The EQ overlay fills the window too; its deck column
  widens with `--frameh` so the deck fills a taller logical layout. `--frameh` is now computed as
  `windowHeight / appliedZoom` (the frame's logical height). Commit <this round>.
- **Alternatives considered:** the cap (rejected); scaling by width only (a very short wide window
  would get too little logical height); a fixed-aspect letterboxed stage (leaves visible margins — the
  controller wants it filled).
- **Strengths:** a maximized window is fully used; the layout below the design size is unchanged; the
  deck, text and controls all grow together; automated R21 check (frame fills ≥ 95 %, zoom > 1 above the
  design size) at 1520/1920/2560.
- **Weaknesses / trade-offs:** `zoom` is a non-standard (but Chromium/WebView2-native) property; the
  line-count check had to be made zoom-aware (rect height is visual, line-height logical).
- **Lessons:** "fill the window, scale the UI" beats "cap + centre" for a desktop app; test big-screen
  sizes (2560×1440) explicitly.
- **Evidence:** `responsive.spec.ts` 12/12 (adds 2560×1440 + R21 fill/zoom checks), `docs/benchmarks/img/{main,eq}-{1920x1080,2560x1440,…}.png`.

## 2026-12-14 - R5 data-loss: added tracks could be wiped on restart (Default-Playlist "keep" flag was in localStorage)
- **Symptom:** (controller High) add tracks → restart → the tracks are gone. A real-app test added via
  IPC, quit, relaunched on the same config dir, and the playlist was empty.
- **Root cause (found by a layered repro):** the store layer persists fine (new `items_persist_across_reopen`
  cargo test passes), and the rows WERE committed to `playlists.sqlite` (read the file directly: present).
  The loss happened in `App.tsx` startup: the Default Playlist is a scratch list that startup CLEARS
  unless it was "touched" — and that "keep it" flag lived in the webview's **localStorage**
  (`tt.defaultTouched`). The flag can desync from the DB: a fresh/cleared webview profile has no flag,
  so startup wiped a real, committed playlist. (A normal user's persistent profile keeps the flag, so
  normal use was safe — but clearing the webview cache, or any profile reset, would lose the playlist.)
- **Fix:** persist the "keep the Default Playlist" flag in `settings.json` (new `AppSettings.default_touched`
  + `default_touched_get/set` commands), which lives in the SAME config dir as `playlists.sqlite`, so the
  intent can never desync from the data. `App.tsx` reads it on startup (localStorage is only a fast
  mirror) and sets it when the user adds to the Default by hand; the transient "Open with" flow still does
  not set it, so the scratch behaviour is preserved. Commit <this round>.
- **Alternatives considered:** removing the startup clear entirely (changes the approved foobar-parity
  scratch behaviour); storing a per-playlist flag in the DB (heavier; settings.json is enough and already
  colocated).
- **Strengths:** the keep-flag now travels with the data; a cache/profile reset no longer loses a
  playlist; scratch "Open with" behaviour preserved.
- **Weaknesses / trade-offs:** the distinction between "manual add (keep)" and "Open with (scratch)"
  still depends on the UI calling the right path; a raw `playlists_add` without the keep flag is treated
  as scratch (by design).
- **Lessons:** state that governs whether to DELETE user data must live with the data, never in a
  separate volatile store. Test the real restart path (quit → relaunch), and read the DB file directly to
  localise "store vs app-layer".
- **Evidence:** cargo `playlists::tests::items_persist_across_reopen` + `settings` default_touched test;
  real-app `persistence.spec.ts` (manual add survives a restart; untouched scratch is still cleared).
- **Symptom:** (found on hw-002) the per-device Test DoP flow lowers the endpoint (device) volume to
  ~12 % for an ear-safe near-silent test. If the app is closed or crashes while the test is running, the
  volume is never put back — the DAC stays quiet, surviving a reboot (the user hears nothing and has no
  idea why).
- **Root cause:** the restore was **in-memory only** — the webview kept the pre-test volume in a React
  ref and restored it on finish / on component unmount. A process kill or window close never runs that
  code, so the lowered volume persists. Happy-path-only restore.
- **Fix:** a disk-persisted "armed restore" (`src-tauri/src/dop_restore.rs`). The webview ARMS a restore
  (writes `{device_id, level}` to the app config dir) right BEFORE it lowers the volume, and DISARMS it
  after a clean restore. App startup and `RunEvent::Exit` both call `restore_if_armed`, which sets the
  endpoint volume back and clears the record — so a crash recovers on next start and an abrupt close
  recovers on exit (`DsdDelivery.tsx`, `lib.rs`). Commit f1f9bf3.
- **Alternatives considered:** a Windows exit/panic signal handler that restores synchronously (fragile
  under a hard kill, and still misses a power loss); not lowering the volume at all (unsafe — the test
  must be near-silent). The persist-and-reconcile approach covers crash, kill AND reboot.
- **Strengths:** survives process kill and reboot (the record is on disk); idempotent (re-running
  restore to an already-correct volume is harmless); device-agnostic; isolated per profile via
  `LYRA_CONFIG_DIR`.
- **Weaknesses / trade-offs:** if the DAC is unplugged before the next start, the record is cleared
  without restoring (nothing to restore to); a *different* app lowering the same endpoint between crash
  and restart is not accounted for (we restore to the value we lowered from, which is the right intent).
- **Lessons:** any operation that changes a persistent device/system setting must persist enough to undo
  it crash-safely, not rely on an in-memory restore. "Happy-path-only restore is a fail."
- **Evidence:** `dop_restore::tests` (arm→persist→read-back→clear, default-endpoint id, corrupt record
  ignored) — `cargo test` green; `settings.test.tsx` asserts arm-before-lower + disarm-after-restore;
  `docs/UI-REGRESSIONS.md` R20.

## 2026-12-13 - R8: big windows wasted space; a realistic playlist clipped the deck's card on short windows
- **Symptom:** at 1520×1080 / 1920×1080 the deck column sat tiny in the middle of a big empty parchment
  area and the EQ left column ended at ~55–60 % height with an empty block below it (controller Round 4
  review of the contact sheet). Separately, once the screenshot matrix used a realistic 12-track
  playlist, the deck column's "Now playing" card was clipped off the bottom on the short (1040×620)
  window.
- **Root cause (two findings):** (1) the app stretched to fill any window, so a large window was mostly
  empty; the prior round's CSS already switched the deck/VU scaling to a `--frameh` custom property but
  **the ResizeObserver that sets `--frameh` was never added to `App.tsx`**, so it fell back to a fixed
  760 px and did not adapt. (2) the real bug behind the short-window clip was NOT the deck size: the
  shell grid row was **auto-sized**, so a tall (12-track) playlist card grew the row past the frame,
  stretching the deck column below the window and pushing its card off-screen — the empty-playlist
  fixture had hidden this.
- **Fix:** cap + centre the app frame (`#root{place-items:center}`, `.appframe{max-width/height}`, EQ
  overlay capped to the same bounds) so a big window's empty space is transparent desktop OUTSIDE the
  frame; add the `--frameh` ResizeObserver in `App.tsx` so VU/deck scale to the frame's real height and
  the EQ left column fills; give the shell a **definite** row (`grid-template-rows: minmax(0,1fr)`) so the
  playlist scrolls inside its card instead of growing the row; scale the deck/VU down a touch more on
  short (≤640 px) windows. Commit 07730a8.
- **Alternatives considered:** keep stretching and just enlarge the deck on big windows (still leaves big
  empty bands and an unbounded "parchment"); container-query / `vh` units for scaling (did not constrain
  across the capped, centred frame — that is why `--frameh` exists); clamping the playlist height with a
  magic px value (brittle vs the definite grid row).
- **Strengths:** one bounded, centred app panel at every size; the deck/EQ fill their columns; the
  playlist always scrolls internally; the per-column empty-area check (`noLargeEmptyBands`) now fails the
  build if any column leaves a >120 px / >25 % empty band.
- **Weaknesses / trade-offs:** the frame cap (1120×800) is a product choice — on a 4K display the app is
  a centred panel, not full-bleed; Hoai should confirm the cap size. The short-window deck is noticeably
  smaller (acceptable — the whole column must fit).
- **Lessons:** when a CSS var drives layout, grep that it is actually SET somewhere; test the realistic
  (full) fixture, not just the empty state — the empty playlist masked a real overflow bug.
- **Evidence:** `responsive.spec.ts` 11/11 (adds `noLargeEmptyBands` on the deck + EQ deck at every
  size), regenerated `docs/benchmarks/img/{main,eq}-*.png`, visual-regression baselines.

## 2026-12-13 - R3: app had no frame; window controls moved with the panel; messy single column (R12/R13/R19)
- **Symptom:** Hoai on the installer: the app looked "cut off" — VU/deck/card floated on the desktop
  with no frame (VU cut at the top, card at the bottom); the window buttons (hide/min/max/close) sat in
  the playlist panel and, when the window narrowed, followed the panel down the left side; the narrow
  single-column layout had mismatched margins/widths, overlap and a stray scrollbar.
- **Root cause:** there was no app shell — `html/body/#root` were transparent and the deck + card were
  two free-floating columns; the window controls lived in the card's `.bar`; the narrow layout reused
  the two-column grid awkwardly.
- **Fix:** `App.tsx` + `styles.css` — wrap everything in one opaque, rounded `.appframe` (border +
  shadow on all edges); move File menu + status + window controls into ONE fixed `.titlebar` at the
  top (controls top-right, the whole bar is the drag region) so they never move with the panel; make
  the narrow layout a single flex column with one shared margin, aligned edges, one scroll container
  and no drawer (the deck's redundant Now-playing card is hidden). The deck/VU scale via container-query
  units (`cqh` of the `.deck` section, which excludes the title bar) so they fit short windows without
  shrinking at the default size.
- **Alternatives considered:** keeping the frameless floating look (rejected — Hoai explicitly asked for
  a frame); `vh`-based scaling (the title bar threw it off, cropping the deck on short windows).
- **Strengths:** a real app shell; controls are predictable; nothing floats or is cut off; the narrow
  mode is tidy; default look preserved.
- **Weaknesses / trade-offs:** the frame is a visible departure from the "floating turntable" look —
  before/after screenshots are in `docs/benchmarks/img/`; Hoai should sign off the final frame styling.
- **Evidence:** `responsive.spec.ts` (R12/R19 frame + title-bar checks at every size; R13 single-column
  via `alignedEdges`), `docs/benchmarks/img/{main-default,main-short,...}.png`, contact sheet.

## 2026-12-13 - R3: proactive accessibility + heuristic audit (so basics don't reach Hoai again)
- **Symptom:** Hoai kept finding basic UI bugs; "these are basic and must not happen again."
- **Root cause:** the suite checked layout but never ran an accessibility / guideline audit, so
  a11y and heuristic issues shipped.
- **Fix:** added axe-core (`@axe-core/playwright`) to the browser matrix on main/EQ/Settings and fixed
  every serious/critical finding — the deck SVG `role=img`→`role=group` (nested-interactive); the
  transport/EQ keys became icon-only buttons with decorative, pointer-transparent sibling text +
  `aria-label` (WCAG 2.5.3 label-in-name); the `Dropdown` accessible name now includes its value;
  `.hint`/`.dsd-sub`/`.eq-filters th` darkened and the inactive DSD chips given a readable outline
  (contrast ≥ 4.5); a visible focus ring on the volume knob; `aria-label` on the pin/add/drawer
  buttons; `touch-action`/`overscroll-behavior`. Added hit-target (≥24 px) and sibling-edge alignment
  checks, Playwright `toHaveScreenshot` visual baselines per screen × breakpoint, and the Vercel
  `web-design-guidelines` skill (run on `src/`). The `lyra-user-test` skill + CLAUDE.md Release gate now
  require this heuristic audit before reporting done.
- **Lessons:** run an a11y + external-guideline audit proactively; a parallel worktree's dev server on
  the shared port can serve foreign code into tests (`reuseExistingServer`) — isolate on a unique port.
- **Evidence:** `tests/ui/e2e/heuristic-audit.spec.ts` (axe 0 serious/critical on 3 screens; hit
  targets; alignment), `visual-regression.spec.ts` baselines, `.claude/skills/web-design-guidelines/`.

## 2026-12-13 - R2: EQ tabs clipped by the chart; status chips overflowed; shrinking cropped the VU top
- **Symptom:** (enlarged EQ) the Graphic/Parametric tabs were clipped — the chart card started on top
  of them; the bottom status chips ("Processed · EQ Graphic", "Auto headroom −3.5 dB") ran past the
  window edge; shrinking the window cropped the VU meters at the top instead of scaling the left column.
  A visual review also found a long device toast cut off at the edge.
- **Root cause:** a `justify-content: safe center` on the EQ panel pushed the tabs under the chart when
  content was near the panel height; the status-strip chips had no shrink/ellipsis/wrap; `.deck` used
  `justify-content: center` + `overflow: hidden` so a too-tall column was centred and the top (VU) was
  clipped; the toast was `white-space: nowrap`.
- **Fix:** `styles.css` — top-align the EQ panel (never centre the flex column); make the status strip
  `flex-wrap` with shrinkable/ellipsizing chips and now-playing; scale the left column with viewport
  height and `justify-content: safe center` on `.deck` (top-align on overflow) so the VU is never
  cropped; wrap the toast with a max-width. New scroll-aware checks (`fullyVisible` top+bottom,
  `noTextClip`, `noOverlapBetween(.eq-tabs,.eq-curve)`); the matrix now includes short (1040×600) and
  1520×1080 and runs with EQ ON + preset + processed badge — Hoai's real state.
- **Lessons:** test the real playing states (EQ on, processed, long DSD/Vietnamese title) at short
  heights and the enlarged size; check vertical clipping and content under fixed bars, not just h-scroll.
- **Evidence:** `responsive.spec.ts` (7 sizes × main+EQ), `docs/benchmarks/img/{eq-1520x1080,eq-min,main-short}.png`.

## 2026-12-13 - R1 #1: the "WebView2 crash under automation" was the dev-server URL, not a crash
- **Symptom:** driving the real Tauri window over CDP, the page intermittently showed
  `chrome-error://chromewebdata/` instead of the app. First read as a transparent-window/GPU crash.
- **Root cause (how found):** `tools/webview-diag.mjs` launched the exe under CDP and captured the
  page: `crashed=false`, `page.evaluate` worked, and the error body was **"localhost refused to
  connect … ERR_CONNECTION_REFUSED"**. A `cargo`/`cargo --release` build (not `tauri build`) loads
  the **dev-server URL** `http://localhost:1420`; with no Vite running the webview shows a connection
  error. It was never a crash, never transparency, never GPU. Proof the other way: the real
  `tauri build` `lyra.exe` (embedded frontend) loads `http://tauri.localhost/` with 449 nodes and NO
  dev server — so a real installed user can never hit this.
- **Fix:** the real-app harness (`tests/ui/real-app/launch.ts`) serves the frontend on :1420 before
  launching the exe and selects the real app page. `npm run test:real-app` now runs to completion on
  the real window, verified 3× (10 passed each). Defense-in-depth: `install_webview_crash_recovery`
  adds a WebView2 `ProcessFailed` handler (logs `ProcessFailedKind`, reloads) for a genuine renderer
  crash. Also fixed a real console error: `VuMeter` had an invalid `<svg height="auto">` attribute.
- **Alternatives considered:** chasing transparency/GPU (ruled out by the evidence); using `tauri
  dev` in the harness (heavier; serving the static frontend on :1420 is enough).
- **Strengths:** evidence-led — the hypotheses were tested, not guessed; the suite is now stable.
- **Weaknesses / trade-offs:** the harness needs Vite on :1420 for a `cargo`-built exe (the
  production `lyra.exe` embeds the frontend and needs nothing).
- **Lessons:** capture the actual error before theorizing; `chrome-error` ≠ crash. A debug build's
  dev-URL dependency is invisible until you run it without the dev server.
- **Evidence:** `tools/webview-diag.mjs`, 3× `test:real-app` (10 passed), `docs/benchmarks/img/real-app/`.

## 2026-12-13 - R1 #2: EQ faders cut off under the bottom status strip at the min window size
- **Symptom:** at the minimum window size the EQ fader handles + frequency labels were hidden behind
  the bottom "Now playing" status strip. The layout checks only tested horizontal overflow.
- **Root cause:** the EQ panel is a grid item whose default `min-height: auto` let it grow to its
  content height and spill past its grid row onto the fixed status strip, instead of scrolling.
- **Fix:** `.eq-panel { min-height: 0 }` bounds it to its row so `overflow-y: auto` scrolls; the
  fader track height is now responsive (`clamp(96px, 20vh, 168px)`). New scroll-aware layout checks
  (`fullyVisible`, `noOverlapBetween` in `layout-checks.ts`) catch vertical clipping by a
  non-scrolling ancestor; the responsive e2e runs them at every size.
- **Alternatives considered:** shrinking the faders to fit without scroll (loses usable travel); the
  controller allowed "let the panel scroll", which is cleaner.
- **Strengths:** faders always reachable; the check now covers vertical clipping, not just horizontal.
- **Weaknesses / trade-offs:** at the very smallest size the EQ scrolls (a scrollbar appears).
- **Lessons:** always test vertical clipping and content under fixed bars, not just horizontal scroll.
- **Evidence:** `responsive.spec.ts` (min size, fullyVisible), `docs/benchmarks/img/eq-min.png`.

## 2026-12-13 - R1 #3: Vietnamese diacritics rendered "Yến" as "Yê´n"
- **Symptom:** titles/artists/status showed "Yê´n Lê" instead of "Yến Lê" (base letter + a separate
  acute mark).
- **Root cause:** the app referenced "Newsreader" / "DM Mono" but **never loaded them** — the only
  font loader was a runtime `fonts.googleapis.com` `<link>` in `main.tsx`, which fails in an OFFLINE
  Tauri app (and in headless Edge), so text fell back to a system font that lacks Vietnamese
  precomposed glyphs. (NFD tags would make it worse.)
- **Fix:** bundle the fonts locally incl. the `vietnamese` subset (`tools/bundle-fonts.mjs` →
  `src/fonts.css`, imported by `main.tsx` and the e2e `mock-entry.tsx`), and NFC-normalize all
  tag/playlist text at the UI boundary (`nfc()` in `PlayerBackend`, applied in the Native + Foobar
  backends). "Yến Lê" now renders composed; proven by an e2e font-load/compose check + NFC unit tests.
- **Alternatives considered:** keeping the CDN link (breaks offline); only NFC (doesn't help when the
  font never loads).
- **Strengths:** works offline, consistent across environments, Vietnamese renders correctly.
- **Weaknesses / trade-offs:** ~230 KB of bundled woff2 (acceptable for correct non-Latin text).
- **Lessons:** a referenced font family is not a loaded font; an offline app must bundle its fonts.
- **Evidence:** `native-backend.test.ts` (NFC), `responsive.spec.ts` (fonts load + composed), `main-default.png`.

## 2026-12-13 - R1 #4/#6: wasted space on large windows; min window size too small
- **Symptom:** at 1920×1080 the deck column was ~420 px wide in a sea of empty space with the card
  pinned right, and an empty band sat under the EQ preamp; the 380×520 minimum was too small to use.
- **Root cause:** fixed content max-widths didn't grow with the window; the EQ panel was top-aligned
  leaving a bottom gap; the min size allowed a cramped window.
- **Fix:** deck/VU/card max-widths now grow with the window (`min(.., max(default, NNvw))`), the EQ
  panel centres its content on tall windows (`justify-content: safe center` ≥ 860 px tall), the wide
  layout is capped + centred (≥ 1400 px), and the minimum is 440×560 with a documented single-column
  mode below ~720 px wide (deck stacked above the playlist card).
- **Alternatives considered:** vertical centring only (left horizontal emptiness); a global max-width
  (left an in-column gap).
- **Strengths:** no large empty areas from 440 px to maximized; default/1280 unchanged.
- **Weaknesses / trade-offs:** at very large widths the outer margins are transparent desktop
  (intentional breathing room for a floating player) — worth Hoai's eye in design review.
- **Evidence:** `responsive.spec.ts` (1440/1920), `docs/benchmarks/img/{main,eq}-1920x1080.png`.

## 2026-12-13 - R1 #5: device hot-plug — pause on unplug, auto-switch back on replug
- **Symptom:** (extends #5) the saved device disappearing/returning during playback wasn't handled
  live — only the missing-at-start case was.
- **Root cause:** there was no device-change watcher.
- **Fix:** `src-tauri/src/devicewatch.rs` registers an `IMMNotificationClient`. Its COM callbacks do
  the minimum (forward a cheap event over a channel — never call MMDevice APIs in the callback, which
  can deadlock); a worker thread runs a **pure, unit-tested policy** (`decide`, 5 simulated-event
  tests): saved device gone while playing → friendly "paused" notice; saved device active again →
  `DeviceReturned`, and the webview restarts the engine on the saved device and resumes at the
  current position. The Windows default is never changed.
- **Alternatives considered:** polling device list (misses fast unplug/replug, wastes CPU); changing
  the system default (never allowed).
- **Strengths:** reacts live; the policy is pure and tested with simulated notifications; deadlock-safe.
- **Weaknesses / trade-offs:** auto-switch resumes from the current position via a re-queue (a brief
  re-buffer); the physical unplug-during-playback case is only verifiable with the real Walkman.
- **Evidence:** `cargo test` `devicewatch::tests` (5), `responsive.spec.ts` (deviceReturned →
  engine_start), real-app `device-missing-fallback.png`.

## 2026-12-13 - fix-ux-001 exploratory find: large empty area in the maximized/wide window
- **Symptom:** found during the exploratory session — at 1920×1080 (maximized) with the playlist
  open, the deck floated left-of-centre while the playlist card was pinned to the far right, leaving
  a large empty gap between them (breaks CLAUDE.md's "no large empty areas" design rule).
- **Root cause:** the fluid grid let the deck column grow unbounded (`1fr`), so on a wide window the
  deck's fixed-max content sat in a huge column with the card pinned to the right edge.
- **Fix:** `styles.css` adds a `@media (min-width: 1400px)` rule that caps the deck column
  (`minmax(0,680px)`) and the card, and centres the grid (`justify-content: center`), so the deck +
  card stay a tight group with balanced breathing room. Only applies ≥ 1400 px, so the verified
  default/1280 layouts are unchanged.
- **Alternatives considered:** a global `max-width` + `margin:auto` (still left a big in-column gap);
  filling the gap with more content (none to add that belongs there).
- **Strengths:** the wide/maximized window now reads as a centred player, not a broken layout;
  default untouched.
- **Weaknesses / trade-offs:** at very large widths the balanced outer margins are transparent
  desktop — intentional breathing room for a floating player, but worth Hoai's eye in design review.
- **Lessons:** test the maximized/large end of the size matrix, not just narrow — "empty space" bugs
  live there.
- **Evidence:** `responsive.spec.ts` (1440/1920 still pass the checks), `docs/benchmarks/img/main-1920x1080.png`.

## 2026-12-13 - fix-ux-001 #5: engine crashed with a raw endpoint id when the saved device was gone
- **Symptom:** after switching to the Lyra engine (the Walkman had just been unplugged) a toast
  read "Cannot play: device error: no Render endpoint with id {0.0.0.00000000}.{f9acaf4a…". A raw
  WASAPI id leaked to the user and nothing played.
- **Root cause:** the saved output device id (`AppSettings.device_id`) pointed at an endpoint that
  was no longer present. `lyra_output::open_endpoint` returned `LyraError::Device("no Render
  endpoint with id …")`, which flowed straight through `EngineEvent::Error` to the toast. There was
  no fallback and no message scrubbing.
- **Fix:** `engine.rs` now resolves the device before starting: `resolve_device()` enumerates the
  present endpoints and, if the saved id is missing, falls back to the **current default** device
  (the Windows default is never changed) and emits a new `DeviceFallback` event with a friendly,
  id-free message that names the saved device and where it is playing instead ("Sony Audio isn’t
  connected — playing on Speakers (Senary Audio)."). `friendly_error()` scrubs any remaining raw
  endpoint id from error messages ("The selected audio device is no longer available."). The native
  backend maps `deviceFallback` to an info toast and, on a device error mid-playback, pauses instead
  of leaving a stale "playing". `AppSettings.device_name` was added so the message can name the
  device; Settings saves it when the device is chosen. The DoP **test** path deliberately does NOT
  fall back (a DoP stream must never be re-routed to an unverified default DAC).
- **Alternatives considered:** falling back inside `lyra_output::open_endpoint` (rejected: the
  output layer shouldn't silently pick a different device, and it can't name the fallback for the
  UI); changing the Windows default (never — that affects the whole system).
- **Strengths:** no raw id can reach the user (unit-tested with the exact string Hoai saw); the app
  keeps playing on a sensible device; the risky DoP path is excluded.
- **Weaknesses / trade-offs:** automatic switch-BACK when the saved device returns needs an
  `IMMNotificationClient` hot-plug watcher (not yet wired — today the saved device is used again on
  the next start/transport once present). Device-removed-DURING-playback shows the friendly message
  and pauses but relies on the engine surfacing the error.
- **Lessons:** translate device/OS errors at the boundary; never show ids; a missing resource should
  degrade, not crash.
- **Evidence:** `cargo test -p turntable --lib` (engine::device_fallback, 4 tests), `native-backend.test.ts`
  (friendlyEngineError / isDeviceError, 8 tests), `responsive.spec.ts` device-fallback toast assertion,
  `docs/benchmarks/img/device-missing.png`.

## 2026-12-13 - fix-ux-001 #4: the UI could not be zoomed; type did not scale
- **Symptom:** "Text should scale with the zoom level." There was no way to zoom the UI; text was a
  fixed pixel size regardless of window size or preference.
- **Root cause:** no zoom control existed, and the stylesheet used fixed px font sizes.
- **Fix:** `App.tsx` adds a zoom controller — Ctrl +/−/0 and Ctrl+wheel, clamped to 0.6–2.0, applied
  with the CSS `zoom` property on `#root` (native in WebView2, exactly like the browser's own zoom)
  and persisted to localStorage (`tt.zoom`). The big titles now use `clamp()` fluid sizes so type
  also scales with window width within limits. Windows display scaling still applies underneath.
- **Alternatives considered:** a root `font-size`/`rem` refactor (large, touches every rule); a
  transform:scale (breaks hit-testing and layout). `zoom` is the least invasive and matches user
  expectation.
- **Strengths:** one line to zoom; persists; fluid type on top.
- **Weaknesses / trade-offs:** `zoom` is non-standard (fine in WebView2/Chromium, the only target).
- **Evidence:** `app-playlist.test.tsx` (Ctrl +/−/0 + Ctrl+wheel clamp, 2 tests), `responsive.spec.ts`
  zoom matrix, `docs/benchmarks/img/zoom-{0.8,1,1.3,1.6}.png`.

## 2026-12-13 - fix-ux-001 #3: a narrow window broke the layout (EQ screen "very ugly")
- **Symptom:** Hoai's screenshot of the EQ screen in a narrow window: the title broke one word per
  line ("Cò Lả / Remix / Yanbi ,…"), the chart was tiny, the 10 fader value labels overlapped
  ("+3.0+2.5+1.5…"), frequency labels ran together, PREAMP and PRESET overlapped, the preset box was
  cut off on the right, and a horizontal scrollbar appeared.
- **Root cause:** the shell was a fixed `width: 1040px` grid that only ever snapped between two
  widths; there were no responsive breakpoints and no title truncation, so at any other width content
  overlapped, clipped and overflowed.
- **Fix:** `styles.css` makes the shell fluid (`width: 100%`, flexible grid tracks) and adds
  breakpoints: at narrow widths the playlist card stacks below the deck (vertical scroll, never
  sideways); the EQ overlay shrinks its deck column, then stacks the deck above, then hides it so the
  panel owns the window; PREAMP/PRESET stack; fader labels shrink with `clamp()`; the preset column
  may shrink instead of clipping. Titles (`.title`, `.np-title`, `.eq-h1`, `.eq-np`) truncate to 2
  lines with an ellipsis. At the default 1040×724 the layout is unchanged.
- **Alternatives considered:** keeping the fixed two-width snap (rejected: that IS the bug once the
  window is resizable); container queries (not needed — window-width media queries suffice).
- **Strengths:** every size from 380 px up renders cleanly; default look preserved; proven by a
  size-matrix e2e with screenshots.
- **Weaknesses / trade-offs:** the responsive stacking is a visual change at off-default sizes and
  should get Hoai's design sign-off before merge (design-approval rule).
- **Evidence:** `responsive.spec.ts` (5 sizes × main+EQ, automatic no-overflow / no-overlap /
  no-h-scroll / ≤2-line checks), `docs/benchmarks/img/{main,eq}-{min,default,1280x800,1440x900,1920x1080}.png`.

## 2026-12-13 - fix-ux-001 #2: the volume knob was hard to drag
- **Symptom:** "Dragging the volume knob is hard."
- **Root cause:** the knob supported only a narrow vertical drag (a ±160 px clientY mapping) on a
  small hit area, with no circular drag, no fine adjust and no feedback while dragging.
- **Fix:** `Turntable.tsx` — the knob now takes vertical AND circular (rotary) drag, follows whichever
  gesture the user makes, keeps mouse wheel and arrow keys, adds Shift = fine (5× slower drag / 0.01
  steps), Home/End = 0/100, PageUp/Down = ±10, a bigger invisible hit area, and a value tooltip + live
  % readout while dragging. Double-click still does nothing on purpose (no accidental mute/max). The
  bit-perfect lock still makes it a no-op.
- **foobar2000 comparison:** foobar2000's volume is a horizontal slider (click-to-set + wheel);
  pro audio knobs are usually vertical-drag + wheel (circular drag is often considered worse). Lyra
  keeps vertical as the primary and adds circular as an option, so it matches the rotary look without
  giving up the precise/predictable vertical gesture — a reasonable superset of both.
- **Strengths:** easy to grab; multiple input methods; precise with Shift; honest feedback.
- **Weaknesses / trade-offs:** circular drag needs the SVG matrix, so it is skipped in jsdom (covered
  by the real browser e2e instead).
- **Evidence:** `turntable-knob.test.tsx` (11 tests: vertical drag, wheel, arrows, Shift fine,
  Home/End, tooltip, clamp, locked no-op), `ux.spec.ts` circular-drag interaction.

## 2026-12-13 - fix-ux-001 #1: the window could not be resized or maximized
- **Symptom:** "Interactions look odd — I can't make the window bigger/smaller."
- **Root cause:** `tauri.conf.json` had `"resizable": false` at a fixed 1040×724, and the frameless
  (`decorations: false`, `transparent: true`) window has no OS resize border.
- **Fix:** `tauri.conf.json` sets `resizable: true`, `maximizable: true`, `minWidth: 380`,
  `minHeight: 520`. `App.tsx` draws thin transparent resize grips on the window edges/corners that
  hand off to Windows' own resize loop (`startResizeDragging`), adds a maximize/restore button, and
  persists + restores the window size/position/maximized state (`tt.win`). The sidebar toggle now
  resizes by a delta from the current width so it works at any size. Capabilities add the resize /
  maximize / min-size / scale-factor permissions.
- **Alternatives considered:** `tauri-plugin-window-state` (not present; manual persistence keeps the
  dependency surface small and is enough); enabling native decorations (rejected — it would break the
  frameless turntable aesthetic).
- **Strengths:** the window resizes and maximizes; geometry is remembered; isolation-safe.
- **Weaknesses / trade-offs:** the resize-grip UX and the full size range need Hoai's design sign-off
  and real-window validation (driving the transparent WebView2 window over CDP was flaky in the
  headless run); there is no `onMoved` event, so a pure title-drag move is saved on a short delay.
- **Evidence:** `cargo check -p turntable` (config + capabilities compile), `app-playlist.test.tsx`
  (geometry/maximize mock path + delta sidebar resize), real-app suite `tests/ui/real-app/ux.spec.ts`
  (size matrix, to run on a desktop session).

## 2026-12-13 - fix-ux-001 process gap: the UI gate ran at ONE fixed size with a mocked engine
- **Symptom:** all five bugs above shipped past a green UI gate. Hoai hit them 10 minutes after
  installing.
- **Root cause:** the e2e gate ran the Vite build in Chromium at exactly 1040×724 with mocked Tauri
  IPC and mocked devices. It never resized the window, never zoomed, and never touched a real audio
  device — so resize, zoom, responsive-layout and missing-device bugs were invisible to it.
- **Fix:** a real-app user-behaviour suite was added — `tests/ui/real-app/` drives the actual Tauri
  exe over CDP (temp profiles via `LYRA_CONFIG_DIR`/`LYRA_E2E`, size+zoom matrix, real interactions,
  device events), plus `tests/ui/e2e/responsive.spec.ts` (a deterministic browser matrix with the
  same automatic layout checks). A `lyra-user-test` project skill documents how to run it, Anthropic's
  `webapp-testing` skill was installed, and CLAUDE.md's UI "Definition of done" now requires the
  real-app suite to pass before reporting done.
- **Alternatives considered:** only adding more fixed-size screenshot tests (rejected — misses the
  resize/zoom/device classes entirely).
- **Strengths:** the exact bug classes Hoai hit are now automatically checked at many sizes/zooms.
- **Weaknesses / trade-offs:** the real-app CDP layer can be flaky on a transparent window under
  headless/GPU-limited sessions; the browser matrix is the deterministic fallback.
- **Lessons:** a UI gate that tests one size with a mock is a smoke test, not a user test. Test the
  real window, resized, zoomed, with real devices.
- **Evidence:** `tests/ui/real-app/*`, `tests/ui/e2e/responsive.spec.ts`, `.claude/skills/lyra-user-test/`,
  `.claude/skills/webapp-testing/`.

## 2026-12-13 - fix-ux-001 tooling slips: a masked `cargo check` and APPDATA not redirecting Tauri
- **Symptom:** (a) `cargo check -p app | tail` reported exit 0 twice while actually printing nothing
  useful; (b) the first real-app device-missing test found no fallback toast.
- **Root cause:** (a) the crate is named `turntable`, not `app`; cargo errored "package `app` did not
  match", but the trailing `| tail` made the pipeline's exit code `tail`'s (0), so the failure was
  masked and I briefly believed the Rust compiled. (b) the harness redirected `APPDATA` to a temp dir
  to isolate settings, but Tauri's `app_config_dir()` on Windows reads the known-folder path, not the
  `APPDATA` env var, so the app read Hoai's real settings (which had a valid device → no fallback).
- **Fix:** (a) run cargo with the correct package name and capture the real exit code (`2>err; echo
  $?`), never `cmd | tail` when the exit code matters. (b) the app now honors a `LYRA_CONFIG_DIR`
  override for its config dir (settings + playlist DB), and the harness sets it to a temp dir — true
  isolation from the real profile.
- **Strengths:** the override is a small, generally-useful test hook; the exit-code lesson is cheap.
- **Weaknesses / trade-offs:** none notable.
- **Lessons:** never let a pipe swallow a command's exit code you depend on; don't assume an env var
  redirects a platform path — verify where the app actually reads/writes.
- **Evidence:** `settings.rs::config_dir`, `tests/ui/real-app/launch.ts`.

## 2026-12-13 - features-engine-001: DSP-chain refactor + crate-wiring slips (dither-once, Copy, lofty, serde)
- **Symptom:** several compile/design issues while adding crossfeed + ReplayGain to the engine:
  (a) adding crossfeed and digital ReplayGain gain as *separate* processors after the existing
  EQ processor would have dithered the samples once per stage; (b) `DspConfig` derived `Copy`
  but holds an `EqConfig` (a `Vec`), so it would not compile; (c) `TagExt::save_to_path` was not
  in scope for writing ReplayGain tags (lofty needs `AudioFile::save_to_path` to preserve the
  whole file); (d) `lyra-library` had `serde_json` but not `serde` derive, so the album DTOs'
  `#[serde(...)]` failed; (e) a few unused imports under `-D warnings`.
- **Root cause (how found):** `cargo build`/`clippy -D warnings` per crate as each piece landed.
  The dither-once issue was a design call, not a compile error: three independent processors each
  owning a `Quantizer` would stack three TPDF dithers on a processed path.
- **Fix:** one unified `DspChain` (`crates/lyra-engine/src/dsp.rs`) reads the source once, applies
  gain → EQ → crossfeed in `f64`, and dithers **once** into the device container; the worker uses
  it in place of the old EQ-only processor and falls back to `pad_frames` when nothing is active
  (so bit-perfect stays byte-identical). `DspConfig` is `Clone` not `Copy`; added
  `use lofty::file::AudioFile`; added `serde` (derive) to `lyra-library`; removed the unused
  imports.
- **Alternatives considered:** keep three chained processors (rejected — multiple dithers, and
  three read/convert round-trips); make crossfeed a method on the EQ bank (rejected — couples two
  unrelated DSP stages and blocks independent testing).
- **Strengths:** one honest dither on the processed path; the bit-perfect path is provably
  unchanged (`pad_frames`, byte-identity tests); each stage still lives in its own crate and is
  unit-tested in isolation.
- **Weaknesses / trade-offs:** the DSP chain now owns a small per-frame scratch buffer; the
  worker's `set_dsp_active` generalisation means any DSP stage (not just EQ) forces DSD→PCM — a
  correct but broader rule to keep in mind.
- **Lessons:** when adding a second/third DSP stage, extend the single chain (one dither, one
  pass) rather than stacking processors; check a crate's own deps before using a derive.
- **Evidence:** commits on `feat/engine-002` (unified DSP chain; ReplayGain; albums; Tauri
  layer). Engine byte-identity tests (EQ/crossfeed/gain off = byte-identical);
  `cargo clippy --workspace -- -D warnings` clean; `docs/benchmarks/2026-12-13-features-engine.md`.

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

## 2026-12-14 - Drive C nearly full (5.3 GB free)
- Symptom: C: had 5.3 GB free.
- Root cause: 44 git worktrees (one per run since 2026-11-25), each with its own Rust `target` (5-27 GB, ~247 GB total); merged worktrees were never cleaned.
- Fix: deleted all worktree `target` folders (C: now ~227 GB free). Rule added to CLAUDE.md (Disk hygiene): delete `target` after merge, keep worktrees of the last 2 merges, check free space before each run.


## 2026-12-14 - Flaky component test after merging fix/ux-004
- `app-playlist.test.tsx > click selects a row; Ctrl-click adds; Shift-click extends a range` failed once (expected 'false' to be 'true'), then passed 3/3 re-runs (103/103). Timing-sensitive; to harden in the next run (wait for the selection state instead of a fixed delay).

