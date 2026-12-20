<p align="center">
  <img src="docs/images/hero.png" alt="Lyra Turntable playing a jazz album with the playlist drawer open" width="900">
</p>

<h1 align="center"><i>Lyra</i> Turntable</h1>

<p align="center">
  <b>A classic record player with its own bit-perfect audio engine.</b> Drop the needle and listen — Lyra decodes and plays your files all the way to the DAC, untouched. No foobar2000 required.<br>
  <sub>Tauri v2 · Rust · React · Windows 10/11</sub>
</p>

<p align="center">
  <a href="https://www.bestpractices.dev/projects/18421"><img src="https://www.bestpractices.dev/projects/18421/badge" alt="OpenSSF Best Practices"></a>
</p>

<p align="center">
  <a href="https://github.com/bitch-im-here/lyra-turntable/releases/latest"><b>⬇ Download for Windows (latest release)</b></a>
</p>

## Download

1. Open the [latest release](https://github.com/bitch-im-here/lyra-turntable/releases/latest) and download `Lyra-Turntable-<version>-x64-setup.exe`.
2. Run it. The installer is **not Windows Authenticode code-signed yet**, so Windows SmartScreen may show *"Windows protected your PC"*. Click **More info → Run anyway**.
3. Optional: check the file against the SHA-256 listed in the release notes (`Get-FileHash .\Lyra-Turntable-*-setup.exe`).
4. Optional, from version **1.1.9** on: check that the installer was built by this repository's release workflow and
   not changed since. Each release installer has a signed GitHub artifact attestation (Sigstore, keyless). With the
   [GitHub CLI](https://cli.github.com/):
   ```
   gh attestation verify Lyra-Turntable-<version>-x64-setup.exe -R bitch-im-here/lyra-turntable
   ```
   This is **not** Windows Authenticode code signing. Windows does not read the attestation, so SmartScreen can still
   warn as described in step 2. Releases before 1.1.9 have no attestation.

Requires Windows 10/11 (x64). WebView2 is installed automatically if missing.
The optional Soulseek plugin needs your own Soulseek account and downloads slskd (~55 MB) the first time you turn it on.

<p align="center">
  <img src="docs/images/spin.gif" alt="The record spinning during playback" width="420">
</p>

| Audio quality: is this file really lossless? | Library scan: verdict for every album |
|:---:|:---:|
| <img src="docs/images/quality.png" alt="Quality panel: declared vs detected, bandwidth, bit depth, spectrum, honest verdict" width="440"> | <img src="docs/images/library.png" alt="Library quality: verified-lossless donut and albums worst first" width="440"> |
| **Dark Walnut theme** (Turntable + VU meters) | **Cassette: Burgundy & cream** + Segmented LED |
| <img src="docs/images/dark-walnut.png" alt="Dark Walnut theme with Turntable deck and VU meters" width="440"> | <img src="docs/images/cassette.png" alt="Cassette deck player style, Burgundy and cream C-90 shell with segmented LED meters" width="440"> |
| **Cassette: Dark Walnut** + Burgundy & cream + LED | **Cassette: Retro Orange** + Analog VU meters |
| <img src="docs/images/cassette-dark.png" alt="Dark Walnut theme with Burgundy and cream Cassette deck and segmented LED meters" width="440"> | <img src="docs/images/cassette-orange.png" alt="Cassette deck Retro Orange colorway with analog stereo VU meters" width="440"> |
| **Equalizer** (graphic + parametric, 64-bit float) | **Settings** with Apply / Reset and "Playing on: …" |
| <img src="docs/images/equalizer.png" alt="Equalizer panel" width="440"> | <img src="docs/images/settings.png" alt="Settings panel" width="440"> |
| **Crossfeed** (Bauer / Chu Moy presets, per output) | **ReplayGain** (digital gain; badge amber when on) |
| <img src="docs/images/crossfeed.png" alt="Crossfeed panel: head diagram, presets, cross-channel response, per-output on/off" width="440"> | <img src="docs/images/replaygain.png" alt="ReplayGain panel: Off/Track/Album/Auto, preamp, prevent clipping, scan, per-track leveling" width="440"> |
| **Signal path** (every step from file to the DAC) | **Soulseek** (search the network, FLAC / DSD filters) |
| <img src="docs/images/signalpath.png" alt="Signal path panel: Source, Decoder, DSP stages, Output, Device with green/amber/grey dots" width="440"> | <img src="docs/images/soulseek.png" alt="Soulseek screen: search results grouped by user and folder with FLAC, DSF badges and download buttons" width="440"> |
| **Compact solo-deck: Turntable** (collapsible on any screen) | **Compact solo-deck: Cassette** (collapsible on any screen) |
| <img src="docs/images/compact.png" alt="Collapsed Turntable solo-deck mode with flush dock alignment and rounded window frame" width="320"> | <img src="docs/images/cassette-compact.png" alt="Collapsed Cassette solo-deck mode with flush dock alignment and rounded window frame" width="320"> |

<sub>Screenshots are taken automatically from the Vite E2E harness (`docs/images/`) and test suites (`docs/benchmarks/img/`).</sub>

**Highlights**
- 🎛️ **Standalone engine**: Lyra's own Rust decoders feed a WASAPI-exclusive output. Install Lyra alone — nothing else — and playback is bit-perfect.
- 🎚️ **Needle drop**: click any groove to seek, and the tonearm follows the track position
- 💿 Album art is printed on the record label; the record spins at 33⅓ while playing and stops on pause
- 🟢 A **bit-perfect badge** on the turntable shows the exact path, e.g. `FLAC 24/96 → 24/96 ✓`. The volume knob locks at 0 dB while bit-perfect, with a tooltip saying why
- 🎛️ **Equalizer** (the **Equalizer** button in the bottom dock): a 64-bit float graphic (10-band) and parametric EQ with presets, auto-headroom and AutoEQ import. EQ **off** stays bit-perfect (green badge, bytes untouched); EQ **on** turns the badge amber and says `Processed · EQ` — honest about every change. One click bypasses it back to bit-perfect
- 📟 **Stereo VU & LED meters** above the deck, with live needles / segmented bars that follow the real playback level (metering only **reads** the samples, so the bit-perfect path is untouched). Also includes **Cassette deck** mode (**Burgundy & cream** or **Orange**) and **Warm Cream (Light) / Dark Walnut** themes in **Settings**
- 🔬 **Audio-quality analysis** (**Quality** panel): Lyra tells you whether a file is a **genuine** master or secretly **upsampled**, **bit-padded**, or a **lossy transcode** re-wrapped as FLAC — declared vs detected, bandwidth, effective bit depth, spectrum, dynamic range and EBU R128 loudness. When the evidence is weak it says **Inconclusive** instead of guessing. Charts are selectable in Settings (average spectrum, spectrogram, frequency + bit ruler)
- 📚 **Library scan** (**Library** panel): scan folders and get a verdict donut, counters and **albums worst-first**. Files are read **read-only** — your audio files are never changed — and results are cached, so they survive switching panels and restarting the app
- **Crossfeed** (**Crossfeed** panel): a headphone stage (Bauer / Chu Moy) that relaxes hard-panned stereo. Presets **Natural / Classic / Strong / Custom**, with cut-frequency and feed-level faders, a head diagram and a cross-channel response curve. Remembered **per output** (on for headphones, off for speakers). Off keeps the signal **bit-perfect** (green badge); on turns it **amber** and the signal path shows the crossfeed stage
- **ReplayGain** (**ReplayGain** panel): volume leveling with modes **Off / Track / Album / Auto**, a tagged + untagged preamp and **prevent clipping**. Applied as **digital gain in the 64-bit-float DSP stage** (option B) — the deck badge turns amber and the signal path shows `digital gain -X dB` while it is on; turn the mode Off for a bit-perfect path (bit-perfect leveling via device volume is planned). **Scan** measures loudness into Lyra's library **read-only** — your files are never changed. A separate **"Write tags to files…"** action writes `REPLAYGAIN_*` tags only after a confirmation that names the files
- **Soulseek plugin** (**Soulseek** button in the dock, **off by default**): search the Soulseek peer-to-peer network and download music straight into Lyra. Quality chips (**FLAC**, **DSD**, **Lossless only**, minimum bit depth / sample rate) filter results instantly; results are grouped user → folder → file with format badges; the **Downloads** tab shows progress, queue place, Retry, **Play** (of the exact downloaded file), **Open folder** (revealing the local file in Explorer), and **Show in Library** (which jumps to the track in your Default Playlist) for finished files. Downloads go to `…\Music\Lyra Soulseek` by default (changeable in Settings, and remembered). You sign in with your own Soulseek account (a new name and password creates one on first sign-in); the password is kept in Windows Credential Manager. On first enable Lyra downloads the open-source [slskd](https://github.com/slskd/slskd) engine (~55 MB, SHA-256 checked). Nothing is shared unless you choose folders — Settings offers your library folders as **unchecked, read-only** share candidates — and Lyra never writes into a shared folder
- **Signal path** (**Signal path** panel): a Roon-style chain — Source → Decoder → DSP (EQ · Crossfeed · ReplayGain) → Output → Device — each step with its format and a **green / amber / grey** dot, plus a "what changed vs the file" summary. It updates **live** as DSP toggles change
- 🧭 **Feature dock & Playlists**: bottom dock (`Equalizer`, `Crossfeed`, `ReplayGain`, `Signal path`, `Quality`, `Library`, `Playlists`, `Soulseek`, `Settings`); playlists support live search (case/space/diacritic-insensitive by title or artist), sorting (Title / Artist / Duration), and **per-track repeat counts (`1×–99×`)** where Next/Prev step cleanly through each pass
- 🎧 **Output device switching that actually moves the sound**: pick a device in Settings → **Apply** and playback moves there immediately, keeping its position. Settings shows **"Playing on: <device>"** — the endpoint the engine really opened
- 🖥️ **Adaptive proportional window**: scales dynamically to your monitor's work area with comfortable headroom, rounded 20px corners, aspect-locked proportional resize, and Maximize/Restore support
- 🎚️ **Per-device DSD**: choose **Convert to PCM** (safe default) or **DoP** per output device. DoP only turns on after a safe **Test DoP** (lowers the volume, plays a near-silent DSD64 signal, asks you to confirm the DAC showed "DSD")
- 📂 *Open with* for FLAC, WAV and DSD (`.dsf`/`.dff`), drag & drop, playlists (duplicate adds are de-duplicated), and a **File** menu modeled on foobar2000
- 🪶 Frameless window you drag with the left mouse button, plus a `‹` `›` toggle that collapses the right panel into a flush solo-deck mini view across **every** screen

---

## How it works

**Lyra 1.0 is a standalone player.** Its own Rust audio engine (the *Lyra Engine*)
decodes the file and sends the samples to the DAC through **WASAPI exclusive**
without resampling, mixing or digital volume along the way. foobar2000 is
**not installed, launched or required**.

foobar2000 still exists as a **hidden "Advanced / Legacy" backend** for anyone who
specifically wants the old path, but a fresh user never touches it: the native engine
is the default and only normal backend.

- Tauri v2 (Rust + WebView2), React 18, TypeScript, Vite
- Transparent, frameless window
- Latest version: see the [latest release](https://github.com/bitch-im-here/lyra-turntable/releases/latest) and [CHANGELOG.md](CHANGELOG.md). FLAC, WAV and DSD (DSF/DFF), bit-perfect, no foobar2000 needed. For what is still open, see [Known issues](#known-issues) and [Status](#status-as-of-2026-11-27)

> The UI is in English (song titles are shown as tagged). UI strings live in `src/shared/i18n/` (`en.ts`, `vi.ts`, `slsk.ts`), so language toggles remain centralized.

---

## 1. Requirements

| Component | Notes |
|---|---|
| Windows 10/11 x64 | WebView2 is preinstalled. No other software needed for playback |
| A DAC (optional but recommended) | Any WASAPI device works. DoP requires a compatible DAC |

**foobar2000 is not required.** It is only consulted if you deliberately switch to the
hidden legacy backend (see [Settings](#4-using-lyra)); even then Lyra starts it hidden
and closes it only if Lyra started it.

---

## 2. Installation

**Option 1: installer**
Download `Lyra-Turntable-<version>-x64-setup.exe` from the [latest release](https://github.com/bitch-im-here/lyra-turntable/releases/latest) and run it. It installs for the current user only, to
`%LOCALAPPDATA%\Lyra Turntable\lyra.exe`, with no admin rights needed.

Lyra is a standalone app and keeps its own playlists. It does **not** import foobar2000's
playlists; they appear only if you switch to the legacy foobar2000 backend (read live from
foobar2000). Your foobar2000 files are never touched.

**Option 2: build from source**
```powershell
# needs: Node 22.22.2 or newer (or 24.15+), Rust (msvc), VS Build Tools 2022 (C++ workload + Windows SDK)
npm install
npm run tauri dev     # run in development
npx tauri build       # installer lands in target\release\bundle\nsis\
```
The test commands are in [CONTRIBUTING.md](CONTRIBUTING.md).

**Automatic releases.** Every merge into `main` that changes the app runs `.github/workflows/release.yml`: type check, component, smoke, clippy and Rust tests, then the installer build, then a new GitHub Release marked as latest. If a test fails, nothing is published. Docs-only merges do not make a release. The version is the last release + 1 patch; for a minor or major release, raise `version` in `src-tauri/tauri.conf.json` in the same pull request. Text under a `## <version>` heading in `CHANGELOG.md` is copied into the release notes. Pull requests run the same tests and keep the installer as a build artifact for 14 days. The real-window, audio-device and exploratory checks of the release gate cannot run on GitHub, so do them before merging.

To change the icon, edit `app-icon.svg` and run `npx tauri icon app-icon.svg`.

---

## 3. Playing high-resolution files without losing quality (bit-perfect)

The goal is to deliver **exactly the bits in the file** to the DAC, with no resampling,
mixing or digital volume from Windows or any software along the way. Lyra's engine never
touches the audio data; the only things that can degrade it live in **Lyra's Settings**
and in **Windows**.

Lyra shows a **bit-perfect badge** on the turntable while it plays: green with a `✓`
means the samples reached the output API unchanged (e.g. `FLAC 24/96 → 24/96 ✓`), amber
with a `✗` means the device forced a conversion (e.g. `→ shared 48k ✗`).

> Bit-perfect is proven to the **WASAPI API boundary** on this hardware — the bits
> Lyra hands the output API match the file. What the DAC does after that is up to the DAC.

### 3.1 Choose an exclusive output (Lyra ⚙ Settings)
Open **Settings** (the ⚙ button):
- **Output device**: pick your DAC. The list shows each device's highest exclusive-mode rate.
- **Output mode**:
  - **Exclusive** (WASAPI exclusive): built into Windows, works with any DAC, bit-perfect.
  - **Shared**: goes through the Windows mixer (not bit-perfect) — only for troubleshooting.
- **DSD delivery** (per output device): **Convert to PCM** (the safe default, always plays) or
  **DoP** (bit-perfect DSD to a DoP-capable DAC). DoP only turns on after a **Test DoP** — see 3.4.

### 3.2 Volume
The volume knob controls the **device (endpoint) volume** through Windows. Windows applies
it *after* Lyra hands over the samples, so the stream itself stays bit-perfect. On a DAC
with hardware volume this is the DAC's own volume; a device without hardware volume may
ignore it in exclusive mode — then set the level on the DAC or amplifier. For the purest
path, leave the knob at maximum and set the level on the DAC/amp. (Lyra does no DSP,
resampling or ReplayGain of its own, so there is nothing else to switch off in the app.)

### 3.3 Windows
*Control Panel › Sound › <your DAC> › Properties*:
- *Advanced*: enable **Allow applications to take exclusive control of this device**.
- *Enhancements* / *Audio enhancements*: **turn all off**.
- *Spatial sound* (e.g. Dolby Atmos): **Off**.

Windows audio enhancements and spatial sound colour or re-mix the signal; keep them off
for faithful playback.

### 3.4 Hi-res PCM and DSD

**PCM (FLAC, WAV — 44.1 up to 192 kHz, 16/24-bit):** nothing else to do. With WASAPI
exclusive the DAC switches to each track's native sample rate; its display or
indicator light should change accordingly, e.g. 44.1 → 96 → 192 kHz.

**DSD (`.dsf`, `.dff` — uncompressed DSD):** the delivery is chosen **per output device** in
Settings, and remembered for that device:

| Delivery | When to use it | Output | Badge |
|---|---|---|---|
| **Convert to PCM** (default) | Any DAC — always works | DSD decoded to high-rate PCM | `DSD64 → PCM 176.4 kHz` |
| **DoP** | A DoP-capable DAC, after a passing **Test DoP** | WASAPI exclusive, bit-perfect DSD in 24-bit | `Native DSD · DSD64 via DoP ✓` |

**Test DoP** protects your ears: Windows can't tell whether a DAC accepts DoP, and a DoP
stream on a DAC that doesn't would play as loud noise. The test lowers the endpoint volume,
plays a ~5 s near-silent DSD64 signal with DoP on the device, and asks you to confirm the DAC
showed **DSD**. Lyra stays on PCM until you answer **Yes**; it re-asks after you change the DAC
or its driver. (Native DSD over ASIO is deferred until ASIO ships, so that row is hidden.)

Check: while a DSD file plays over DoP, the DAC should show **DSD64**, **DSD128** and so on.
With **Convert to PCM**, Lyra decodes to PCM and the badge says so.

### 3.5 Quick checklist
- [ ] Output mode = Exclusive (not Shared)
- [ ] Output device = your DAC
- [ ] Knob at maximum, listening level set on the DAC/amp (recommended)
- [ ] Windows: exclusive mode allowed, enhancements and spatial sound off
- [ ] Badge is green `✓` while playing

---

## 4. Using Lyra

| Task | How |
|---|---|
| Open a music file | Right-click the file › **Open with › Lyra Turntable**, or **File › Open file…** (Ctrl+O). The file plays in *Default Playlist* |
| Add to the playlist on screen | **File › Add files… / Add folder… / Add location…** (Ctrl+U), or drag & drop onto the window. Adding a folder adds the audio files inside it (sub-folders included, non-audio skipped) |
| Playlists | **New playlist** (Ctrl+N), **Open playlist…**, **Save playlist…** (Ctrl+S). Switch playlists with the picker above the list. **Clear** empties the list |
| Tracks in the list | Click selects (Ctrl / Shift for several, Ctrl+A all), **double-click or Enter plays**, **Delete** or × removes, **drag a track to reorder** (Lyra backend) |
| Seek (needle drop) | Click a groove on the record |
| Transport | The PREV / PLAY / NEXT keys; Space = play/pause, ←/→ = previous/next (steps through repeat passes when loop > 1×). Volume knob: drag up/down, mouse wheel or arrow keys (section 3.2) |
| Show/hide right panel | Click the ‹ / › tab between the deck and right panel (works on every screen) |
| Move / resize window | Drag empty header space to move; drag edges/corners to scale proportionally; click Maximize or double-click title bar |
| Pin on top / min / max / close | The four controls at the top right |
| Equalizer | The **Equalizer** button in the bottom dock. See below |
| Feature menu | Equalizer, Crossfeed, ReplayGain, Signal path, Quality, Library, Playlists, Settings, as a bottom dock under the deck |
| Settings | The ⚙ **Settings** panel: appearance, backend, output device, output mode, DSD routing. Change things, then **Apply** (or **Reset**). A new output device takes effect immediately, keeping the playback position; "Playing on: …" shows where the sound goes |
| System tray | Play / Pause, Next, Previous, **Show Lyra**, Exit |

### Equalizer (EQ)
Open it with the **Equalizer** button in the bottom dock. The EQ is a **64-bit float** stage with
two modes:
- **Graphic** — ten faders (31 Hz … 16 kHz), ±12 dB, with presets (Flat, Bass boost, Vocal,
  Classical, Late night) and **Save as…** for your own.
- **Parametric** — add peak / shelf / pass filters, each with its own frequency, gain and Q;
  drag the numbered nodes on the curve (scroll a node to change Q, double-click to add one).
  **Import ParametricEq.txt…** loads an AutoEq headphone correction (none are bundled, for
  licence reasons — export yours from AutoEq).

The **preamp** slider trims the overall level; **Auto headroom** lowers it automatically so a
boosted curve can't clip. **A/B compare** lets you hear the flat signal.

EQ changes the sound, so it is **not bit-perfect** — the deck badge turns amber and says
`Processed · EQ (64-bit float)` (or `Processed · EQ · DSD64 → PCM 176.4 kHz` when a DSD track
is converted so the EQ can run). Turn the EQ **off** (bypass) and the badge goes green again
and the bytes reaching your DAC are exactly those on disk.

### Settings: backend
The default — and only normal — backend is **Lyra (bit-perfect)**, the native engine.
foobar2000 lives under **Advanced / Legacy** and is there only if you
specifically need the old path; it requires foobar2000 to be installed. Switching
backends never lets two players make sound at once — Lyra stops the one you leave first.

### Default Playlist
- On startup, *Default Playlist* is emptied, **unless** you added tracks to it yourself or it is currently playing.
- Files opened via *Open with* or **File › Open file…** always go to *Default Playlist* and start playing.

### Legacy foobar2000 backend (optional)
If you switch to the legacy backend:
- If foobar2000 is **not running**, Lyra starts it and **fully hides** its window. Closing Lyra also closes foobar2000.
- If foobar2000 is **already running** (you opened it yourself), Lyra shares it and does **not** close it on exit.
- Bit-perfect then depends on foobar2000's own Output / DSP / ReplayGain settings, as in older Lyra releases.

---

## 5. Supported formats

**1.0 (shipping):** FLAC, WAV, and DSD — `.dsf` and `.dff` (uncompressed DSD). All
bit-perfect, decoded by Lyra itself.

**Also playable since 1.0.1 (not yet parity-tested, P1b):** MP3, AAC/M4A, ALAC, Ogg Vorbis, AIFF.

**After 1.0:** Opus, WavPack and APE, plus the ability to
load foobar2000 components as an optional bridge, are planned but **not in 1.0**. Until
then, those formats only play through the legacy foobar2000 backend.

---

## 6. Troubleshooting

| Symptom | Check |
|---|---|
| Badge is amber `✗` / "shared" | You are in Shared output mode, or the device rejected the file's rate in exclusive mode. Set mode = Exclusive, and confirm the device accepts the rate (section 3.1) |
| DAC doesn't change sample rate | You are in Shared mode. Switch to Exclusive. On a laptop, also check which rates the built-in output accepts (section 7.2) |
| Clicks or dropouts in exclusive mode | A short tick when a track starts, changes or is seeked is a known 1.0 issue (see [Known issues](#known-issues)). Ticks in the middle of a track are not expected. Please report them |
| DSD plays as PCM | Your DAC has no DSD support, so Lyra uses DSD→PCM. For native DSD/DoP you need a DSD-capable DAC (section 7) |
| Sound is "wider", louder or coloured | Windows *Audio enhancements* or *Spatial sound* (e.g. Dolby Atmos) is on. Turn both **Off** for the output device |
| Lyra is missing from *Open with* | Launch Lyra once (it registers on first run). Lyra never makes itself the default app |
| The old icon still shows | Windows icon cache. Sign out and back in |
| Something fails and there is no message | Lyra writes a log: `%APPDATA%\com.hoai.turntable\logs\app.<date>.log`. Set `level=debug` in `%APPDATA%\com.hoai.turntable\applog.conf` (one folder above `logs`) for more detail (applies in about a second). Each line has a `tag` and `id` that lead to the code that wrote it ([docs/APPLOG.md](docs/APPLOG.md)) |

---

## 7. The Lyra Engine

Lyra 1.0's audio is its own Rust engine, built as a Cargo workspace of small services.
Quality comes from three things Lyra does itself: exact decoders (FLAC cross-checked
bit-for-bit against libFLAC), WASAPI exclusive output, and
per-device DSD delivery via DoP or conversion to PCM.

A bit-perfect engine can match a reference player, not beat it; the goal was to *prove*
it matches, file by file — which it now does for FLAC and WAV against libFLAC.

### 7.1 What is proven, and what is pending hardware
- **FLAC + WAV:** bit-identical to libFLAC across the test corpus; bit-perfect to the WASAPI API boundary on this machine.
- **DSD → PCM:** works on the development laptop (built-in Senary codec, no DSD DAC), so DSD files are playable everywhere.
- **DoP over WASAPI** still needs verification on a DSD-capable DAC. ASIO output is unavailable.

### Known issues
- **DSD→PCM start-up tick — fixed in 1.0.2 (ADR-017).** The first fraction of a second of a
  DSD track on a device without DSD support used to tick 3–6 times. The output now primes a
  full real-audio cushion and pre-rolls the device buffer before starting the stream, so the
  measured count is **0** (DSD DFF/DSF start, with and without a heavy CPU load). Start
  latency grows slightly (DSD ~130 ms) but stays well under the old target.
- **"Underruns on track change / seek" was mostly a counting artifact — fixed in 1.0.2
  (ADR-017).** The large soak number (460 "underruns") was the idle exclusive stream clocking
  silence while *stopped between tracks*, not the transitions themselves (those underran 0).
  Lyra now counts an underrun only while it is actively feeding the device, so the count
  reflects real glitches. Steady playback, same-spec seek/next/previous and gapless joins are
  **0 underruns** and bit-perfect.

  Still open: in exclusive mode the device is held (and clocks silence) while paused or
  stopped. That silence is no longer counted, but releasing the device on Stop — so other
  apps regain it — is a separate change pending a UX decision (the brief re-open delay on the
  next play); tracked in `docs/BACKLOG-polish.md`.

### Status as of 2026-11-27

**Done**
- FLAC + WAV decode bit-identical to libFLAC across the 82-file corpus; bit-perfect to the WASAPI API boundary.
- DSD (DSF/DFF) playback via DSD→PCM. Perf check on the real device: FLAC 24/192 **0** underruns, bit-perfect; CPU ~0.4 % (FLAC) / ~1.5 % (DSD), ~14 MB RAM.
- Native backend is the default; Lyra keeps its own playlists (no foobar2000 import since 1.0.1).
- UI 0.4.1 fixes (English UI, working dropdowns, device volume knob, playlist select/reorder) pass component and browser tests (UI gate P8.3b).
- 30-minute soak on the real device (823 track changes/seeks): no memory growth (0.05 MB/min).
- Uninstall test (automated) passed; P8 release hygiene (version 1.0.0, third-party notices) done.

**Shipped with known issues (ADR-015, ADR-016)** — Hoai decided on 2026-11-27 to release 1.0.0 with the underrun issues above documented and to fix them properly in 1.0.2. The QA gate is therefore *not* a clean pass on underruns.

**Still pending**
- Underrun fixes (DSD start-up, track change / seek) — 1.0.2.
- UI tests in the real WebView2 window (needs tauri-driver + msedgedriver).
- Hardware checks that need equipment: loopback A/B vs foobar2000, CPU comparison vs foobar2000, DoP on a DSD-capable DAC.

The full list of known weaknesses lives in [`docs/BACKLOG-polish.md`](docs/BACKLOG-polish.md#known-weaknesses-as-of-041-2026-11-26).

### 7.2 Hardware notes
Bit-perfect only works at rates the output device accepts. On the development laptop
(built-in Senary codec) the Windows *Format* list shows only 48 kHz (speakers) and 48/96 kHz
(headphones) — that list is for **shared** mode only. In **exclusive** mode both outputs
accept **44.1–192 kHz, 16/24/32-bit**, so FLAC up to 24/192 plays bit-perfect there. It has
no DSD support, so DSD plays as DSD→PCM 176.4 kHz. Also verified on a **Sony NW-A55 in
USB-DAC mode** (Windows class driver): FLAC 16/44.1, 24/96 and 24/192 bit-perfect, 0 underruns.
DoP requires an external DAC with DoP support.

### 7.3 How it is built
The engine is built by Claude Code subagents (`.claude/agents/lyra-*`), one per service,
with an independent QA agent that compares every result against a reference and a
reviewer that gates each phase. The full plan (architecture, ADRs, phase files, test
strategy, runbook) lives outside this repo in the `learning_code/lyra-engine` folder.

Useful commands:

```powershell
cargo test --workspace                     # unit tests for all crates
cargo clippy --workspace -- -D warnings
target\release\lyra-probe.exe decode <file.flac>   # decode + SHA-256 + spec as JSON
target\release\lyra-probe.exe compare <a> <b>      # bit-exact or tolerance compare
target\release\lyra-play.exe --probe               # list every device's exclusive-mode formats
```

The test corpus is read-only; generated audio, golden decodes and reports stay under
`target/` and are never committed.

---

## Contributing and security

- Want to report a bug or send a pull request? Read [CONTRIBUTING.md](CONTRIBUTING.md).
- Found a security problem? Follow [SECURITY.md](SECURITY.md) and do not post details in a public issue.

---

## 8. Project layout

```
src/                     React UI (Feature-Sliced Design, see AGENTS.md)
  app/                   App shell, TitleBar, AppModals, window sizing & theme tokens
  entities/playback/     PlayerBackend interface, NativeBackend, FoobarBackend, playlists hook
  features/
    player-deck/         Turntable, CassetteDeck (Burgundy & cream / Orange), VU/LED meters, VolumeKnob
    playlist/            PlaylistPanel, Search/Sort filtering, per-track loops, usePlaylistManager
    equalizer/           Equalizer (graphic + parametric), EqCurveSvg, eqDsp, eqPresets
    dsp/                 Crossfeed, ReplayGain, SignalPath
    quality/             QualityTrack, QualityLibrary, TrackCharts, LibraryCharts
    soulseek/            SoulseekPanel (Search, Downloads + Open folder, Settings, Setup)
    settings/            SettingsPanel, DsdDelivery, Light/Dark Walnut appearance
    feature-dock/        Bottom FeatureMenu dock & icons
  shared/                Reusable UI primitives (`shared/ui/`), i18n (`shared/i18n/`), Tauri API helpers
src-tauri/               Tauri app shell
  src/lib.rs             command wiring, crash recovery, tray, single instance
  src/engine/            native engine control, device probing, event stream
  src/soulseek/          slskd sidecar supervision, pollers, credential & folder helpers
  src/window_aspect.rs   Win32 `WM_SIZING` aspect-locked proportional resize
  src/{library,settings,quality,replaygain,albums,foobar,paths,volume}.rs
  tauri.conf.json, capabilities/default.json
crates/                  Lyra Engine (Rust, one crate per service)
  lyra-core              shared types, traits, events (S01)
  lyra-decode            FLAC/WAV decoding, sample-accurate seek (S02)
  lyra-output            WASAPI exclusive/shared output, device tap (S04)
  lyra-dsd               DSF/DFF, DoP, DSD→PCM (S03)
  lyra-engine            transport, queue, gapless, routing (S05)
  lyra-library           tags, artwork, cue, playlists (S06)
  lyra-plugin            plugin ABI, foobar2000 bridge (post-1.0)
tools/
  lyra-probe             QA CLI: decode / compare / align / capture / meta / mute
  lyra-play              headless player: --probe, --tap, exclusive/shared
tests/parity/            QA harness (golden.ps1, run.ps1, p1.ps1, synth.ps1, fb2k_meta.ps1)
.claude/agents/          the lyra-* Claude Code subagents that build the engine
docs/
  images/, capture/      README screenshots and the script that re-renders them
  BACKLOG-polish.md      small finishing touches, parked on purpose
CHANGELOG.md             release notes
```

`Cargo.toml` at the root is a workspace containing `src-tauri`, `crates/*` and `tools/*`.

To refresh the screenshots after a UI change: run `npx vite --port 1420`, then
`python docs/capture/capture.py` (needs `pip install playwright`; the script uses the
Edge that ships with Windows, and ffmpeg to build the GIF). The album art and track list
in the screenshots are sample data.
