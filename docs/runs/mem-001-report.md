# mem-001 — WebView2 renderer ~966 MB after a 15.6k-file Soulseek search

## Status
**done.** Root cause measured and fixed; renderer peak during a large search cut ~43–76%.
Installer built (not installed). Not pushed (per CLAUDE.md the controller pushes).

## What changed
Branch `feat/slsk-ui` (worktree `feat-slsk-ui`), committed locally (not pushed).

- `src-tauri/src/soulseek.rs` — the fix + the benchmark hooks:
  - `EMIT_FILE_CAP = 2000` + `cap_groups()` — cap the files shipped in each
    `soulseek://search/{id}` emit; true `response_count`/`file_count` preserved; new
    `SearchUpdate.truncated` flag.
  - poller coalesce keyed on emitted content `(kept, groups.len())` (not the true total),
    so an unchanged capped set isn't re-shipped every poll.
  - TEST-ONLY (`LYRA_E2E`): `soulseek_test_emit_search` command + a `LYRA_SLSK_MEMTEST_FILES`
    hook in `soulseek_search` + a running-status override — stream a synthetic N-file result
    over the REAL IPC path (no network/slskd/creds) so the real UI renders it. `emit_file_cap()`
    reads `LYRA_SLSK_EMIT_CAP` (0 = uncapped) so one binary measures before & after.
  - Rust unit tests `cap_groups_limits_files_and_reports_truncation`,
    `capped_prefix_is_stable_so_coalesce_is_sound`.
- `src-tauri/src/lib.rs` — register `soulseek_test_emit_search`.
- `src/features/soulseek/types.ts`, `SlskSearch.tsx`, `strings.ts`, `styles.css` — surface a
  "showing the first N — refine your search" hint when `truncated`.
- `tests/ui/component/soulseek.test.tsx` — truncated-hint test (+1 test).
- `tests/ui/e2e/mem-heap.spec.ts` — NEW deterministic JS-heap guard.
- `tools/mem/measure-real.mjs` — NEW real-exe memory harness (CDP + per-process working set).
- `docs/benchmarks/2026-12-16-mem-001-renderer.md`, `docs/FIX-LOG.md` (R65 / mem-001),
  `docs/UI-REGRESSIONS.md` (R65), `CHANGELOG.md`.

Commit: see `git log` on `feat/slsk-ui` (subject `fix(soulseek): cap + coalesce search emits to bound renderer memory (mem-001 R65)`).

## Evidence

### Root cause (measured, not guessed)
Un-GC'd renderer working set, real `lyra.exe` over CDP, synthetic 15 600-file stream on the
real IPC path (`tools/mem/measure-real.mjs`; raw JSON in this dir `real-mem-before.json` /
`real-mem-after.json`). **Same binary**, `LYRA_SLSK_EMIT_CAP` toggles the cap.

| stage | before (uncapped) MB | after (cap 2000) MB |
|---|---:|---:|
| idle | 86 | 86 |
| opened every panel ×2 | 112 | 112 |
| **peak during 1 search (15.6k)** | **208** | **118**  (−43%) |
| **peak during 10 rapid searches** | **983** | **236**  (−76%) |
| settled (panel closed, post-GC) | 132 | 116 |

JS heap pre-GC / post-GC after 10 searches: **694 / 11 MB → 36 / 7 MB**. Post-GC the renderer
always collapses to ~130 MB and DOM nodes/listeners return to baseline → the 966 MB is
**transient GC pressure from a 5.3 MB payload re-parsed every poll**, not a leak. Uncapped,
10 searches peak **983 MB**, reproducing the reported 966 MB.

### Tests (targeted — CLAUDE.md "Test scope")
- `cargo test -p turntable --lib soulseek::` — **pass** (incl. the 2 new cap/coalesce tests).
- `npm run test:ui` — **pass, 189 tests** (incl. the new truncated-hint test).
- `npx playwright test -c tests/ui/e2e/playwright.config.ts mem-heap` — **pass**
  (heap accumulation over 10 searches 3.4% < 20%; released on close 56% > 40%;
  settled 6.4 MB < 12 MB). Table: `target/cc-runs/mem-001/heap-profile.md`.
- `npx tsc --noEmit` — clean.
- Installer: `npm run tauri build` — **built** (exit 0, `build-installer.log`), not installed:
  `target/release/bundle/nsis/Lyra Turntable_1.0.1_x64-setup.exe` (4.81 MiB).

Raw logs/data in `target/cc-runs/mem-001/`: `real-mem-before.{md,json}`,
`real-mem-after.{md,json}`, `heap-profile.{md,json}`, `build*.log`.

## Not verified
- Could not drive a REAL Soulseek network search of 15.6k files (no login/network per the
  hard rules); the 15.6k stream is synthetic but travels the exact `app.emit` → WebView2 IPC
  path the live poller uses, and reproduced the 966 MB symptom (983 MB) uncapped.
- Absolute numbers (GPU ~190–210 MB, WebView2 browser/utility) are machine/driver specific;
  the before/after delta is the signal.
- Hoai's installed build was not measured (hard rule: never attach to her app); measured a
  fresh throwaway-profile release build instead.
- Scenarios (c) play-a-file-2-min and (d) library-scan were **not** separately profiled: the idle
  (86 MB) and all-panels (112 MB) baselines were already healthy and the Soulseek search alone
  reproduced the 966 MB symptom (983 MB), so the root cause and fix were scoped there. The VU /
  spectrum / scan-cache holders those scenarios target were not implicated by the baselines.

## Next
1. Controller: review, then push `feat/slsk-ui`.
2. Optional: a lightweight counter-only emit (no groups) once capped, so the live "Found N"
   keeps ticking without re-shipping the list — small UX gain, parked in `docs/BACKLOG-polish.md`
   candidate.
3. Optional: server-side (Rust) format filtering so quality chips cover beyond the 2000-file cap
   for very broad queries.
