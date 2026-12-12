# Underrun fix — before/after benchmark (2026-12-12)

Task `fix-underrun-001` (branch `fix/underrun`). This measures the ADR-017 fix against
the `diag-underrun-001` baseline, on the **same device, scenarios and repeats**, muted.

- **Device:** Speakers (Senary Audio), the built-in laptop codec. WASAPI **exclusive**,
  event-driven. Device period 8–10 ms, buffer = one period (384–1920 fr).
- **Method:** `lyra-play --mode exclusive --script …` driven headless, endpoint **muted**
  via `lyra-probe mute on` and restored in a `trap` (Sound rule; `previousMute=false`
  verified, unmuted at the end). Every run writes a `LYRA_DIAG` CSV; metrics are computed
  from those CSVs by `analyze.cjs` (raw vs counted vs suppressed, split by engine intent).
- **Suite / raw data:** `target/cc-runs/fix-underrun-001/suite.sh`, `suite.log`,
  `raw/*.csv`, `analysis.json`. Charts: `docs/benchmarks/img/underrun-fix-*.svg`.
- **Before column:** from `docs/benchmarks/2026-12-12-underrun-diagnosis.md`
  (`diag-underrun-001`), same device and scripts.
- **Counted** = ring-empty while the engine is *active* (playing, decoder loaded) and
  outside a deliberate flush/open gap — the audible-glitch count the UI shows.
  **Raw** = every ring-empty event. **Suppressed** = raw − counted. `raw = counted + suppressed`.

**Headline: counted underruns are 0 in every scenario, with and without a 15-CPU-hog
stress load** — DSD start, DSD skip, pause, stop, same-spec transitions and gapless.

![counted before vs after](img/underrun-fix-counted-before-after.svg)

---

## 1. Start playback, per format (cold open, 5× each)

`play → 4 s → quit`. Prime = synchronous ring fill at open; TTFA = `Start()`→first real
pull; **Start latency** = load start → `Start()` (device open + the new pre-`Start` prime
wait — this is the latency the fix adds).

| Format | Counted UR (before→after) | Raw UR while playing (after) | Prime ms (after) | TTFA ms (after) | Start latency ms (after, med) |
|---|---|---|---|---|---|
| FLAC 16/44.1 | 0 → **0** | 0 | 0.9 | 8.6 | 85 |
| FLAC 24/96 | 0 → **0** | 0 | 2.2 | 5.8 | 84 |
| FLAC 24/192 | 0 → **0** | 0 | 3.6 | 5.0 | 93 |
| WAV 16/44.1 | 0 → **0** | 0 | 0.5 | 9.0 | 75 |
| MP3 44.1 | 0 → **0** | 0 | 1.9 | 7.1 | 82 |
| DSD64 **DFF** → PCM 176.4k | **4 → 0** | **0** | 29 | 12.8 | 125 |
| DSD64 **DSF** → PCM 176.4k | **3 → 0** | **0** | 29 | 11.8 | 133 |

**Reading:** the DSD→PCM startup race is gone — DFF went from 3–4 counted underruns every
start to **0 counted and 0 raw**, DSF likewise. The fix adds the prime time to start
latency: PCM stays ~75–93 ms, DSD ~125–133 ms — both **under the ~300 ms target**. The
burst of ~11 device buffers the driver pulls within ~1 ms of `Start()` now drains from the
primed 250 ms cushion instead of an empty ring.

![start latency](img/underrun-fix-start-latency.svg)

---

## 2. Same-spec transitions while playing — seek / next / prev / playat (44.1k, 5×)

| Metric | Before | After |
|---|---|---|
| Counted underruns per run | 0 | **0** |
| Raw underruns per run (deliberate flush gaps, suppressed) | — | 4 (one 1-period gap per transition) |
| Silence gap per transition | 9 ms (1 period) | **9 ms (1 period)** |

Unchanged and clean: each explicit transition still inserts exactly one ~9 ms device
period of silence, armed by the post-flush grace, so **0 are counted**. The 4 raw events
per run are those 4 deliberate gaps (seek/next/prev/playat), correctly suppressed.

---

## 3. DSD skip while playing — PCM → DSD → PCM (5×) and gapless (5×)

| Scenario | Counted UR (before→after) | Raw UR while playing (after) | Probes/run (before→after) | Probe ms (after) |
|---|---|---|---|---|
| Explicit DSD skip (idle) | **5 → 0** | **0** | **2 → 1** | 23–40 (med 25) |
| Explicit DSD skip (15 CPU hogs) | **~18 → 0** | **0** | **2 → 1** | 59–106 (med 73) |
| Natural gapless join (same-spec) | 0 → **0** | 0 (0 ms join silence) | — | — |

The spec-change DSD skip is clean now even under heavy load (before: 10–25 underruns). The
device-caps cache cut the per-load probe count from **2 to 1**, and the surviving probe is
bounded (73 ms median even under 15 hogs, vs up to 213 ms before).

---

## 4. Pause / Stop idle device (flac16 & flac192, 3×) — the Part-1 artifact

`play 1.5 s → pause 2.5 s → play 1.2 s → stop 2.5 s → quit`.

| Format | Counted UR paused (before→after) | Counted UR stopped (before→after) | Raw UR paused (after) | Raw UR stopped (after) |
|---|---|---|---|---|
| FLAC 16/44.1 | **236 → 0** | **159 → 0** | 237 | 271 |
| FLAC 24/192 | **229 → 0** | **154 → 0** | 230 | 254 |

**Reading:** the idle-counting artifact is gone — a 5 s pause-then-stop that used to book
~390 "underruns" on a clean file now counts **0**. The honest metrics still *show* the raw
idle silence (~237 while paused, ~271 while stopped over 2.5 s each): the exclusive stream
keeps clocking silence, which is a real ring-empty, but it is **suppressed** because the
engine is not active. Releasing the device on Stop (ADR-017 §next) would drive the raw
count to 0 too; it is deferred pending a UX decision on the re-open click.

![idle raw vs counted](img/underrun-fix-idle-raw-vs-counted.svg)

---

## 5. Under CPU stress — 15 busy-loop hogs

| Scenario | Counted UR (before→after) | Raw UR while playing (after) | Start latency ms (after) |
|---|---|---|---|
| Same-spec transitions + 15 hogs | 0 → **0** | 4 (deliberate gaps) | — |
| DSD **start** + 15 hogs (DFF) | n/m → **0** | **0** | 383–459 (med 408) |
| DSD **start** + 15 hogs (DSF) | n/m → **0** | **0** | 348–418 (med 366) |
| DSD **skip** + 15 hogs | **10–25 → 0** | **0** | — |

Under 15 CPU hogs every scenario is still **0 counted and 0 raw** on the audio path — the
worst case the diagnosis flagged (DSD skip 10–25) is fixed. The one cost: DSD **start**
latency under this torture load grows to ~350–460 ms (device open ~210 ms + prime ~165 ms),
above the ~300 ms target, because the MMCSS-"Audio" decode worker still shares the CPU with
15 hogs during the first FIR pass. It is **glitch-free** throughout; idle DSD start stays at
~130 ms. Normal use never sees 15 pinned cores, so this is an accepted edge, noted for a
possible follow-up (pre-convert the first DSD block during open).

---

## 6. Summary

| Situation | Counted UR before | Counted UR after |
|---|---|---|
| Steady playback (any format) | 0 | 0 |
| Same-spec seek/next/prev/playat (±CPU load) | 0 | 0 |
| Natural gapless join | 0 | 0 |
| DSD DFF / DSF cold start | 3–4 | **0** |
| DSD skip while playing (idle) | 4–6 | **0** |
| DSD skip + 15 CPU hogs | 10–25 | **0** |
| Stop 2.5 s (idle) | ~159 | **0** |
| Pause 2.5 s (idle) | ~236 | **0** |

Bit-perfect is unaffected: the offline engine render of FLAC 16/44.1, FLAC 24/96 and WAV is
byte-identical (SHA-256) to the golden `lyra-probe` decode — the fix changes *when* the
stream starts and *what is counted*, never sample values. See
`target/cc-runs/fix-underrun-001/parity/`.
