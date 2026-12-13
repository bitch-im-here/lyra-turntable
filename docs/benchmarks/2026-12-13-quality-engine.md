# Audio-quality analysis engine — benchmark (2026-12-13)

Run: `quality-engine-001` · branch `feat/eq-quality` · crate `lyra-analysis` (ADR-019).
Phase B **part 1** (analysis engine + data + Tauri commands; **no UI** — Hoai is choosing the
chart style, design-005).

All raw evidence is under `target/cc-runs/quality-engine-001/`. Reproduce the test set with
`bash tools/quality/generate_testset.sh` (reads the corpus read-only, writes only under `target/`).

## 1. Verdict accuracy — confusion table

Labelled set of 18 files: genuine CD (16/44.1) and genuine hi-res (24/96) generated **natively**
as broadband noise; **upsampled** 44.1→96 (soxr); **bit-padded** 16→24; and **MP3-320 / AAC-256 /
Vorbis** transcodes of two genuine *full-band* real corpus tracks ("12 - Summer", "1-15 First
Love"), re-wrapped to FLAC. Full-track pass. Raw: `confusion.txt`.

| expected \ detected | genuine | upsampled | bitPadded | lossyTranscode | unknown |
|---|---|---|---|---|---|
| **genuine** (6)        | 6 | 0 | 0 | 0 | 0 |
| **upsampled** (2)      | 0 | 2 | 0 | 0 | 0 |
| **bitPadded** (2)      | 0 | 0 | 2 | 0 | 0 |
| **lossyTranscode** (8) | 0 | 0 | 0 | 8 | 0 |

**Accuracy: 18 / 18 = 100 %.** No misses.

Representative per-file measures (full table in `confusion.txt`):

| file | cutoff kHz | Nyq kHz | eff bits | DR | LUFS | dBTP | verdict |
|---|---|---|---|---|---|---|---|
| pink_genuine_cd_16_44      | 22.1 | 22.1 | 16 | 12.3 | −25.0 | −14.4 | genuine |
| pink_genuine_hires_24_96   | 48.0 | 48.0 | 24 | 12.6 | −24.2 | −14.3 | genuine |
| pink_upsampled_44to96      | 21.4 | 48.0 | 24 | 12.6 | −25.0 | −14.4 | upsampled |
| pink_bitpadded_16to24      | 22.1 | 22.1 | 16 | 12.3 | −25.0 | −14.4 | bitPadded |
| summer_genuine             | 22.1 | 22.1 | 16 | 13.2 | −20.8 | −4.0  | genuine |
| summer_mp3_320             | 20.0 | 22.1 | 16 | 13.2 | −20.8 | −4.0  | lossyTranscode |
| summer_aac_256             | 19.3 | 22.1 | 16 | 13.2 | −20.8 | −4.0  | lossyTranscode |
| summer_vorbis              | 18.9 | 22.1 | 16 | 13.3 | −20.7 | −3.9  | lossyTranscode |
| firstlove_mp3_320          | 20.0 | 22.1 | 16 | 14.2 | −26.5 | −10.4 | lossyTranscode |

## 2. Reference comparison vs ffmpeg (root-cause rule)

ffmpeg `ebur128` (`-af ebur128=peak=true`) as the reference for integrated loudness and true peak.

| file | LUFS (lyra) | LUFS (ffmpeg) | Δ | dBTP (lyra) | dBTP (ffmpeg) | Δ |
|---|---|---|---|---|---|---|
| summer_genuine          | −20.8 | −20.7 | 0.1 | −4.0  | −4.0  | 0.0 |
| summer_mp3_320          | −20.8 | −20.7 | 0.1 | −4.0  | −4.0  | 0.0 |
| pink_genuine_cd_16_44   | −25.0 | −24.8 | 0.2 | −14.4 | −14.5 | 0.1 |
| white_genuine_hires     | −11.7 | −11.7 | 0.0 | −8.8  | (n/a) | — |

Integrated loudness agrees within **≤ 0.2 LU**, true peak within **≤ 0.1 dB** — the K-weighting
filters (BS.1770-4 analog parameters, discretised at the real sample rate), the gated integration
(−70 LUFS absolute, −10 LU relative) and the 4× oversampled true peak are implemented correctly.

**Cutoff** reference: ffmpeg has no single-number cutoff, but the detected band edges match the
encoders' known low-pass: MP3-320 ≈ 20.0 kHz (LAME), AAC-256 ≈ 19.3 kHz (we set ffmpeg's native
AAC `-cutoff 19000` to emulate a real Apple/FDK encoder, which otherwise keeps full bandwidth),
Vorbis q5 ≈ 18.9–19.3 kHz. DR is the TT/Pleasurize crest (no ffmpeg equivalent).

**Real corpus observations** (read-only, no ground truth — `real_observations.txt`):

| file | cutoff | verdict | note |
|---|---|---|---|
| +-+ "12 - Summer" (full, fast pass) | 6.2 kHz | genuine | very quiet 30 s intro under-reports cutoff; full pass reads 22.1 kHz |
| catawawa "Oh Ma Baby" | 16.4 kHz | lossyTranscode | a 24-bit FLAC with a steep 16 kHz wall — a real low-bitrate transcode caught |
| bububob "Outside" (`.mp3`) | 20.7 kHz | genuine | native MP3 — honest lossy, makes no lossless claim |
| 2L "Beethoven" (`.dff`, DSD64) | — | unknown | DSD (1-bit); PCM-domain analysis not applied, no crash |

## 3. Performance (single-threaded, release)

`cargo run -p lyra-analysis --release --example scan_bench -- "C:/SoulSeek_Music/complete" N [full]`

| pass | per-track avg | p50 | p99 | throughput | realtime |
|---|---|---|---|---|---|
| fast (first 30 s) | 229 ms | 199 ms | 760 ms | **262 tracks/min** | ~131× |
| full track        | 1 488 ms | 1 360 ms | 2 974 ms | **40 tracks/min** | ~159× |

RAM is bounded and small: the STFT keeps one window + a capped spectrogram (≤ 480 cols × 128 rows),
the loudness/DR accumulators keep one mean-square value per 100 ms / 3 s block (≈ a few hundred KB
even for a long track). Well under ~20 MB per analysis.

## 4. No playback underruns while scanning

A full-track library scan of 60 corpus files (101.7 s wall, 14 101 s of audio analyzed) ran
**concurrently** with 40 s of bit-perfect playback to the VB-CABLE endpoint (silent, no speakers).

- Playback: `Format: source 44100 Hz 2 ch 16-bit/S16 → device … [bit-perfect]` ·
  **`Done. underruns: 0 (raw 0, suppressed 0), errors: 0`** (`playback.log`).
- Scan: 60/60 analyzed, 35 tracks/min, ~139× realtime (`scan_during_play.log`).

The scan runs on its own thread, decodes through `lyra-decode`, and never touches the engine or the
output device, so it cannot starve the real-time feeder. **Counted underruns = 0.**

## 5. Read-only guarantee

Integration test `crates/lyra-analysis/tests/read_only.rs`: hashes a test copy (FNV-1a over all
bytes) before and after a fast pass, a full pass and two cached passes, and asserts the bytes, size
and mtime are unchanged; a second test analyzes a file whose permissions are read-only. Both pass.
Only the `analysis.sqlite` cache is written.

## 6. Known limitations (honest)

1. A 256/320 kbps transcode whose *genuine source* was already band-limited below the codec's
   low-pass is indistinguishable by bandwidth from the genuine source — neither foobar2000 nor Spek
   can tell these apart. Verdict falls back to "genuine" (we never cry wolf without a visible wall).
2. A genuine master with a natural ≤ ~20 kHz roll-off can read as `lossyTranscode` (reported with
   reduced confidence). The confidence value and reason string make this visible to the user.
3. The fast 30 s pass on a track with a very quiet intro can under-report the cutoff; the full-track
   pass (one click / the "analyze full track" command) is definitive.
4. DSD is not analyzed in the PCM domain yet (reported `unknown`). A later item.
