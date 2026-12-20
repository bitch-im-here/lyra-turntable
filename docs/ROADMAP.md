# Lyra roadmap

## 2027 (public plan)

These items are **intentions, not promises**. Dates and scope may change, and items may be dropped.

**Planned for 2027**
- Album library
- More audio formats: Opus, WavPack and APE
- Stories about the song being played
- Support for external foobar2000 components

**Not planned for 2027**
- Ads or data collection
- A phone app

**Undecided**
- macOS and Linux support
- Streaming services

---

The sections below are older internal planning notes kept as history.

Status as of 2026-12-13. Small polish items live in `docs/BACKLOG-polish.md`; this file is the
feature-level plan. Every UI item goes design → Hoai's approval → implement → UI tested against the
design + stress tests (CLAUDE.md "Definition of done").

## Now (in progress)

| Feature | State |
|---|---|
| Equalizer (graphic + parametric, AutoEQ import) | **Done** — merged to main 2026-12-13 (UI gate passed after 2 review rounds) |
| VU meters + "Now playing" card on the deck side | **Done** — merged 2026-12-13; live needles on real music still to be checked on hardware (BACKLOG U2) |
| Per-device DSD delivery (PCM / DoP + safe "Test DoP") | **Done** — merged 2026-12-13; real Test DoP on the Walkman still to be checked (BACKLOG U1). Settings stays a modal until the feature menu is chosen (U4) |
| Real audio quality detection (track + library scan) | Next: analysis engine first; UI waits for Hoai to pick the chart (design-005) |
| Feature menu (header / bottom dock / side rail) + better quality charts | Design-005 done. **Decision (Hoai 2026-12-13): let the user choose** — implement all options as a setting, default = controller recommendation: per-track chart A1 spectrogram / A2 average spectrum / A3 ruler (default **A2 + A3 summary**), library chart B1 donut / B2 scatter / B3 worst-first list (default **B1 + B3**), menu M1 header bar / M2 bottom dock / M3 side rail (default **M1**). Next after fix-ux-001 merges |

## Next (design first, then build) — chosen by Hoai 2026-12-13
1. **ReplayGain** (track / album) — **Done (dsp-ui-001, 2026-12-15): option B** = digital gain in
   the 64-bit-float DSP stage (badge amber, signal path "digital gain −X dB"). Option A (device-volume,
   bit-perfect) is backlog (see 2026-12-15 decision below). **Hearing safety (review-5):** a silent /
   below-−70 LUFS-gate file applies 0 dB ("silent"); any positive boost (RG + preamp) is clamped to
   **+12 dB** (`lyra_core::MAX_BOOST_DB`, shown as "capped"), whatever the tags/scan say — so a quiet or
   mistagged file can never blast noise. (foobar2000 caps its realtime scanner at +20 dB; we use +12.)
2. **Signal path** view (file → decode → DSP → device; green = bit-perfect, amber = processed),
   extending the existing badge — **Done (dsp-ui-001, 2026-12-15)**: live chain + "what changed vs the
   file" rows, updates as EQ / crossfeed / ReplayGain change.
3. **Crossfeed** for headphones (in the DSP stage) — **Done (dsp-ui-001, 2026-12-15)**: Natural /
   Classic / Strong / Custom, per-output, shown by default and off (Natural pre-selected).
4. **Album library** (cover grid, filters by format/resolution, "Hi-Res" group, artist/composer views),
   building on the Library mode of the quality scan.

Designs: `target/cc-runs/design-004` (canvas rows "Next features" / "Library") — **approved by Hoai 2026-12-13**.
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
- ~~**Harden the flaky test** `coalesced_reloads_flush_and_reprime_once`.~~ **Done (dsp-ui-001
  review-3, 2026-12-15):** deterministic two-phase barrier (`#[cfg(test)] WorkerCmd::Sync`); 50/50
  isolated runs green, `cargo test --workspace` clean. See FIX-LOG.
- **Soak report**: raw/suppressed underrun fields read 0 in `lyra-play` output — make them real.
- **P9 Soulseek** search/download (branch `feature/p9-soulseek`, not merged).

- 2026-12-14 (Hoai), output device loss/return (like a phone): (1) device unplugged while playing -> PAUSE; (2) user presses Play while it is still gone -> play on what is available now (speakers / Windows default); (3) headphones (or the chosen device) plugged in -> switch to them, keep playing; (4) plugged back while paused because of the unplug -> resume on them. The UI always shows "Playing on: <device>".

- 2026-12-15 (Hoai): **ReplayGain gain application** - ship option **B first**: digital gain in the 64-bit float DSP stage (not bit-perfect; badge amber, signal path says 'Processed - ReplayGain'). **Later (backlog): option A** - apply RG as device/endpoint volume combined with the volume knob so samples stay bit-perfect (needs a design for knob + RG composition in exclusive mode and the hardware benchmark).
- 2026-12-15 (Hoai): **Zoom (Ctrl +/-) with the proportional layout** - option **A now**: zoom-in is capped at the size where the fixed composition just fills the window (no crop, no reflow); for bigger text the user enlarges/maximizes the window. **Later (backlog, Hoai to decide): option B** - allow zoom beyond fit with the composition larger than the window and scrollbars.
- 2026-12-15 (Hoai, 20:12): **Wide windows** - margins on both sides stay at the default-size ratio (as at 1200x1014); deck + VU scale with window HEIGHT keeping their proportions; extra WIDTH goes to the right panel column (playlist / EQ / panels) up to a max width, only then do side margins grow evenly. (Replaces pure fit-letterbox on wide windows.) Also: the File menu must open on top of everything at every size/zoom.
- 2026-12-15 (Hoai, 20:24): Signal path rows are NOT clickable to open panels (no). M3 rail icon tooltips/labels: backlog (later). Pause/resume must take effect within ~100-150 ms (bug: 2-3 s today) -> ux-006.
- 2026-12-15 (Hoai, 22:01): **FIXED window size** - one size (default 1180x760 logical), not resizable, not maximizable, no Ctrl-zoom. If the monitor work area is smaller, shrink uniformly once to fit. SUPERSEDES the zoom-A and wide-window decisions above (kept for history). Layout gate reduced to the fixed size (see CLAUDE.md).

### ux-006 status (2026-12-15) — Hoai's feedback on the dsp-ui-001 preview build
Branch `fix/ux-006` (base main baa4aaf). All fixes implemented + tested in the browser, engine AND
real-exe layers (desktop + VB-CABLE available on the laptop):
- **#1 File menu / overlays (R47) — DONE.** Window-level portal (`src/Popover.tsx`) for the File
  menu; in-stage dropdowns flip up + cap height. `overlaysOnTop` invariant added, per screen and in
  the random walk. Browser + real exe green.
- **#2 → review-1 FIXED window size (R48) — DONE.** Hoai 22:01 dropped the wide-window + zoom-A work
  (too much scaling machinery). The window is ONE fixed size (1180×760), not resizable/maximizable, no
  zoom; small-work-area shrink once at startup. Dead zoom/wide-window/resize/maximize code removed.
  Layout gate reduced to the fixed size + the fallback (browser + real exe), all green.
- **#1b Signal path output honesty (R49) — DONE.** Shared mode → "WASAPI shared · Windows mixer",
  never bit-perfect/exclusive; verified on the real exe in shared mode.
- **#1c Pause latency (R50) — DONE.** Pause stops the WASAPI client (fade + `IAudioClient::Stop`),
  exact position kept; resume `Start`s + fades in. Measured on the real exe over VB-CABLE loopback
  (10 repeats): pause ~44 ms, resume ~10 ms (bias-corrected); position froze instantly in all cycles.
  Before: ~2000 ms (the 2 s decode ring). Both modes.
- Decisions kept: signal-path rows NOT clickable; M3 tooltips stay backlog.
- Open for Hoai: the visual-regression baselines change for the fixed size (reviewed).

### Open items after 2026-12-15 (Hoai: "stop fixing for now", 23:05) - pick up next session
UI / polish
- M3 EQ panel: "Auto headroom ... no bo..." text truncated.
- M3 rail icons have no tooltips/labels (Hoai: later).
- Hoai has not yet re-tested on her laptop: fixed window, File menu, pause speed, Signal path in shared mode (installer Lyra-ux006-setup.exe on Desktop).
Audio
- Pause/resume latency in WASAPI **exclusive** not acoustically measured (VB-CABLE opens 16-ch in exclusive); only position-freeze proof. Verify by ear on a real DAC/headphones (Walkman).
- ReplayGain option A (bit-perfect leveling via device volume).
- ReplayGain table: "not measured" does not yet distinguish silent vs unreadable files.
- Crossfeed device kind is guessed from the device name (a laptop headphone jack can show as "Speakers"); consider a manual override.
- Walkman unplug/replug real-hardware test (Hoai: later).
Process
- User-journey design (planned after features).
- Exploratory gate for the exclusive-mode path on real hardware.
- 2026-12-16 00:30 (Hoai): stopped ux-007 (side padding 10-20 px; WIP on branch fix/ux-007 e221f4d, unverified - executor had found M2 EQ clipped ~45 px when narrowing). New rule: test only what the change touches (CLAUDE.md 'Test scope').

## Released v1.1.0 — 2026-12-16

Public release: https://github.com/bitch-im-here/lyra-turntable/releases/tag/v1.1.0
(asset `Lyra-Turntable-1.1.0-x64-setup.exe`, SHA-256 `102C4FE4…07F01`, unsigned). `feat/slsk-ui`
(Soulseek backend + UI, R57–R69, mem-001/002) merged into main with Hoai's approval at 17:44 (ADR-014 gate).

Open after 1.1.0:
- Soulseek: list library roots in the share picker; "Show in Library" should land on the downloaded file;
  default downloads folder → Music instead of AppData; real windowed virtualisation if "Show more" gets slow;
  real-exe memory re-measure with a live search; Play button on finished rows (looked disabled in mocks).
- Real-app CDP suite for the Soulseek screen; reviewed refresh of the stale `visual-regression` baselines.
- Code signing (SmartScreen warning) — needs a certificate.
- Earlier open items above (exclusive-mode pause latency acoustic check, RG option A, crossfeed device-kind,
  Walkman unplug test, user journeys, commit identity).
