# dsp-ui-001 — report (review-5: ReplayGain hearing safety)

## Status
**done** — the hearing-safety hazard is fixed (silent files → 0 dB; any boost hard-capped at +12 dB),
with research vs foobar2000 + the spec, unit/component/real-exe tests, all gates green, and the
installer built last.

## The problem (controller review-5, High)
`rg-fixture.flac` (near-silent) was measured at **+37.8 dB** with peak ≈ 0.00 and applied as plain
"digital gain". Prevent-clipping cannot limit it (its cap is +∞ at peak 0). A real very-quiet file
(fade-in, room noise, quiet classical, hidden track) would be boosted ~38 dB into headphones.

## Research (CLAUDE.md root-cause rule)
- **foobar2000:** its ReplayGain DSP has a **maximum-gain cap for the realtime scanner, default +20 dB**
  — i.e. foobar2000 also clamps the boost. ([foobar2000 ReplayGain DSP](https://www.foobar2000.org/components/view/foo_dsp_replaygain/release/0.2.16))
- **EBU R128 / ReplayGain 2.0:** integrated loudness is **undefined** below the −70 LUFS absolute gate
  (implementations return "no loudness" / −inf) — a gated-out/silent file must not yield a finite huge
  gain. Reference level −18 LUFS. ([ReplayGain – Wikipedia](https://en.wikipedia.org/wiki/ReplayGain),
  [rsgain README](https://github.com/complexlogic/rsgain/blob/master/README.md))

## The fix (`lyra-core::resolve` — the one place all gain is decided, so scans AND foreign tags are safe)
1. **Silent / below-gate:** a file with peak ≤ `SILENT_PEAK` (≈ −60 dBFS) applies **0 dB**, basis
   `Silent`, shown **"silent"**.
2. **Hard safety cap:** any positive (ReplayGain + preamp) gain is clamped to **`MAX_BOOST_DB` = +12 dB**
   (safer than foobar2000's +20), flagged `capped`, shown **"capped +12 dB"**.
Both are named, documented constants (ROADMAP + the panel copy: "any boost is limited to +12 dB").

Verified in the real exe (`dsp-replaygain.png`): rg-fixture.flac shows measured GAIN 37.8 dB but
**APPLIED AS "capped +12 dB"**; the engine's `replaygain_apply(rg-fixture).gainDb` is ≤ +12.

## What changed
- `crates/lyra-core/src/replaygain.rs` — `MAX_BOOST_DB`, `SILENT_PEAK`, `GainBasis::Silent`,
  `ResolvedGain.capped`; silent + cap logic in `resolve`. `lib.rs` re-exports the consts.
- `src-tauri/src/replaygain.rs` — DTO `capped` + `silent`; basis "silent".
- `src/dsp/ReplayGain.tsx` — table shows "silent" / "capped +12 dB"; the +12 dB note in the panel copy.
- `src/styles.css` — `.rg-capped` chip.
- `tests/ui/e2e/install-mocks.ts` — resolve DTO carries capped/silent.

## Evidence (gates)

| Gate | Command | Result |
|---|---|---|
| tsc | `tsc --noEmit` | **pass** |
| Rust | `cargo test --workspace` | **pass** (0 failures) — incl. `lyra-core replaygain::tests` (silent / below-gate / +40 dB-tag→+12 / cap-includes-preamp) + `lyra-library::silent_file_scans_and_resolves_to_no_boost` |
| Component | `npm run test:ui` | **127 passed** (+1 silent/capped RG test) |
| Smoke | `npm run test:ui:smoke` | **24 passed** |
| Browser e2e | `npm run test:e2e` | **152 passed** (`e2e-r5.log`) |
| Real-app | `test:real-app` (`LYRA_GATE=1 LYRA_REALAPP_EMBEDDED=1`) | **70 passed, 2 skipped** (manual hardware) (`real-app-r5.log`) |
| ↳ RG safety (R46) | `dsp-panels.spec` | `replaygain_apply(rg-fixture).gainDb ≤ 12`; row flagged silent/capped |
| ↳ RG underruns | `rg-underruns.spec` | 0 underruns |
| Contact sheet | 3 panels × M1/M2/M3 real exe | `dsp-contact-sheet.png` — defect list empty |
| Installer | `npm run tauri build` (NSIS), built LAST | `target/release/bundle/nsis/Lyra Turntable_1.0.1_x64-setup.exe` |

## Commits (local; push is the controller's)
`4d15005` **review-5: hearing-safety cap + silent handling**. (Earlier: `ce6f71f` review-4,
`ae5f4df` review-3, `4e65ffc` merge ux-005, `9a9a5bc`/`74bda11`/`e5ad567`/`12bf9ee`.)

## Next
1. Controller: verify + push; hand Hoai the installer.
2. "silent" uses a peak threshold, not the loudness gate value directly (equivalent in practice).
   The +12 dB cap is a fixed safety policy (not user-tunable, intentional). Option A (device-volume RG)
   remains backlog.

## Sources
- [foobar2000 ReplayGain DSP (+20 dB scanner cap)](https://www.foobar2000.org/components/view/foo_dsp_replaygain/release/0.2.16)
- [ReplayGain – Wikipedia](https://en.wikipedia.org/wiki/ReplayGain)
- [rsgain README (gating / below-gate behaviour)](https://github.com/complexlogic/rsgain/blob/master/README.md)
