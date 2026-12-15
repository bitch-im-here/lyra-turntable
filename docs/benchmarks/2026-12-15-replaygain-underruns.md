# ReplayGain scan during playback — underruns (dsp-ui-001)

**Date:** 2026-12-15 · **Run:** dsp-ui-001 · **Branch:** feat/dsp-ui-001
**Claim under test (CLAUDE.md audio-quality item, pending from engine-002):** playing a track while a
ReplayGain scan runs on the engine's background thread produces **0 underruns**.

## Method
The REAL packaged exe (`target/release/lyra.exe`, `tauri build --no-bundle`) over CDP. A 30 s 48 kHz
tone plays on a **virtual VB-CABLE** endpoint in **WASAPI exclusive** (bit-perfect at the endpoint's
native rate), with the endpoint volume lowered to 0.1 and restored in a `finally` (CLAUDE.md §3 — the
cable is silent/virtual regardless). While it plays, a `replaygain_scan` of **60** short FLAC fixtures
runs. Throughout the scan the harness samples, every 200 ms: the engine state + position
(`engine_status`) and the deck badge's underrun marker (`Badge.tsx` renders `⚠N` in its `aria-label`
when the engine reports underruns > 0). Spec: `tests/ui/real-app/rg-underruns.spec.ts`. Raw result:
`target/cc-runs/dsp-ui-001/rg-underruns.json`.

## Result

| Endpoint | Mode | Scan files | Scan time | Playback advanced (concurrent) | Samples (all playing) | **Underruns** |
|---|---|---|---|---|---|---|
| CABLE In 16 Ch (VB-Audio) | WASAPI exclusive | 60 | 2154 ms | 2091 ms | 9 / 9 | **0** |

Playback stayed in the `playing` state for every sample and the position advanced ~2.09 s **while** the
60-file scan ran (2.15 s) — i.e. the scan and the real-time output thread overlapped for ~2 s with
**zero** underruns reported. The scan is also **read-only** on the files (proved separately: sha256
before == after, `dsp-panels.spec.ts`).

## Notes / limitations
- Underruns are observed at the UI-visible level (the engine's `underrun` event → the badge marker),
  which is the honest user-facing signal. The finer engine-level split (raw vs suppressed, by
  playing / transition / idle; CPU avg/p99; RAM) via `lyra-probe` remains an engine-level item.
- The **device-volume ReplayGain** half of the engine-002 benchmark is **not** measured here: realizing
  RG as endpoint volume is deferred pending Hoai's decision on how it composes with the live volume
  knob (see the run report + memory `rg-device-volume-vs-knob`). RG currently applies via the **digital**
  path (badge amber), which is what this run exercises.
