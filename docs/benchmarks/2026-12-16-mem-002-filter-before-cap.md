# mem-002 — Soulseek quality filters now run before the emit cap (renderer memory re-measure)

**Date:** 2026-12-16  **Branch:** `feat/slsk-ui`  **Run:** mem-002  **Exe:** `target/release/lyra.exe`

## What changed (vs mem-001 / R65)

mem-001 caps each `soulseek://search/{id}` emit at **2000 files** to bound the WebView2 renderer.
Since R63 the quality chips filtered only in the UI — i.e. **after** the cap — so a broad query
("taylor": 15.6k files, mostly MP3) could show nothing when FLAC was turned on, because the first
2000 files held no FLAC. mem-002 moves the filter predicate into Rust and applies it to the **whole**
result set **before** the cap (`filter_result_groups`), adds `matchCount` to the emit, and adds the
`soulseek_set_search_filters` command the chips call to re-filter + re-emit the poller's cached full
result with no new network search.

The memory win of mem-001 must be preserved: the emit is still ≤ 2000 files (< 1 MB), and toggling a
chip re-filters the cached full set in Rust and ships only the capped subset.

## Method

Same harness as mem-001 (`tools/mem/measure-real.mjs`): launch the **release** exe over CDP with
throwaway profile dirs, stream a synthetic **15 600-file** result over the real
`soulseek://search/{id}` IPC path (`LYRA_E2E=1` + `LYRA_SLSK_MEMTEST_FILES=15600`, **no network /
slskd / credentials**), and sample each WebView2 process's working set by walking the launched PID's
descendant tree. Default cap (2000). mem-002 adds scenario **(g)**: fire a search and toggle the FLAC
chip **20×** during it — each toggle invokes `soulseek_set_search_filters`, which re-filters the whole
15.6k set and re-emits before the cap.

Raw data: `target/cc-runs/mem-001/real-mem-mem-002-after.json` / `.md`.

## Result (renderer working set — the mem-001 symptom metric)

| stage | renderer MB (peak / raw) | renderer after GC | gpu MB | heap MB | heap after GC |
|---|---|---|---|---|---|
| a. idle (~12s after start) | 84.9 | 83.9 | 210 | 3.7 | 2.8 |
| b. opened all panels ×2 | 111.0 | 105.3 | 211 | 6.2 | 4.2 |
| e. **PEAK during 1 search (15.6k)** | **117.2** | 117.2 | 192.5 | — | — |
| e2. after 1 search (settled+GC) | 117.7 | 112.3 | 192.5 | 8.5 | 5.7 |
| f. **PEAK during 10 searches** | **237.3** | 237.3 | 202 | — | — |
| f1. after 10 searches (settled+GC) | 234.4 | 122.5 | 197.7 | 30.9 | 7.0 |
| g. **PEAK toggling FLAC 20× during search** | **213.8** | 213.8 | 203.8 | — | — |
| g1. after FLAC toggles (settled+GC) | 128.9 | 124.0 | 186.9 | 10.5 | 7.7 |
| f2. settled (panel closed) | 126.4 | 120.7 | 197.4 | 8.5 | 6.4 |

**Peak renderer stays ≤ ~250 MB across every scenario** — including the new FLAC-toggle churn
(213.8 MB) and 10 back-to-back searches (237.3 MB). JS heap stays tiny (≤ 31 MB raw, ≤ 7.7 MB after
GC); it settles back to ~120 MB after use. This matches mem-001's "after" profile (peak ~236 MB), so
filter-before-cap did **not** regress the memory win while fixing the correctness bug (R66).

## Correctness (filter-before-cap)

Proven independently of the memory harness by the Rust unit test
`lyra-soulseek::models::tests::filter_result_groups_filters_before_cap_and_counts_matches`: a 15.6k
mostly-MP3 set with **300 FLAC files at the very end** (past the first 2000) → turning FLAC on keeps
**exactly those 300** (`matchCount == 300`), every survivor a `flac_user`. The component test
`soulseek.test.tsx` "toggling a chip calls soulseek_set_search_filters and shows the matching total"
proves the chip calls the command (no re-search) and the UI reports the Rust `matchCount`.

## Notes / limits

- The synthetic corpus is all-FLAC, so the FLAC-toggle scenario measures the **re-emit/re-filter cost
  on the full 15.6k set** (the memory-relevant part), not format selectivity; selectivity is covered by
  the Rust unit test above.
- GPU/host/browser working sets (group MB 506–757) are unchanged from mem-001 and are not part of the
  renderer-blowup symptom; only the renderer process is the mem-001/mem-002 metric.
