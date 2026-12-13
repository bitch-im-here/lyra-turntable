# Lyra roadmap

Status as of 2026-12-13. Small polish items live in `docs/BACKLOG-polish.md`; this file is the
feature-level plan. Every UI item goes design → Hoai's approval → implement → UI tested against the
design + stress tests (CLAUDE.md "Definition of done").

## Now (in progress)

| Feature | State |
|---|---|
| Equalizer (graphic + parametric, AutoEQ import) | Phase A implemented on `feat/eq-quality`; catching up to the latest design (VU meters + Now playing card) and the strict UI test gate before merge |
| Real audio quality detection (track + library scan) | Design approved; implementation next on `feat/eq-quality` |
| Per-device DSD delivery (PCM / DoP + safe "Test DoP") | Design approved 2026-12-13 with the controller's defaults; implementing |
| VU meters + "Now playing" card on the deck side | Design approved; implementing (live meters, can be turned off) |

## Next (design first, then build) — chosen by Hoai 2026-12-13
1. **ReplayGain** (track / album), preferably applied as device volume so samples stay untouched.
2. **Signal path** view (file → decode → DSP → device; green = bit-perfect, amber = processed),
   extending the existing badge.
3. **Crossfeed** for headphones (in the EQ DSP stage).
4. **Album library** (cover grid, filters by format/resolution, "Hi-Res" group, artist/composer views),
   building on the Library mode of the quality scan.

Designs: `target/cc-runs/design-004` (canvas rows "Next features" / "Library"), awaiting approval.
Decisions by Hoai (2026-12-13):
- **ReplayGain = option C:** gain/peak stored in Lyra's library; "Write tags to files…" is a
  separate action with confirmation. Default never touches the audio files (CLAUDE.md rule).
- **Crossfeed default:** the Crossfeed panel/visual is **shown by default** so users discover it,
  but crossfeed is **off** and nothing is adjusted; preset pre-selected = **Natural**
  (700 Hz / −4 dB). Signal stays bit-perfect until the user turns it on.

## Later (noted, not scheduled)
- **Upsampling / format conversion** (PCM → DSD, up to 192k) with selectable filters — optional, CPU heavy.
- **Synced lyrics** (`.lrc` files and embedded tags).
- **Phone remote** (web UI over the LAN).
- **Network output** (UPnP/DLNA, AirPlay).
- **Listening history + statistics**, optional Last.fm scrobbling.
- **Spectrum view** on the deck (VU meters come first).
- **Per-DAC profiles / exclusive "hog" mode** beyond the DSD setting.
- **Real ASIO backend** (native DSD, higher DSD rates) — deferred: DoP already gives native DSD64 on the
  NW-A55; needs LLVM + the Steinberg ASIO SDK (licence), ~2–4 days.
- **Release the audio device on Stop** like foobar2000 (UX decision: re-open click vs exclusive hold).
- **Bit-transparent loopback A/B vs foobar2000** — needs a bit-perfect virtual cable (HiFi-Cable) or a
  hardware digital loopback; free VB-CABLE resamples at a fixed 48 kHz.
- **CPU vs foobar2000** — Lyra ~0.2 % vs foobar2000 0.02–0.08 %; profile and reduce.
- **Pre-convert the first DSD block** to cut DSD start latency under heavy CPU load (~400 ms).
- **Harden the flaky test** `coalesced_reloads_flush_and_reprime_once`.
- **Soak report**: raw/suppressed underrun fields read 0 in `lyra-play` output — make them real.
- **P9 Soulseek** search/download (branch `feature/p9-soulseek`, not merged).
