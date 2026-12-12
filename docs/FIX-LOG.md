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
