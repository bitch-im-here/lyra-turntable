//! ReplayGain settings, gain resolution, scanning and tag-writing commands
//! (ADR-021).
//!
//! The webview owns the ReplayGain UI. These commands:
//! * [`replaygain_get`] / [`replaygain_set`] — the persisted mode + preamps.
//! * [`replaygain_resolve`] — given a track and the queue context, return the gain
//!   to apply **and how** ([`lyra_core::resolve_replaygain`]): a `deviceVolume`
//!   attenuation the app realizes through the endpoint volume (bit-perfect), or a
//!   `digital` gain the app pushes to the engine ([`EngineCommand::SetGain`]).
//! * [`replaygain_scan`] — measure loudness and store the values in Lyra's DB on a
//!   background thread (read-only on the audio files), cancellable.
//! * [`replaygain_write_tags`] — the **explicit, opt-in** action that writes
//!   `REPLAYGAIN_*` tags back into files. Never called by a scan; refuses to touch
//!   the read-only music corpus.
//!
//! The scan and resolve are read-only on the audio files; only [`replaygain_write_tags`]
//! modifies them, and only when the user explicitly invokes it.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use lyra_core::{resolve_replaygain, GainSource, ReplayGainConfig, ReplayGainMode};
use lyra_library::{read_tag_values, read_tags, scan_album, scan_track, write_tags, ReplayGainStore};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::engine::EngineState;
use crate::settings;

/// Progress channel for a ReplayGain scan.
pub const SCAN_CHANNEL: &str = "replaygain://progress";

/// The read-only music corpus `write_tags` must never modify (CLAUDE.md §3).
const READONLY_CORPUS: &str = r"C:\SoulSeek_Music\complete";

/// Persisted / webview-facing ReplayGain configuration.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RgSettings {
    /// `"off" | "track" | "album" | "auto"`.
    pub mode: String,
    /// Extra preamp (dB) on top of a tagged / measured gain.
    pub preamp_with_rg_db: f64,
    /// Flat preamp (dB) for files with no ReplayGain value (default −6).
    pub preamp_without_rg_db: f64,
    /// Cap the gain by the peak so it cannot clip.
    pub prevent_clipping: bool,
}

impl Default for RgSettings {
    fn default() -> Self {
        Self { mode: "off".into(), preamp_with_rg_db: 0.0, preamp_without_rg_db: -6.0, prevent_clipping: true }
    }
}

impl RgSettings {
    /// Build the core config.
    #[must_use]
    pub fn to_core(&self) -> ReplayGainConfig {
        ReplayGainConfig {
            mode: ReplayGainMode::from_str_or_off(&self.mode),
            preamp_with_rg_db: self.preamp_with_rg_db,
            preamp_without_rg_db: self.preamp_without_rg_db,
            prevent_clipping: self.prevent_clipping,
        }
    }
}

/// Tauri-managed ReplayGain state: the lazily-opened store plus scan control flags.
#[derive(Default)]
pub struct ReplayGainState {
    store: Mutex<Option<ReplayGainStore>>,
    cancel: Arc<AtomicBool>,
    scanning: Arc<AtomicBool>,
}

fn db_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::paths::config_dir(app)?.join("replaygain.sqlite"))
}

fn with_store<T>(
    app: &AppHandle,
    state: &ReplayGainState,
    f: impl FnOnce(&mut ReplayGainStore) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = state.store.lock().unwrap();
    if guard.is_none() {
        let path = db_path(app)?;
        *guard = Some(ReplayGainStore::open(&path).map_err(|e| e.to_string())?);
    }
    f(guard.as_mut().expect("store just opened"))
}

/// Read the persisted ReplayGain settings.
#[tauri::command]
pub fn replaygain_get(app: AppHandle) -> RgSettings {
    settings::load(&app).replaygain
}

/// Persist the ReplayGain settings. The gain is applied per track by the webview via
/// [`replaygain_resolve`] (device volume or [`EngineCommand::SetGain`]), so this only
/// stores the choice; a `mode = off` resolve yields unity and the app clears any gain.
#[tauri::command]
pub fn replaygain_set(app: AppHandle, settings_in: RgSettings) -> Result<(), String> {
    settings::update(&app, |s| s.replaygain = settings_in).map(|_| ())
}

/// The resolved gain for one track, for the webview to apply.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedGainDto {
    /// Total gain in dB.
    pub gain_db: f64,
    /// The relevant peak (linear), if known.
    pub peak: Option<f64>,
    /// `"none" | "deviceVolume" | "digital"`.
    pub source: &'static str,
    /// `"none" | "track" | "album" | "untagged"`.
    pub basis: &'static str,
    /// `true` when the clipping cap reduced the gain.
    pub clipping_prevented: bool,
    /// `true` when the +12 dB hearing-safety cap limited the boost.
    pub capped: bool,
    /// `true` when the file is silent / below the loudness gate (0 dB applied).
    pub silent: bool,
    /// Linear scalar for `gain_db` (`10^(dB/20)`), e.g. for an endpoint-volume target.
    pub linear: f64,
    /// The dB the engine should apply digitally (0 for device-volume / none).
    pub digital_db: f64,
    // --- The RAW measured/stored values (from a Lyra scan or the file's tags), shown in
    // the per-track leveling table regardless of the mode. `measured` is true when ANY of
    // them is known (so the table can say "not measured" instead of "—" otherwise). ---
    /// Measured track gain (dB), if known.
    pub track_gain_db: Option<f64>,
    /// Measured album gain (dB), if known.
    pub album_gain_db: Option<f64>,
    /// Measured track peak (linear), if known.
    pub track_peak: Option<f64>,
    /// Measured album peak (linear), if known.
    pub album_peak: Option<f64>,
    /// `true` when the file has any stored/tagged ReplayGain value.
    pub measured: bool,
}

/// Resolve the gain to apply for a track given the current mode/preamps and the queue
/// context. Prefers stored (scanned) values, falling back to the file's existing
/// `REPLAYGAIN_*` tags. Read-only.
///
/// * `is_album_in_order` — the webview says whether the current queue is this track's
///   whole album in order (for `Auto`).
/// * `device_volume_available` — whether the active output has an endpoint-volume
///   control (so an attenuation can stay bit-perfect). Defaults to `true`.
#[tauri::command]
pub fn replaygain_resolve(
    app: AppHandle,
    state: State<'_, ReplayGainState>,
    path: String,
    is_album_in_order: Option<bool>,
    device_volume_available: Option<bool>,
) -> Result<ResolvedGainDto, String> {
    let (values, r) = resolve_core(&app, &state, &path, is_album_in_order, device_volume_available)?;
    Ok(to_dto(&values, &r))
}

/// Resolve the gain for a track **and apply it** to the running engine: push the
/// digital part via [`EngineCommand::SetGain`] (0 dB for device-volume / off) and
/// record the source for the signal path. Returns the resolved values so the webview
/// can realize a `deviceVolume` attenuation through the endpoint volume. The UI calls
/// this on a track change or when the ReplayGain mode changes.
#[tauri::command]
pub fn replaygain_apply(
    app: AppHandle,
    rg_state: State<'_, ReplayGainState>,
    engine_state: State<'_, EngineState>,
    path: String,
    is_album_in_order: Option<bool>,
    device_volume_available: Option<bool>,
) -> Result<ResolvedGainDto, String> {
    let (values, r) = resolve_core(&app, &rg_state, &path, is_album_in_order, device_volume_available)?;
    let dto = to_dto(&values, &r);
    crate::engine::apply_replaygain(&app, &engine_state, dto.source, r.gain_db, r.digital_db());
    Ok(dto)
}

/// Shared resolve: prefer stored (scanned) values, fall back to the file's existing
/// tags, then the user's config + queue context.
fn resolve_core(
    app: &AppHandle,
    state: &ReplayGainState,
    path: &str,
    is_album_in_order: Option<bool>,
    device_volume_available: Option<bool>,
) -> Result<(lyra_core::TrackGain, lyra_core::ResolvedGain), String> {
    let cfg = settings::load(app).replaygain.to_core();
    let p = PathBuf::from(path);
    let values = with_store(app, state, |store| store.get(&p).map_err(|e| e.to_string()))?
        .or_else(|| read_tags(&p).ok().map(|m| read_tag_values(&m)))
        .unwrap_or_default();
    let resolved = resolve_replaygain(
        &cfg,
        &values,
        is_album_in_order.unwrap_or(false),
        device_volume_available.unwrap_or(true),
    );
    Ok((values, resolved))
}

/// Convert a core [`lyra_core::ResolvedGain`] (+ the raw measured values) into the DTO.
fn to_dto(values: &lyra_core::TrackGain, r: &lyra_core::ResolvedGain) -> ResolvedGainDto {
    let source = match r.source {
        GainSource::None => "none",
        GainSource::DeviceVolume => "deviceVolume",
        GainSource::Digital => "digital",
    };
    let basis = match r.basis {
        lyra_core::GainBasis::None => "none",
        lyra_core::GainBasis::Track => "track",
        lyra_core::GainBasis::Album => "album",
        lyra_core::GainBasis::Untagged => "untagged",
        lyra_core::GainBasis::Silent => "silent",
    };
    let measured = values.track_gain_db.is_some()
        || values.album_gain_db.is_some()
        || values.track_peak.is_some()
        || values.album_peak.is_some();
    ResolvedGainDto {
        gain_db: r.gain_db,
        peak: r.peak,
        source,
        basis,
        clipping_prevented: r.clipping_prevented,
        capped: r.capped,
        silent: matches!(r.basis, lyra_core::GainBasis::Silent),
        linear: r.linear(),
        digital_db: r.digital_db(),
        track_gain_db: values.track_gain_db,
        album_gain_db: values.album_gain_db,
        track_peak: values.track_peak,
        album_peak: values.album_peak,
        measured,
    }
}

/// One progress tick for a ReplayGain scan.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RgScanProgress {
    /// Tracks measured so far.
    pub done: u64,
    /// Total tracks to measure.
    pub total: u64,
    /// The track just measured.
    pub path: String,
    /// Its computed track gain (dB), if measurable.
    pub track_gain_db: Option<f64>,
    /// `true` on the final tick.
    pub finished: bool,
    /// `true` if cancelled.
    pub cancelled: bool,
}

/// Scan tracks for ReplayGain on a background thread, storing the values in Lyra's
/// DB. When `album` is true the tracks are measured as one album (shared album
/// gain/peak); otherwise each is an independent track. Progress on
/// [`SCAN_CHANNEL`]; cancellable with [`replaygain_cancel`].
///
/// Read-only on the audio files — only the store is written.
///
/// # Errors
/// Returns an error if a scan is already running or the store cannot be opened.
#[tauri::command]
pub fn replaygain_scan(
    app: AppHandle,
    state: State<'_, ReplayGainState>,
    paths: Vec<String>,
    album: Option<bool>,
) -> Result<u64, String> {
    if state.scanning.swap(true, Ordering::SeqCst) {
        return Err("a ReplayGain scan is already in progress".into());
    }
    state.cancel.store(false, Ordering::SeqCst);
    let album = album.unwrap_or(false);
    let files: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let total = files.len() as u64;
    applog::applog!(info, APP_RG, 1, "ReplayGain scan requested", P2("files", total), P2("album", album));

    let db = match db_path(&app) {
        Ok(p) => p,
        Err(e) => {
            state.scanning.store(false, Ordering::SeqCst);
            return Err(e);
        }
    };
    let cancel = Arc::clone(&state.cancel);
    let scanning = Arc::clone(&state.scanning);
    let done = Arc::new(AtomicU64::new(0));
    let app2 = app.clone();

    std::thread::Builder::new()
        .name("lyra-replaygain-scan".into())
        .spawn(move || {
            let mut store = match ReplayGainStore::open(&db) {
                Ok(s) => s,
                Err(e) => {
                    let _ = app2.emit(SCAN_CHANNEL, RgScanProgress { done: 0, total, path: e.to_string(), track_gain_db: None, finished: true, cancelled: false });
                    scanning.store(false, Ordering::SeqCst);
                    return;
                }
            };
            let mut cancelled = false;
            if album {
                // One album: measure all together for the shared album gain. (No
                // mid-album progress ticks; it is one logical unit.)
                if cancel.load(Ordering::Relaxed) {
                    cancelled = true;
                } else if let Ok(rows) = scan_album(&mut store, &files) {
                    for (p, v) in rows {
                        let n = done.fetch_add(1, Ordering::Relaxed) + 1;
                        let _ = app2.emit(SCAN_CHANNEL, RgScanProgress { done: n, total, path: p.to_string_lossy().into_owned(), track_gain_db: v.track_gain_db, finished: false, cancelled: false });
                    }
                }
            } else {
                for f in &files {
                    if cancel.load(Ordering::Relaxed) {
                        cancelled = true;
                        break;
                    }
                    let gain = scan_track(&mut store, f).ok().and_then(|v| v.track_gain_db);
                    let n = done.fetch_add(1, Ordering::Relaxed) + 1;
                    let _ = app2.emit(SCAN_CHANNEL, RgScanProgress { done: n, total, path: f.to_string_lossy().into_owned(), track_gain_db: gain, finished: false, cancelled: false });
                }
            }
            let _ = app2.emit(SCAN_CHANNEL, RgScanProgress { done: done.load(Ordering::Relaxed), total, path: String::new(), track_gain_db: None, finished: true, cancelled });
            scanning.store(false, Ordering::SeqCst);
        })
        .map_err(|e| {
            state.scanning.store(false, Ordering::SeqCst);
            e.to_string()
        })?;
    Ok(total)
}

/// Cancel a running ReplayGain scan.
#[tauri::command]
pub fn replaygain_cancel(state: State<'_, ReplayGainState>) {
    applog::applog!(info, APP_RG, 2, "ReplayGain scan cancel requested");
    state.cancel.store(true, Ordering::SeqCst);
}

/// `true` if a ReplayGain scan is running.
#[tauri::command]
pub fn replaygain_scanning(state: State<'_, ReplayGainState>) -> bool {
    state.scanning.load(Ordering::SeqCst)
}

/// Result of a `write_tags` request for one file.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTagResult {
    /// The file.
    pub path: String,
    /// `true` when the tags were written.
    pub written: bool,
    /// Why it was skipped / failed, if `written` is false.
    pub error: Option<String>,
}

/// Write stored ReplayGain values into the given files' tags — the **explicit,
/// opt-in** action the UI confirms. Refuses any path under the read-only music
/// corpus. Files with no stored values (never scanned) are skipped.
///
/// This modifies the audio files; it is never called by a scan or by playback.
#[tauri::command]
pub fn replaygain_write_tags(
    app: AppHandle,
    state: State<'_, ReplayGainState>,
    paths: Vec<String>,
) -> Result<Vec<WriteTagResult>, String> {
    let mut out = Vec::with_capacity(paths.len());
    applog::applog!(info, APP_RG, 3, "writing ReplayGain tags to files", P2("files", paths.len()));
    for path in paths {
        let p = PathBuf::from(&path);
        if is_under_readonly_corpus(&p) {
            out.push(WriteTagResult { path, written: false, error: Some("refused: read-only music corpus".into()) });
            continue;
        }
        let values = match with_store(&app, &state, |store| store.get(&p).map_err(|e| e.to_string())) {
            Ok(Some(v)) => v,
            Ok(None) => {
                out.push(WriteTagResult { path, written: false, error: Some("not scanned: no stored ReplayGain values".into()) });
                continue;
            }
            Err(e) => {
                out.push(WriteTagResult { path, written: false, error: Some(e) });
                continue;
            }
        };
        match write_tags(&p, &values) {
            Ok(()) => out.push(WriteTagResult { path, written: true, error: None }),
            Err(e) => out.push(WriteTagResult { path, written: false, error: Some(e.to_string()) }),
        }
    }
    let _ = state; // store already used above
    Ok(out)
}

/// `true` when `path` is inside the read-only corpus (case-insensitive prefix).
fn is_under_readonly_corpus(path: &Path) -> bool {
    let p = path.to_string_lossy().to_ascii_lowercase().replace('/', "\\");
    p.starts_with(&READONLY_CORPUS.to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rg_settings_default_off() {
        let c = RgSettings::default().to_core();
        assert_eq!(c.mode, ReplayGainMode::Off);
        assert!((c.preamp_without_rg_db + 6.0).abs() < 1e-9);
    }

    #[test]
    fn maps_modes() {
        assert_eq!(RgSettings { mode: "album".into(), ..Default::default() }.to_core().mode, ReplayGainMode::Album);
        assert_eq!(RgSettings { mode: "auto".into(), ..Default::default() }.to_core().mode, ReplayGainMode::Auto);
        assert_eq!(RgSettings { mode: "nonsense".into(), ..Default::default() }.to_core().mode, ReplayGainMode::Off);
    }

    #[test]
    fn readonly_corpus_is_refused() {
        assert!(is_under_readonly_corpus(Path::new(r"C:\SoulSeek_Music\complete\x\a.flac")));
        assert!(is_under_readonly_corpus(Path::new(r"c:/soulseek_music/complete/x/a.flac")));
        assert!(!is_under_readonly_corpus(Path::new(r"C:\Users\me\Music\a.flac")));
    }
}
