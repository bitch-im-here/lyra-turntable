# slsk-ui-3 report — three bugs from live use of the mem-002 build

**Status:** done. All three bugs root-caused and fixed, tested, committed. Installer built (not installed).
Branch `feat/slsk-ui`, commit `ea1cfba` (on top of `5b4e87a`). Not pushed (executor rule).

One deviation from the task, recorded below: the real-exe `tools/mem/measure-real.mjs` f/g re-measure was
**not** run because it requires a live Soulseek login/network search, which this task's hard rules forbid.
The network-free equivalent (`mem-heap.spec.ts`, synthetic 15.6k data) was run instead and a new
tab-switch heap guard added for R69.

---

## What changed

| File | Change |
|---|---|
| `src/features/soulseek/SlskSearch.tsx` | R67: drop `list` class from results `<ol>` (+guard comment). R68: `query`/`error` state, `clearFilters`, reworked state ladder (Searching / No-results-for / No-match + Clear filters / Search failed), `spin` icon in `StateCard`. |
| `src/features/soulseek/SoulseekPanel.tsx` | R69: Search tab kept MOUNTED (hidden) across tab switches via `.slsk-tabpane`. |
| `src/styles.css` | R67: `flex:none` on `.slsk-folder-dl`. R68: `.slsk-state-spinner` + reduced-motion rule. R69: `.slsk-tabpane` / `[hidden]`. |
| `src/strings.ts` | New: `slskNoResultsFor`, `slskNoResultsHint`, `slskClearFilters`, `slskSearchingTitle/Body`, `slskSearchErrorTitle/Body`. |
| `tests/ui/component/soulseek.test.tsx` | +5 tests: 4 R68 feedback states, 1 R69 tab-switch persistence. |
| `tests/ui/e2e/soulseek-rows.spec.ts` (new) | R67 row-geometry checks on real-shaped 930-file data + R68/R69 screenshot specs. |
| `tests/ui/e2e/mem-heap.spec.ts` | +1 R69 guard: 30 Search↔Downloads switches keep only the latest snapshot. |
| `docs/FIX-LOG.md`, `docs/UI-REGRESSIONS.md` (R67–R69), `CHANGELOG.md` | Documented. |

Commit: `ea1cfba fix(soulseek): search result rows, search feedback states, keep results across tab switch (slsk-ui-3 R67-R69)`.

---

## Root causes

### Bug 1 (R67) — file rows broken, two CSS faults
1. **Global rule leak.** slsk-ui-2b (commit `d8effb6`) rendered the list as `<ol className="slsk-results list">`.
   The app-wide `.list button { width:100%; display:grid; grid-template-columns:24px minmax(0,1fr) auto auto }`
   (specificity **0,1,1**) matched every `<button>` inside the results and outranked `.slsk-file-dl` /
   `.slsk-folder-dl` (**0,1,0**). So each download button became `width:100%; display:grid` — the full-width
   pink box, the ↓ in the first 24px grid cell, `.slsk-file-main` collapsed to ~0 (filename gone, badge behind
   the button, meta one word per line).
2. **Missing `flex:none` on the folder button.** After removing the leak, `.slsk-folder-dl` still lacked
   `flex:none` (unlike `.slsk-file-dl`), so on long folder paths it shrank below its own text — measured
   box **95px vs 162px** of "Download folder · N" — clipping the label, and `.slsk-folder` overflowed the
   results (**scrollWidth 576 > clientWidth 523**, clipped by `overflow-x:hidden`).

**Fix:** drop the `list` class (the list already styles itself) + add `flex:none` to `.slsk-folder-dl`.

**Why tests missed it (task asked):** the old specs asserted elements EXIST only (jsdom has no layout) on
tidy 2-file mock data with short names. The leak forces `width:100%` regardless of data, but nothing ever
measured row geometry. The new e2e feeds real-shaped data (long Windows paths, bitrate-only MP3s with no
bit-depth/rate, missing length, odd extensions `.m4a/.ape/.wv/.ogg`, 930 files) and asserts per row:
filename visible and ≥50% of row width, download button ≤40px, meta ≤1 line, name column not under the
button, folder button not shrunk/clipped, no horizontal overflow.

### Bug 2 (R68) — silent blank / mute empty states
The render ladder ended `… : !searching ? <card/> : null`, so `searching && no-rows-yet` produced `null`
(blank). The submitted query lived only inside `<SearchBar>` local state, so no card could echo it, and
there was no error state — a thrown search fell through to a misleading blank/"no results".

**Fix:** lift `query` + `error`; enumerate every state — Searching… (spinner+query, reduced-motion safe),
No results for "<query>" + hint, No files match these filters + Clear filters (`matchCount==0 && fileCount>0`),
Search failed.

### Bug 3 (R69) — results vanish on tab switch
`SoulseekPanel` rendered `{tab === "search" && <SlskSearch/>}`, so leaving Search **unmounted** it —
destroying its state and tearing down the `soulseek://search/{id}` subscription (updates stopped too).

**Fix:** keep the Search tab mounted, hidden via `[hidden]` on a `.slsk-tabpane` wrapper, instead of
unmounting. State, scroll and the live subscription survive; only a new search clears results. Chose this
over lifting all state into the panel/store: far less risk, no churn to existing `SlskSearch`-level tests,
and it holds a single capped snapshot (memory guard below).

---

## Evidence

### Tests (all green)
- `npx tsc --noEmit` — clean.
- `npm run test:ui` — **195/195 pass** (16 files), incl. `soulseek.test.tsx` 31 (was 26; +5 for R68/R69)
  and `soulseek-filter.test.tsx` 13.
- `tests/ui/e2e/soulseek-rows.spec.ts` — **3/3 pass**:
  - row geometry on real 930-file data (R67): every file row name ≥50% width, button ≤40px, meta ≤1 line,
    no overlap; folder button not clipped/shrunk; no `.slsk-group/.slsk-folder` horizontal overflow.
  - R68 screenshots (searching / not-found / filters-hide-all) with the asserted copy visible.
  - R69 kept-after-tab-switch: same row count + query after Search→Downloads→Search.
- `tests/ui/e2e/soulseek.spec.ts` (existing layout matrix) — **3/3 pass** (panel fills playlist column,
  dock fits, nothing clips, at fixed 948×760 + small-work-area) — confirms the `list`-removal and
  keep-mounted didn't regress panel layout.
- `tests/ui/e2e/mem-heap.spec.ts` — **2/2 pass** (synthetic data, no network):
  - mem-001 budget still holds: one 15.6k emit = 5.3 MB wire; accum over 10 searches **11.4%** (<20%);
    released on panel close **56.4%** (>40%); settled **6.4 MB** (<12 MB). Panel close unmounts the
    now-kept-mounted Search cleanly (no leak). Table: `target/cc-runs/mem-001/heap-profile.md`.
  - **R69 tab-switch guard** (new): heap **before 14.9 MB → after 14.3 MB, growth −4%** across 30
    Search↔Downloads switches — one snapshot, not 30.

### Screenshots (948×760) — `target/cc-runs/slsk-ui-3/`
- `search-real-923.png` — real-shaped 930-file results: name on line 1 (ellipsis), badge+meta on line 2,
  40px square download button, full "↓ Download folder · 6" / "· 7" (reviewed — no clipping/overlap).
- `searching.png` — "Searching the network…" spinner + echoed "Elvis Presley".
- `not-found.png` — "No results for "Elvis Presley"" + hint.
- `filters-hide-all.png` — DSD chip on, "Found 112 files … 0 match", "No files match these filters" + Clear filters.
- `kept-after-tab-switch.png` — results + query intact after Search→Downloads→Search.

### Installer (built last, not installed)
`target/release/bundle/nsis/Lyra Turntable_1.0.1_x64-setup.exe` (4.84 MiB, 17:10). `target/release/lyra.exe`
rebuilt 17:10 with the frontend fixes. Build log: `target/cc-runs/slsk-ui-3/tauri-build.log`
(Rust release 46s, 1 bundle). Hoai installs it herself.

---

## Not verified
- **Real-exe `measure-real.mjs` f/g** was not run: scenarios e/f/g fire a real Soulseek search in the
  built app, which needs a Soulseek login + network search — forbidden by this task's hard rules
  ("No Soulseek login/network/shares"). Substituted the network-free `mem-heap.spec.ts` (synthetic 15.6k
  churn) + a new tab-switch heap guard, which cover the same budget concern. If Hoai wants the real-exe
  numbers, that needs her authorization to log in / search the network.
- **Real Tauri-window (CDP) suite** for these screens was not run here (the deliverable screenshots use the
  browser layer at the exact 948×760 window size); the layout matrix + geometry checks run in the
  Edge/Chromium engine close to WebView2.

## Next
1. If desired, run the real-app CDP suite (`npm run test:real-app`) for the Soulseek screen under an
   authorized session for a belt-and-braces real-window check of the three fixes.
2. Consider scoping the app-wide `.list button` rule (it remains broad; the TSX comment is the only guard
   against a future element reusing the `list` class on a button container).
3. Controller: review screenshots + evidence, then push.
