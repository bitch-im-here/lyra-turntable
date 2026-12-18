# Flow: DSP Pipeline (EQ, Crossfeed, ReplayGain, Signal Path) & Audio Quality

## Key Files
- Equalizer: `src/features/equalizer/{Equalizer.tsx,EqCurveSvg.tsx,eqDsp.ts,eqPresets.ts,equalizer.css}`, `src-tauri/src/eq.rs`, `crates/lyra-eq/`
- DSP panels: `src/features/dsp/{Crossfeed.tsx,CrossfeedDiagrams.tsx,ReplayGain.tsx,useReplayGain.ts,SignalPath.tsx,useSignalPath.ts,dsp.css}`, `src-tauri/src/{crossfeed,replaygain,signalpath}.rs`, `crates/lyra-crossfeed/`, `crates/lyra-core/src/{replaygain,signalpath}.rs`
- Quality analyzer: `src/features/quality/{QualityTrack.tsx,QualityLibrary.tsx,TrackCharts.tsx,LibraryCharts.tsx,useQuality.ts,usePlaylistVerdicts.ts,types.ts,quality.css}`, `src-tauri/src/{quality,audio_files}.rs`, `crates/lyra-analysis/`

## Architecture Notes
1. **Equalizer (`Equalizer.tsx`):**
   - Renders as a full overlay (`.eq-overlay.has-drawer`) over the right column alongside `.deck` so `.drawer` collapse still operates.
   - Supports 10-band Graphic EQ, Parametric EQ (interactive draggable frequency/gain/Q nodes on `EqCurveSvg`), Auto-headroom clipping protection, A/B compare, and `ParametricEq.txt` AutoEQ import (`eq_read_text`).
   - Debounced live updates via `eq_set` swap filters in the running engine (`EngineCommand::SetEq`) and toggle `Processed · EQ` vs bit-perfect badges immediately.
2. **Crossfeed & ReplayGain (`src/features/dsp/`):**
   - **Crossfeed:** Bauer/Chu Moy presets (`Natural`, `Classic`, `Strong`, `Custom`) stored per output device ID (`crossfeed_get`/`crossfeed_set`).
   - **ReplayGain:** Option B (64-bit float digital gain in DSP stage). Clamps positive boost (`RG + preamp`) to `MAX_BOOST_DB = +12 dB` for hearing safety and treats below-gate silent files as `0 dB` (`silent`). Loudness scan (`replaygain_scan`) caches into `replaygain.sqlite` read-only; writing file tags (`replaygain_write_tags`) requires explicit confirmation modal naming target tracks.
3. **Signal Path (`SignalPath.tsx`):**
   - Live Roon-style stage breakdown (`Source -> Decoder -> ReplayGain -> EQ -> Crossfeed -> Output -> Device`) via `signal_path_get` and `signal://path` updates, detailing exactly why output is bit-perfect (`green`) or processed (`amber`).
4. **Audio Quality (`QualityTrack` & `QualityLibrary`):**
   - **Read-only** spectral, cutoff, dynamic-range (`DR`), and EBU R128 (`LUFS` / `dBTP`) analyzer backed by `analysis.sqlite` cache.
   - `App.tsx` owns `const libraryScan = useLibraryScan(activePanel === "library")` so background library scans continue safely while navigating across panels, and `audio_files::collect_audio_files` shares recursive folder traversal cleanly with `albums.rs`.
