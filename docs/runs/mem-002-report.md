# mem-002 report — filter the quality chips BEFORE the 2000-file emit cap (R66)

**Status:** `done`

Follow-up to mem-001 (controller review). mem-001 caps each `soulseek://search/{id}` emit at 2000
files; since R63 the quality chips filtered only in the UI (after the cap), so a broad query
("taylor": 15.6k, mostly MP3) could show nothing with FLAC on when the first 2000 held no FLAC —
breaking R63. Fixed: filtering now runs in Rust on the FULL result before the cap, with a new
`matchCount` and a `soulseek_set_search_filters` command the chips call. Memory stays bounded.

## What changed

**Commit** `9887d71` — fix(soulseek): filter quality chips before the 2000-file emit cap (mem-002 R66)

Backend (Rust):
- `crates/lyra-soulseek/src/models.rs` — `SearchFilters::is_active()`, `matches_result()` (same rules
  as `filter.ts`, operating on a grouped `ResultFile`), and `filter_result_groups(groups, filters) ->
  (Vec<ResultGroup>, match_count)` which filters a full grouped set and counts matches. `matches` is
  refactored to share one predicate (`matches_attrs`).
- `src-tauri/src/soulseek.rs` — per-search `SearchHandle { cancel, filters, latest, meta }`. The poller
  groups the FULL unfiltered result, caches it on the handle, and each emit applies the active filters
  BEFORE the cap via the new `build_update` helper. `SearchUpdate` gains `match_count`. New command
  `soulseek_set_search_filters({id, filters})` stores the filters and re-emits from the cached full
  result (no re-search). mem-001's coalesce (key = emitted content) is preserved. The synthetic
  `spawn_fake_emitter` / test hooks register a handle too so the memory benchmark can toggle filters.
- `src-tauri/src/lib.rs` — register the new command.

Frontend:
- `src/features/soulseek/types.ts` — `SearchUpdate.matchCount`; `SlskIo.setSearchFilters`.
- `src/features/soulseek/io.ts` — wire `setSearchFilters` to the new command.
- `src/features/soulseek/filter.ts` — `uiToBackendFilters(UiFilters) -> SearchFilters`.
- `src/features/soulseek/SlskSearch.tsx` — on a chip change, push `setSearchFilters(id, mapped)`; keep
  the search subscription open after `finished` so a toggle re-emit is received; counts come from Rust
  (`matchCount` + shipped count); "showing N of M matching files" hint.
- `src/strings.ts` — `slskTruncatedMatch` string.

Tests / tooling / docs:
- `crates/lyra-soulseek/src/models.rs` — 3 unit tests (is_active; matches_result parity with the chips;
  filter-before-cap on a 15.6k mostly-MP3 set with 300 trailing FLAC → exactly 300 kept).
- `tests/ui/component/soulseek.test.tsx` — new test "toggling a chip calls soulseek_set_search_filters
  and shows the matching total"; mock gains `setSearchFilters`.
- `tests/ui/component/soulseek-filter.test.tsx`, `tests/ui/e2e/install-mocks.ts` — mock wiring for the
  new command.
- `tools/mem/measure-real.mjs` — scenario (g): toggle FLAC 20× during a search.
- `docs/FIX-LOG.md` (R66), `docs/UI-REGRESSIONS.md` (R66), `CHANGELOG.md`,
  `docs/benchmarks/2026-12-16-mem-002-filter-before-cap.md`.

## Evidence

**Correctness — filter runs before the cap (the R66 fix):**
- `cargo test -p lyra-soulseek --lib` → **50 passed, 0 failed**. Key test
  `filter_result_groups_filters_before_cap_and_counts_matches`: 15.6k mostly-MP3 with **300 FLAC at the
  very end** (past the first 2000) → FLAC-on keeps **exactly 300** (`match_count == 300`), every survivor
  a `flac_user`; no active filter → full set, full count. Predicate parity test
  `matches_result_mirrors_the_chip_rules` mirrors `filter.ts` (FLAC/DSD union, lossless+DSD, min
  bit/rate drop missing attrs, filename-ext fallback).
- `cargo test -p turntable --lib soulseek::` → **4 passed, 0 failed** (cap/coalesce unchanged).
- `npm run test:ui` → **190 passed, 0 failed** (16 files). Includes the new mem-002 component test and
  the existing R63 "toggle FLAC hides DSF instantly / un-toggle restores" test (still green — the UI
  second pass is unchanged).
- `npx tsc --noEmit` → clean.
- `cargo clippy -p turntable -p lyra-soulseek --lib` → no new warnings from mem-002 code. (Two
  pre-existing `turntable` warnings remain, both on HEAD and untouched by this run: a nested `if let` in
  the mem-001 memtest hook and a `u % 2 == 0` in `gen_fake_groups` flagged by a newer clippy lint.)

**Memory win preserved (mem-001 not regressed):**
- JS-heap guard `tests/ui/e2e/mem-heap.spec.ts` → **1 passed**: accum over 10 searches **10.7%**
  (< 20%), released on close **56.4%** (> 40%), settled heap ~6.4 MB (< 12 MB). Raw:
  `target/cc-runs/mem-001/heap-profile.{json,md}`.
- Real-exe re-measure (`tools/mem/measure-real.mjs`, release `target/release/lyra.exe`, 15.6k synthetic,
  10 searches + **FLAC toggled 20× during a search**) — renderer working set (the mem-001 symptom):

  | stage | renderer MB (peak) | after GC | heap MB |
  |---|---|---|---|
  | 1 search (15.6k) | **117.2** | 117.2 | — |
  | 10 searches | **237.3** | 237.3 | — |
  | FLAC toggled 20× during a search | **213.8** | 213.8 | — |
  | settled (panel closed) | 126.4 | 120.7 | 8.5 |

  Peak renderer stays **≤ ~250 MB** across every scenario, matching mem-001's "after" profile. Raw:
  `target/cc-runs/mem-002/real-mem-mem-002-after.{json,md}`; table
  `docs/benchmarks/2026-12-16-mem-002-filter-before-cap.md`. No stray `lyra.exe` left after the run; no
  network/slskd/credentials used (test-only `LYRA_E2E` + `LYRA_SLSK_MEMTEST_FILES` hook).

**Installer (built last, NOT installed):**
- `npm run tauri build` → exit 0. `target/release/bundle/nsis/Lyra Turntable_1.0.1_x64-setup.exe`
  (4.84 MiB, built 16:09). Hoai installs it herself (CLAUDE.md §3) — not installed by this run.

## Hard rules honoured
No reads/writes of Hoai's Lyra (`%LOCALAPPDATA%\Lyra Turntable`) or her slskd
(`%APPDATA%\com.hoai.turntable\soulseek`); throwaway profile dirs only. No Soulseek
login/network/shares, no Credential Manager reads, no audio out, `C:\SoulSeek_Music\complete`
untouched. The test-only emit hook stays gated by `LYRA_E2E`. `git push` not run.

## Not verified
- The full release gate (whole size/zoom matrix, exploratory, contact sheets) was **not** re-run — per
  CLAUDE.md "Test scope" this is a targeted change (Soulseek search filtering), so only the Soulseek
  layout e2e (`soulseek.spec.ts`, 3 passed) + the tests above were run.
- The real-exe memory harness streams a **synthetic all-FLAC** corpus, so the FLAC-toggle scenario
  measures the re-filter/re-emit cost on the full 15.6k set (the memory-relevant part), not format
  selectivity; selectivity is proven by the Rust unit test instead.

## Next
1. Controller: verify the numbers against the raw files and push.
2. Optional: a real-exe test that drives a mixed-format synthetic corpus through
   `soulseek_set_search_filters` to assert the shipped set is FLAC-only end-to-end (today proven at the
   Rust unit level + the component level).
3. Optional: surface `matchCount == 0 && fileCount > 0` as the "No files match these filters" empty
   state end-to-end in a real-app test (component-covered today).
