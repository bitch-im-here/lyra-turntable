# Long tests — 2026-12-13 (run id `long-tests-001`)

Overnight unattended run. Base commit tested: **ba5173b** (`Merge fix/underrun:
ADR-017 underrun root-cause fixes`). Branch `test/long-2026-12-13`. All device tests
on the built-in **Speakers (Senary Audio)** endpoint (WASAPI exclusive, muted) unless
noted; the CPU comparison and loopback use the **CABLE Input** virtual endpoint.
Raw data under `target/cc-runs/long-tests-001/`.

Executor: Claude Code. 16 logical CPUs. flac 1.5.0, ffmpeg 9.1. foobar2000 driven as a
**portable copy** (`target/fb2k-portable/`, own profile) — the `%APPDATA%` profile was
never touched.

---

## Test 1 — Parser fuzzing (DSF, DFF, cue, m3u, fplite, fpl, tags)

cargo-fuzz/libFuzzer needs nightly + a sanitizer runtime unreliable on MSVC, so a
**fallback mutation fuzzer** was built (`tools/lyra-fuzz`, no external deps):
deterministic xorshift mutation of a seed corpus, panics caught with
`std::panic::catch_unwind`, hangs caught with a per-iteration watchdog thread. 30 min
per parser, all 7 in parallel. Seeds: synthetic DSF ×2, corpus DFF ×2 (read-only),
synthetic cue, hand-built m3u/fplite/fpl, and 23 varied tag containers
(ALAC/AIFF/WavPack/Opus/Vorbis/AAC/FLAC).

| Parser | Iterations (30 min) | Crashes | Hangs | Rejected (handled err) |
|---|---:|---:|---:|---:|
| DSF (`lyra_dsd::open`+decode) | 1 032 846 | **0** | **0** | 1 032 829 |
| DFF (`lyra_dsd::open`+decode) | 1 028 701 | **0** | **0** | 1 028 700 |
| cue (`parse_cue`) | 1 054 947 | **0** | **0** | 0† |
| m3u (`import_m3u`) | 909 424 | **0** | **0** | 0† |
| fplite (`import_fplite`) | 910 698 | **0** | **0** | 0† |
| fpl (`import_fpl`) | 916 263 | **0** | **0** | 0† |
| tags (`read_tags`, 23 containers) | 1 038 875 | **0** | **0** | 606 972 |
| **total** | **6 891 754** | **0** | **0** | — |

† cue/m3u/fplite/fpl are **best-effort** parsers: unresolvable/garbage lines are
skipped and counted, never returned as an error (so "rejected" is 0 by design). The
meaningful signal for them is **no panic / no hang** over ~0.9–1.0 M mutated inputs
each. The binary header parsers (DSF/DFF) and the lofty tag reader correctly reject
malformed input instead of panicking.

Verdict: **PASS** — 6.89 M mutated inputs across 7 parsers, **0 crashes, 0 hangs, 0
reproducers**. Nothing to fix. Logs: `logs/fuzz-*.log`.

---

## Test 2 — Clock drift (H3.3), 10 min continuous

Method: a 660 s 44.1 kHz/16-bit source played for 600 s on the muted device with
`--tap`-free playback; each engine `Position` event (which is
`OutputStats::frames_played`, i.e. **device frames consumed**, mapped 1:1 to source
frames at 44.1 kHz) was timestamped with wall-clock and a least-squares line fit to
`frame = a + rate·wall`. The slope is the device crystal rate measured against the PC
QPC clock; the fit averages out the per-event drain jitter (~29 ms, 1σ).

| Quantity | Value |
|---|---|
| Points (1/s over 597 s) | 550 |
| Nominal rate | 44 100 Hz |
| **Measured device rate** | **44 100.22 Hz** |
| **Device-vs-wall drift** | **+4.98 ppm ± 7.07 ppm** (indistinguishable from 0) |
| Underruns during the 10-min run | **0** |
| Position clock vs device frames | 1:1 by construction (same rate) — exact |

Verdict: **PASS.** Lyra's position clock tracks device-consumed frames exactly, and
the device clock agrees with wall-clock to within measurement resolution (±7 ppm);
no drift accumulation, no underruns over 10 min. Raw: `drift.log`, `drift_result.json`.

---

## Test 6 — Forced DoP (offline verification)

A `force_dop` path was added (engine `EngineConfig.force_dop`, CLI
`lyra-play --force-dop`) so DSD is delivered as DoP even on a device that does not
advertise DoP (both local endpoints report `DoP capable: false`). The Settings UI
toggle is **not** implemented — UI changes need design + Hoai's approval first
(CLAUDE.md); steps for the UI and the Sony NW-A55 hardware confirmation are in the
plan folder HUMAN-CHECKS (H-DoP).

Unit tests: `lyra-dsd` DoP packer 8/8 pass; `lyra-engine` routing 8/8 pass (incl. 3
new `force_dop` cases). Offline capture: `lyra-play --force-dop --offline` on a DSD64
DSF produced a 176.4 kHz/S24 DoP stream (engine Format line:
`source DSD Dsd64 2 ch → device 176400 Hz 2 ch 24-bit/S24 [bit-perfect]`),
596 s / 105 153 156 frames.

| Check | Result |
|---|---|
| Marker bytes 0x05 / 0xFA alternate per PCM frame, from frame 0 | **PASS** (0 violations) |
| Marker counts equal (0x05 = 0xFA) | 52 576 578 each |
| Payload = source DSD bits (MSB-first), over carried range | **PASS** — SHA-256 `11fc53e0…` matches the decoder's canonical-prefix hash over 420 612 624 bytes |
| Trailing sub-frame remainder | 2 bytes (< 4-byte frame) correctly buffered, not emitted |

Verdict: **PASS** (offline). Hardware confirmation (DAC shows DSD64) is left for Hoai
with the Sony NW-A55. Raw: `dop_verify.json`, `dop_capture.log`.

---

## P8.2 — Loopback A/B (VB-CABLE)

The pipeline works: Lyra renders bit-perfect to **CABLE Input** (S16/44.1, 0 underruns)
and the newly-implemented `lyra-probe capture` (was a P2 stub, now wired to
`lyra_output::capture_exclusive`) captures **CABLE Output**. But a byte-exact alignment
of the capture against the golden decode failed, and a cross-correlation of the first
audio region gave NCC ≈ 0.80 (a bit-transparent cable gives ≈ 1.0) — VB-CABLE, installed
00:28 **without a reboot**, is doing an internal sample-rate conversion and is not
bit-transparent for exclusive loopback yet.

Verdict: **deferred to hardware** (allowed by the task). Hoai: reboot, set the VB-CABLE
Control Panel format to 44100/16-bit (and 24-bit), re-run. See HUMAN-CHECKS H2.1/H8.2.
Raw: `loopback_result.json`.

---

## Test 4 — CPU/RAM: Lyra vs foobar2000 (per format, 60 s)

Both engines render WASAPI-exclusive to **CABLE Input** (silent). foobar2000 = portable
copy (`target/fb2k-portable/`), output set to "CABLE Input [exclusive]" via the Beefweb
outputs API; files enqueued on its command line (`/add`). CPU% = ΔprocCPU / Δwall /
16 cores × 100, sampled 1/s (identical method both engines). `fb2k_cpu.json`.

| Format | Engine | avg CPU% | p99 CPU% | RAM max MB | start lat ms | bit-perfect |
|---|---|---:|---:|---:|---:|:--:|
| FLAC 16/44.1 | **Lyra** | 0.20 | 0.67 | 11.9 | 242 | yes |
| FLAC 16/44.1 | foobar2000 | 0.02 | 0.48 | 50.8 | 48 | — |
| FLAC 24/96 | **Lyra** | 0.19 | 0.58 | 12.9 | 257 | yes |
| FLAC 24/96 | foobar2000 | 0.05 | 0.39 | 51.3 | 215 | — |
| FLAC 24/192 | **Lyra** | 0.24 | 0.77 | 14.1 | 261 | yes |
| FLAC 24/192 | foobar2000 | 0.04 | 0.77 | 51.1 | 30 | — |
| DSD64 DFF→PCM | **Lyra** | 1.55 | 3.44 | 13.2 | 193 | no (processed) |
| DSD64 DFF→PCM | foobar2000 | 0.08 | 0.68 | 51.7 | 22 | — |

Reading (honest):
- **CPU:** Lyra uses more CPU than foobar2000 on every format (≈4–19×), so the P8.3
  "≤ foobar2000 × 1.2" target is **not met**. But both are negligible in absolute terms
  — Lyra's worst case (DSD→PCM, 1.55 % avg of 16 cores ≈ ¼ of one core; p99 3.44 %).
  foobar2000's very low figures are consistent with larger read-ahead buffering that lets
  it decode in bursts and idle; Lyra's real-time exclusive feeder tops the ring up every
  device period (steadier, slightly higher avg). A worthwhile optimisation lead, not a
  user-visible problem. _Lead for root-cause work vs foobar2000._
- **RAM:** Lyra wins clearly — ~12–14 MB vs ~51 MB working set.
- **Start latency:** Lyra higher (193–261 ms) — the ADR-017 prime-before-Start cost
  (buys 0 start underruns). foobar2000 varies (22–215 ms).
- **Bit-perfect:** Lyra PCM paths bit-perfect; DSD→PCM correctly reports *not*
  bit-perfect (a processed path, ADR-004).

## Test 3 — CPU-stress playback (FLAC 24/192 30 min + DSD64→PCM 30 min)

Each phase loops its file on the muted Speakers endpoint (WASAPI exclusive) for 30 min
under **15 background CPU loaders** (`cpu_loader.js`). `cpu_stress.json`.

| Phase | elapsed | CPU avg | CPU p99 | RAM max | underruns (c/r/s) | errors | bit-perfect |
|---|---:|---:|---:|---:|:--:|:--:|:--:|
| FLAC 24/192 | 1801 s | 0.25 % | 0.68 % | 14.4 MB | **0 / 0 / 0** | 0 | yes |
| DSD64 DFF→PCM | 1802 s | 2.47 % | 3.05 % | 13.4 MB | **0 / 0 / 0** | 0 | no (processed) |

Verdict: **PASS.** Zero underruns (counted *and* raw) over a full hour under 15-core
load, both high-rate PCM and DSD→PCM; RAM flat ~13–14 MB; PCM bit-perfect. (CPU% is of
16 cores; DSD→PCM's 2.47 % ≈ 0.4 core.) First run was discarded — the CPU loaders had
silently failed to start (Start-Process quoting bug, see FIX-LOG); this run verified 15
live loaders before trusting the numbers.

## Test 5 — Soak (ADR-012)

Target 8 h, capped by the overnight window: ran **291 min (~4 h 51 m)** on the real
muted Speakers endpoint (WASAPI exclusive), **7955 transitions** (seek/next/prev/playat
every 2.5 s) across a 10-entry mixed-rate queue, under **15 CPU loaders**, working set
sampled every 10 s (1741 samples), linear-fit slope. `soak.json` (full sample series).

| Quantity | Value |
|---|---|
| Elapsed | 291.1 min |
| Transitions | 7955 |
| CPU loaders | 15 |
| WS first / last / max | 13.38 / 16.22 / 18.34 MB |
| **Memory slope** | **0.0028 MB/min** (≈0.17 MB/h) → memTrendOk **true** |
| **Underruns counted / raw / suppressed** | **0 / 0 / 0** |
| Underrun events / errors / panics | 0 / 0 / none |

Verdict: **PASS.** Over ~5 h and ~8 k transitions under heavy CPU load on the real
device: **0 underruns** (audible and raw), **no memory growth** (slope ≈ 0), no errors,
no panic. This is the strongest confirmation of the ADR-017 underrun fix and ADR-012
stability goals to date. Not the full 8 h (ran the window that fit before the 08:15
hard stop); ≥ 4 h target met.
