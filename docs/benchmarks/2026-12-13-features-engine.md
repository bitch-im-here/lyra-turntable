# Features engine (ReplayGain · Crossfeed · Signal path · Album library) — verification

Run: `features-engine-001` · branch `feat/engine-002` · backend only (no UI).
Scope: the engine / library / Tauri-command layer for the four design-004 features, so a
later UI run can wire them. ADRs 020–023 (plan `DECISIONS.md`).

This is a **code + unit/integration verification** pass. No hardware audio benchmark was run
(this run may open audio devices only muted, and never while another Lyra instance is running):
the per-format audio tables and the corpus performance numbers are deferred to the UI run /
a dedicated benchmark pass (see "Not measured on hardware").

## Build & lint gate

| Check | Result |
|---|---|
| `cargo test --workspace` | **all green** (see per-crate counts below) |
| `cargo clippy --workspace --all-targets -- -D warnings` | **clean** |
| Offline parity (all DSP off) | byte-identical / bit-perfect (engine tests, below) |

Per-crate tests passing: lyra-core **28**, lyra-crossfeed **5**, lyra-eq **22**,
lyra-analysis **37**, lyra-library **69**, lyra-engine **56**, turntable **27**
(plus integration tests: analysis read-only, library corpus/cue, engine doctest).

## 1. ReplayGain (ADR-021)

| Property | Evidence |
|---|---|
| RG 2.0 reference −18 LUFS | `gain_from_loudness` unit test (`−12 LUFS → −6 dB`, `−23 → +5`) |
| Mode selection Off/Track/Album/Auto | `resolve` tests: Off = unity; Auto = album when ordered album else track; Album falls back to track |
| Untagged preamp −6 dB | `untagged_uses_flat_preamp` |
| Clipping prevention by peak | `clipping_prevention_caps_the_gain` (`gain·peak ≤ 1`) |
| Prefer device volume for attenuation | `attenuation_prefers_device_volume_when_available`; positive gain → digital |
| **Device-volume path leaves samples byte-identical** | engine `gain_zero_is_byte_identical` (device-volume path sends `SetGain(0)`, so the engine never alters samples); digital path = `digital_gain_attenuates_and_is_processed` |
| Gain math vs ffmpeg ebur128 ≤ 0.2 LU | **inherited** — RG = `−18 − LUFS` over the same EBU R128 measurement validated to ≤ 0.2 LU in ADR-019; not re-measured here |
| RG off = byte-identical | engine `gain_zero_is_byte_identical` (byte-equal to source, bit-perfect) |
| **Scan leaves audio files byte-identical** | library `scan_leaves_the_audio_file_byte_identical` (hash before/after) |
| write-tags never runs implicitly | `write_tags` is a separate fn, never called by `scan_*`; Tauri `replaygain_write_tags` is a distinct command and **refuses the read-only corpus** (`readonly_corpus_is_refused`) |
| Album gain = album as one stream | `album_scan_shares_album_values` (shared album gain/peak; per-track gains differ) |

Storage: `ReplayGainStore` SQLite keyed `(path, mtime, size)`; stale on file change
(`mtime_or_size_change_invalidates_the_row`).

## 2. Crossfeed (ADR-020)

| Property | Evidence |
|---|---|
| Default OFF, Natural pre-selected | `default_is_disabled_with_natural_preselected` |
| Off = byte-identical | engine `crossfeed_off_is_byte_identical` (bit-perfect) |
| On = processed | engine `crossfeed_on_is_processed_and_alters_samples` + live `set_crossfeed_live_emits_format_changed` |
| **Cross-channel response is a low-pass at the feed level** (vs libbs2b curve) | `cross_channel_is_a_lowpass_at_feed_level`: DC gain = `g` (−4 dB ≈ 0.63), ≈ −3 dB at the 700 Hz cut, strong HF roll-off |
| Stronger preset feeds more low-end | `strong_preset_feeds_more_than_natural` |
| Hard-panned leaks (low-passed) into the far ear | `hard_panned_leaks_into_the_far_ear` |
| Centre (mono) image preserved | `mono_signal_is_preserved_exactly` (< 1e-12) + engine `mono_crossfeed_preserves_center_through_the_chain` |

Reference: bs2b (cited in the crate docs + ADR-020). Numeric curves match bs2b's qualitative
shape; Lyra's exact-complement direct shelf is a documented improvement (perfect centre).

## 3. Signal path (ADR-022)

| State | Evidence |
|---|---|
| All DSP off → every stage green, bit-perfect | `all_off_is_bit_perfect` |
| EQ + crossfeed → those stages amber | `eq_and_crossfeed_mark_processed` |
| ReplayGain via device volume → green | `device_volume_replaygain_stays_green` |
| DSD→PCM → output stage amber | `dsd_to_pcm_marks_output_processed` |

Built in the app from the engine's `Format` event + live DSP state; emitted on `signal_path`,
cached for `signal_path_get`. Updates on every change (new track, EQ/crossfeed/RG toggle,
output re-negotiation).

## 4. Album library (ADR-023)

| Property | Evidence |
|---|---|
| Format tiers DSD ▸ Hi-Res ▸ CD ▸ Lossy | `tiers_classify_by_format` |
| Dominant tier + odd-track flag | `groups_by_album_and_picks_highest_tier` |
| NFC/NFD (Vietnamese) group together | `nfd_and_nfc_album_names_group_together` |
| Missing tags → Unknown | `missing_tags_fall_back_to_unknown` |
| Filters + search + pagination | `filters_search_and_paging` (tier, codec, min-rate, search, 27 albums / 10 per page → 3 pages) |
| Facet counts per tier/codec | `facets_count_tiers_and_formats` |
| Recently-added sort | `recently_added_sort_is_newest_first` |
| Verdict filter + worst-verdict | `verdict_filter_and_worst_verdict` |
| Stable album id across rebuilds | `stable_id_survives_rebuild` |
| Cover art cached to app dir only | `cache_album_cover` writes under the cache dir, never the music folder (CLAUDE.md) |

## Not measured on hardware (deferred to the UI run / benchmark pass)

- **Per-format audio benchmark tables** (bit-perfect device tap, underruns, CPU/RAM, latency)
  for each feature on/off — this run opens no real device.
- **Playback during a ReplayGain scan = 0 underruns** on hardware. By construction the scan
  runs on its own thread and never touches the engine or the device (identical pattern to the
  ADR-019 quality scan, which measured 0 underruns during playback).
- **Corpus performance** for the 1,208-track album index build and query.
- **Gain-vs-ffmpeg ≤ 0.2 LU** re-measured on the corpus (the underlying loudness engine met
  this bar in ADR-019; RG is a linear offset of it).
- Device-volume ReplayGain on a DAC with a real hardware volume control (WASAPI exclusive).

## Files

- Engine/DSP: `crates/lyra-crossfeed`, `crates/lyra-engine/src/dsp.rs`,
  `crates/lyra-core/src/{crossfeed,replaygain,signalpath}.rs`.
- Library: `crates/lyra-library/src/{replaygain,albums}.rs`,
  `crates/lyra-analysis/src/replaygain.rs`.
- App: `src-tauri/src/{crossfeed,replaygain,signalpath,albums}.rs`.
