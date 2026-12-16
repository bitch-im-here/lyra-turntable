# slsk-ui-2b — four live-use Soulseek bugs (R61–R64)

**Status:** `done`. All four bugs root-caused and fixed; targeted tests green; installer built (not installed).

Branch `feat/slsk-ui` (worktree `feat-slsk-ui`). Hoai's running Lyra (PID 21880) and her slskd
(PID 8920) were never touched; no login, no shares, no audio, no reads of Credential Manager.

## What changed

- `d8effb6` fix(soulseek): persist on/off + autostart, UI chip filtering, search perf (R61-R64)
- `7ee3a08` docs(soulseek): FIX-LOG, UI-REGRESSIONS R61-R64, CHANGELOG for slsk-ui-2b

Files:
- Backend: `src-tauri/src/settings.rs` (persisted `soulseekEnabled` + `set_soulseek_enabled` + test),
  `src-tauri/src/soulseek.rs` (`username` in status, `status_of`, persist on enable/disable,
  `autostart`), `src-tauri/src/lib.rs` (call `soulseek::autostart` at setup).
- Frontend: `src/features/soulseek/filter.ts` (new — `filterGroups`/`fileMatches`/`capGroups`),
  `SlskSearch.tsx` (isolated `SearchBar`, UI filtering, capped+memoised `SlskResults`, coalescing),
  `SlskSettings.tsx` (username on Account), `types.ts` (`username`, `needsSetup = !hasCredentials`),
  `strings.ts`, `styles.css` (themed scrollbar, no h-scroll, truncation).
- Tests: `tests/ui/component/soulseek-filter.test.tsx` (new), `soulseek.test.tsx` (updated),
  `tests/ui/e2e/install-mocks.ts` (username mock).

## Root causes (confirmed in code)

- **R61 (setup shows again after relaunch).** The enabled state was in-memory only
  (`enabled = supervisor.is_some()`); nothing was persisted and nothing restarted slskd at launch.
  The gate was `needsSetup = !enabled || !hasCredentials`, so every relaunch (always `enabled:false`
  until re-enabled) fell into setup even though the credentials were in Credential Manager. → Persist
  `soulseekEnabled` in settings.json; `autostart()` starts slskd in the background at launch when on
  + creds; gate is now `needsSetup = !hasCredentials`. Creds+off shows the tabs with the header Off
  toggle + the Search "Start it" CTA. Added `username` to `soulseek_status` (password never).
- **R62 (laggy typing) + R64 (slow scroll) — same area.** `query` lived in `SlskSearch`, directly
  above the results `<ol>`, and all 15 633 `FileRow`s were mounted at once (no windowing, not
  memoised). So every keystroke re-rendered the entire list. → The input is an isolated memoised
  `SearchBar` with local state (search runs only on Enter/button); the list is capped (`capGroups` +
  "Show more") and memoised (`SlskResults`); live updates coalesced (leading-edge throttle ≤4/s).
- **R63 (chips don't filter).** The chips were applied only at search-start (passed to the backend
  once), and slskd does not filter by format — so toggling FLAC after results arrived did nothing. →
  Filtering moved to the UI (`filterGroups` in a `useMemo`): toggling re-filters instantly with no
  re-search, runs on every live update, and the backend search is now unfiltered so un-toggling
  restores hidden files. "N of M files match" line added.

## Evidence

**Component tests** — `npm run test:ui` (vitest, jsdom): **188 passed / 0 failed** (16 files),
including the 24 Soulseek tests and the 13 new `soulseek-filter.test.tsx` tests. Key new/updated:
- `needsSetup is true only until credentials are stored (R61)`,
  `tabs + Turn-on when creds+off (R61)`, `stored username in the Account row (R61)`.
- `filters the CURRENT results in the UI when a chip is toggled — no re-search (R63)` (toggle FLAC →
  DSF row gone, `io.search` still called once; un-toggle → DSF back).
- `renders FEWER than 200 rows for a 15 750-file result (R64)`,
  `typing after results are shown does not re-search or re-render siblings (R62)` (sibling Deck
  render-counter stays flat; `io.search` called exactly once while typing 3 characters).
- `fileMatches` / `filterGroups` / `capGroups` unit tests.

**Rust** — `cargo check -p turntable` clean; `cargo test -p turntable --lib`: **58 passed / 0 failed**,
incl. new `settings::tests::soulseek_enabled_defaults_false_and_round_trips` (default off, camelCase
round-trip, pre-fix file loads off) and existing `soulseek::tests::*`.

**Browser layer** — Soulseek spec `tests/ui/e2e/soulseek.spec.ts` (Vite build + mocked IPC, Edge):
**3 passed** — the mandatory layout checks at 948×760 and the small-work-area fallback
(`panelRightEdgeAligned`, `tightSideMargins`, `noHorizontalScroll`, `noClip`,
`noOverflowBeyondWindow`, `noOverlap`, dock-fits) across setup + all three tabs, and the screenshot
pass. Confirms R64's "no horizontal scrollbar / no overflow" on the results.

**Typecheck** — `npx tsc --noEmit` clean.

### Before / after numbers (measured)

Measured in jsdom (throwaway test, now removed) by rendering the 15 750-file mock result:

| | rows mounted (`.slsk-file`) | render time (jsdom) |
|---|---|---|
| **Before** (old design re-rendered the whole list per keystroke) | 15 750 | ~1337 ms |
| **After** (capped list) | 116 | ~11 ms |

So the results DOM drops from 15 750 file rows to 116 (≈ **120 total rows**, well under the 200-row
target), a ~118× smaller render. More importantly, in the new design **typing re-renders the list
zero times** — each keystroke re-renders only the one input (`SearchBar`); the list renders once per
search (~11 ms, capped), not per keystroke. (jsdom times are not browser times; the row-count
reduction and the "0 list re-renders per keystroke" are the solid results — the latter is asserted by
the sibling render-counter test.)

**Screenshots (948×760, mocked)** in `target/cc-runs/slsk-ui-2b/`:
- `reopen-on-tabs.png` — relaunch with creds + ON → opens on the tabs (Search), header "On".
- `reopen-on-connected.png` — Settings → Account shows `hoai_listens · Connected` (username surfaced,
  password note only).
- `reopen-off-turnon.png` — relaunch with creds + OFF → tabs (not setup), header "Off", Search shows
  "The Soulseek engine isn't running… Start it".

**Installer** — `npm run tauri build`: exit 0,
`target/release/bundle/nsis/Lyra Turntable_1.0.1_x64-setup.exe` (4.82 MiB). **Not installed** (per
task + CLAUDE.md §3). Build log: `target/cc-runs/slsk-ui-2b/tauri-build.log`.

## Not verified / limitations

- **Real-exe autostart at launch** (R61 end-to-end in the packaged app) was not run here: it needs a
  real desktop session + a real slskd + real credentials, which the hard rules forbid touching
  (Hoai's live slskd/creds). The autostart path is covered by: the persisted-flag Rust test, the
  code wiring (`lib.rs` setup → `soulseek::autostart` → `enable_inner`), and the mocked
  creds+on/creds+off gating + screenshots. Suggest Hoai confirms once on her machine (quit with the
  plugin on → reopen → it should connect without the setup form).
- **Virtual scrolling** was intentionally not added (cap + "Show more" instead) to avoid a new dep /
  absolute-positioning churn against the approved design. If deep paging through 15k results is ever
  wanted, a windowed virtualizer is the follow-up.
- Full release gate (whole size/zoom matrix, real-app CDP suite, exploratory, contact sheets) was
  **not** run — per CLAUDE.md "Test scope" this change was tested with the related suites only.

## Next

1. Hoai: confirm the real-app relaunch behaviour (plugin on → reopen → auto-connects, no setup).
2. Optional: windowed virtualization if infinite-scroll through very large results is desired.
3. Optional: pass bit-depth/sample-rate minimums to the backend too (narrows the payload) while
   keeping format chips UI-side — only if payload size ever becomes an issue.
