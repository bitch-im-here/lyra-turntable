# Underrun diagnosis — benchmark tables (2026-12-12)

Task `diag-underrun-001`. **Diagnosis only**; no playback behaviour was changed on
`main`. Instrumentation lives on branch `diag/underrun` behind `LYRA_DIAG`.

- **Device:** Speakers (Senary Audio), the built-in laptop codec. WASAPI **exclusive**,
  event-driven. Device period 8–10 ms, buffer = one period (416 fr @44.1k … 1728 fr @176.4k).
- **Method:** `lyra-play --mode exclusive --script …` driven headless, endpoint **muted**
  via `lyra-probe mute on` and restored in a `finally` (Sound rule). Each scenario ≥5×
  (pause/stop and stress-DSD ×3). Every underrun figure is `lyra-play`'s own counter,
  cross-checked against the per-feeder-iteration `LYRA_DIAG` CSV (raw underrun vs
  grace-suppressed, labelled by engine intent).
- **Raw data:** `target/cc-runs/diag-underrun-001/raw/*.csv` (one per run),
  `analysis.json`, `suite.log`. Charts: `docs/benchmarks/img/underrun-*.svg`.
- **Not measured this run:** per-format CPU avg/p99 and RAM max (the P8 soak already
  showed a flat working-set slope; converter CPU was separately benched at 0.8–1.6 ms /
  11.6 ms chunk, 11–12× real-time). foobar2000 live values — Beefweb/foobar2000 were not
  running, so its column is sourced from docs/research, not measured here (see report §3).

Underruns are reported **raw** and **grace-suppressed** and split by **playing /
transition / idle**, per CLAUDE.md.

---

## 1. Start playback, per format (cold open, 5× each)

`play → 4 s → quit` (no stop, so no idle counting). "Startup UR" = counted underruns in
the first 1 s; "Steady UR" = after. TTFA = `Start()`→first real pull. Prime = synchronous
ring fill at open.

| Format | Device path | Bit-perfect | Open ms (med) | Prime ms (mean) | TTFA ms | Startup UR (min/med/max) | Steady UR |
|---|---|---|---|---|---|---|---|
| FLAC 16/44.1 | 44.1k S16 excl | yes | 75.5 | 1.4 | 8.6 | 0 / 0 / 0 | 0 |
| WAV 16/44.1 | 44.1k S16 excl | yes | 74.4 | 0.5 | 8.9 | 0 / 0 / 0 | 0 |
| MP3 44.1 | 44.1k S16 excl | yes¹ | 71.0 | 1.8 | 9.2 | 0 / 0 / 0 | 0 |
| FLAC 24/96 | 96k S24 excl | yes | 66.6 | 1.9 | 9.1 | 0 / 0 / 0 | 0 |
| FLAC 24/192 | 192k S24 excl | yes | 71.9 | 3.5 | 9.2 | 0 / 0 / 0 | 0 |
| DSD64 **DSF** → PCM | 176.4k S24 excl | no (processed) | 106.2 | **45.7** | 8.6 | **0 / 3 / 4** | 0 |
| DSD64 **DFF** → PCM | 176.4k S24 excl | no (processed) | 92.8 | **44.1** | 9.1 | **3 / 4 / 4** | 0 |

¹ MP3 decodes to PCM and plays bit-exact to that decode; "bit-perfect" here means the
device path does not alter the decoded samples.

**Reading:** every PCM format starts clean (0/0). The only startup underruns are DSD→PCM.
The discriminator is **prime time**: PCM fills the ring in **0.5–3.5 ms** (< one 9 ms device
period), so the ring is full before the device's first drains; DSD→PCM needs **44–46 ms**
(the first FIR-decimation pass plus the first file read), ~5 periods, so the device empties
the ring during the prime. DFF loses this race every time; DSF intermittently. All startup
UR are **raw = counted** (device-open is **not** covered by the post-flush grace), intent
`opening`. See chart `underrun-prime-time-pcm-vs-dsd.svg`.

![prime time](img/underrun-prime-time-pcm-vs-dsd.svg)

---

## 2. Transitions while playing — seek / next / prev / playat (same spec, 44.1k, 5×)

`play → seek 441000 → next → prev → playat 2` over a 3-track 44.1k queue.

| Metric | Value |
|---|---|
| Real underruns per run (playing/transition) | **0** (all 5 runs) |
| Deliberate silence gap per transition (raw, from CSV) | **9 ms** = exactly 1 device period (median=min=max) |
| Grace-suppressed iterations per transition | 1 (the flush-drain period) |
| Idle underruns | n/a (never stopped) |

Each explicit transition flushes the ring to empty then **synchronously** re-primes; the
feeder renders **one** silent device buffer (~9 ms) before the next pull finds real audio,
and the post-flush grace suppresses that one period, so **0 are counted**. The silence is
real but short (1 period). Chart `underrun-transition-silence-gap.svg`.

![silence gap](img/underrun-transition-silence-gap.svg)

---

## 3. DSD skip while playing — PCM → DSD → PCM (5×) and natural gapless (5×)

| Scenario | Real underruns/run (min/med/max) | Silence at join | Notes |
|---|---|---|---|
| **Natural gapless** (same-spec FLAC → FLAC, end-of-track) | 0 / 0 / 0 | **0 ms** | no flush; one continuously-fed ring |
| **Explicit DSD skip** (44.1 PCM → DSD64 → 44.1 PCM) | 4 / 5 / 6 | — | spec-change re-open; underruns at the **new DSD device's startup race** (same as §1) |

The DSD skip runs **two** synchronous `lyra_output::probe` calls on the worker (resolve +
open) at **median 25 ms, up to 34 ms** each, then re-opens the device for the new 176.4k
spec. The underruns are the new device's startup race, not the old device starving (its
250 ms cushion outlasts the ~56 ms of probing). Probe cost chart
`underrun-dsd-probe-cost.svg`.

---

## 4. Pause / Stop idle device (flac16 & flac192, 3×) — the Part-1 artifact

`play 1.5 s → pause 2.5 s → play 1.2 s → stop 2.5 s → quit`. Zero real playback underruns;
everything below is the **idle exclusive stream counting silence as underruns**.

| Format | Counted UR while **paused** | Counted UR while **stopped** | Total/run | Pause silence (ms) |
|---|---|---|---|---|
| FLAC 16/44.1 | 236 | 159 | **392–393** | 2112 |
| FLAC 24/192 | 229 | 154 | **382** | 2287 |

- **Pause** accrues *more* than stop and is **never grace-suppressed**: pause does not
  flush (by design, so resume is seamless), so once the ~300 ms ring cushion drains, every
  empty device period counts — ~236 over a 2.5 s pause at a 9 ms period.
- **Stop** flushes (arming ~1 s of grace), then counts every empty period after grace
  lapses — ~159 over the remaining 1.5 s.
- A single 5-second pause-then-stop therefore books **~390 "underruns"** on a file that has
  **0** real playback underruns.

---

## 5. Under CPU stress — 15 busy-loop hogs (transitions ×5, DSD skip ×3)

| Scenario | Real underruns/run | Transition silence (ms) | Probe cost (ms) |
|---|---|---|---|
| Same-spec transitions + 15 hogs | **0 / 0 / 0** | 9–27 (med 18) | — |
| DSD skip + 15 hogs | **10 / 12 / 25** | — | 41 … **213** (med 64) |

The MMCSS "Pro Audio" feeder + 250 ms cushion keep **same-spec transitions at 0 underruns
even under heavy load** (silence gap merely widens to 1–3 periods). The one scenario that
degrades badly under load is the **DSD skip**: the normal-priority decode worker is starved
by the hogs, each probe stretches to as much as **213 ms**, and the DSD startup race (§1)
loses by more — 10–25 underruns vs 4–6 idle. This is the realistic worst case for Part 2.

---

## 6. Summary — where the numbers come from

| Situation | Underruns (per short run) | Class |
|---|---|---|
| Steady playback (any format) | 0 | real ✓ |
| Same-spec seek/next/prev/playat (±CPU load) | 0 | real ✓ |
| Natural gapless join | 0 | real ✓ |
| DSD DFF cold start | 3–4 | real — startup race (Part 2) |
| DSD skip while playing | 4–6 | real — startup race (Part 2) |
| DSD skip + CPU load | 10–25 | real — startup race (Part 2) |
| Stop 2.5 s (idle) | ~159 | **artifact** (Part 1) |
| Pause 2.5 s (idle) | ~236 | **artifact** (Part 1) |

![by situation](img/underrun-underruns-by-situation.svg)

The P8 soak's headline "460 underruns / 1922 events" is the idle-counting artifact: in the
soak log (`soak_play.out`) **3,227 of 3,227 underrun increments occurred while
`State = Stopped`, 0 while playing** (14× end-of-queue `Next`, 1× `Stop`). "460" is just the
last device-open's counter value (it resets on re-open). The real audio path — steady
playback and transitions — underruns **only** on the DSD→PCM startup race.


## Controller verification (2026-12-12, after the run)

The controller re-read the raw start CSVs (`target/cc-runs/diag-underrun-001/raw/start_*.csv`,
script `burst.cjs`) and found the precise Part 2 mechanism, which sharpens fix 4-A:

**On this driver (Senary codec, WASAPI exclusive event mode) the first device event comes
~9 ms after `Start()` and is followed by a burst of 11-13 events less than 2 ms apart.** Each
event pulls one full device buffer, so the driver takes about **11 device buffers (~110 ms of
audio) within ~1 ms**, then settles to one buffer per ~10 ms. This happens in all 35 start runs,
for every format.

| Start runs (5 each) | Device buffer (frames) | Burst events | Ring at first event | Counted underruns |
|---|---|---|---|---|
| FLAC 16/44.1 | 416 | 12 | 55,296 B (~33 buffers) | 0 |
| FLAC 24/96 | 960 | 11 | 147,456 B (~25 buffers) | 0 |
| FLAC 24/192 | 1,920 | 11 | 294,912 B (~25 buffers) | 0 |
| WAV 16/44.1 | 416 | 12 | 46,080 B (~27 buffers) | 0 |
| MP3 | 384 | 12-13 | 69,120 B (~45 buffers) | 0 |
| DSD64 DFF -> PCM 176.4k | 1,728 | 11 | 24,576 B (~2.4 buffers) | 3-4 |
| DSD64 DSF -> PCM 176.4k | 1,728 | 11 | 24,576-36,864 B (~2.4-3.6 buffers) | 0-4 |

**Why DSD and not FLAC:** PCM decoders hand over a large first block (many device buffers), so
the ring already covers the burst. The DSD path pushes one DFF/DSF read at a time (2,048 output
frames, ~2.4 buffers) and cannot convert ~9 more buffers within the ~1 ms burst, so the ring runs
dry and the remaining burst buffers are zero-filled. Those buffers sit in the driver queue and play
~100 ms later as short gaps (the audible tick). Converter speed (11-12x real time) is not the
problem; the burst depth is.

**Consequence for the fix:** priming "one full device buffer" before `Start()` (the MS sample
default) is **not enough on this driver**. Prime at least the burst depth plus margin
(>= ~150 ms of audio, or simply the full 250 ms cushion) before `Start()`, and prefill the device
buffer with real audio instead of silence.
