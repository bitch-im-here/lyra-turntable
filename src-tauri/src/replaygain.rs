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
use lyra_library::{
    read_tag_values, read_tags, scan_album, scan_track, write_tags, ReplayGainStore,
};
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
        Self {
            mode: "off".into(),
            preamp_with_rg_db: 0.0,
            preamp_without_rg_db: -6.0,
            prevent_clipping: true,
        }
    }
}

impl RgSettings {
    fn validate(&self) -> Result<(), String> {
        if !matches!(self.mode.as_str(), "off" | "track" | "album" | "auto") {
            return Err(format!("invalid ReplayGain mode: {}", self.mode));
        }
        if !self.preamp_with_rg_db.is_finite() || !self.preamp_without_rg_db.is_finite() {
            return Err("ReplayGain preamp values must be finite".into());
        }
        Ok(())
    }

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

fn with_store_at<T>(
    db: &Path,
    state: &ReplayGainState,
    f: impl FnOnce(&mut ReplayGainStore) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = state.store.lock().unwrap();
    if guard.is_none() {
        *guard = Some(ReplayGainStore::open(db).map_err(|e| e.to_string())?);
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
    set_with(settings_in, |edit| settings::update(&app, edit))
}

/// Body of [`replaygain_set`] with the settings update passed in.
fn set_with(
    settings_in: RgSettings,
    update: impl FnOnce(&dyn Fn(&mut settings::AppSettings)) -> Result<settings::AppSettings, String>,
) -> Result<(), String> {
    settings_in.validate()?;
    update(&|s| s.replaygain = settings_in.clone()).map(|_| ())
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
    let (values, r) = resolve_core(
        &app,
        &state,
        &path,
        is_album_in_order,
        device_volume_available,
    )?;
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
    let (values, r) = resolve_core(
        &app,
        &rg_state,
        &path,
        is_album_in_order,
        device_volume_available,
    )?;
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
    resolve_core_at(
        &db_path(app)?,
        &cfg,
        state,
        path,
        is_album_in_order,
        device_volume_available,
    )
}

fn resolve_core_at(
    db: &Path,
    cfg: &ReplayGainConfig,
    state: &ReplayGainState,
    path: &str,
    is_album_in_order: Option<bool>,
    device_volume_available: Option<bool>,
) -> Result<(lyra_core::TrackGain, lyra_core::ResolvedGain), String> {
    let p = PathBuf::from(path);
    let values = with_store_at(db, state, |store| store.get(&p).map_err(|e| e.to_string()))?
        .or_else(|| {
            if !lyra_library::is_local_entry(&p) {
                return None;
            }
            read_tags(&p).ok().map(|m| read_tag_values(&m))
        })
        .unwrap_or_default();
    let resolved = resolve_replaygain(
        cfg,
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
    let app2 = app.clone();
    start_scan(
        &state,
        paths,
        album,
        || db_path(&app),
        move |ev| {
            let _ = app2.emit(SCAN_CHANNEL, ev);
        },
    )
}

/// Body of [`replaygain_scan`] with the store path and the progress sink passed in.
fn start_scan(
    state: &ReplayGainState,
    paths: Vec<String>,
    album: Option<bool>,
    db_path: impl FnOnce() -> Result<PathBuf, String>,
    emit: impl Fn(RgScanProgress) + Send + 'static,
) -> Result<u64, String> {
    if state.scanning.swap(true, Ordering::SeqCst) {
        return Err("a ReplayGain scan is already in progress".into());
    }
    state.cancel.store(false, Ordering::SeqCst);
    let album = album.unwrap_or(false);
    let files: Vec<PathBuf> = paths
        .into_iter()
        .map(PathBuf::from)
        .filter(|p| lyra_library::is_local_entry(p))
        .collect();
    let total = files.len() as u64;
    applog::applog!(
        info,
        APP_RG,
        1,
        "ReplayGain scan requested",
        P2("files", total),
        P2("album", album)
    );

    let db = match db_path() {
        Ok(p) => p,
        Err(e) => {
            state.scanning.store(false, Ordering::SeqCst);
            return Err(e);
        }
    };
    let cancel = Arc::clone(&state.cancel);
    let scanning = Arc::clone(&state.scanning);
    let done = Arc::new(AtomicU64::new(0));

    std::thread::Builder::new()
        .name("lyra-replaygain-scan".into())
        .spawn(move || {
            run_scan_worker(db, files, album, cancel, scanning, done, emit);
        })
        .map_err(|e| {
            state.scanning.store(false, Ordering::SeqCst);
            e.to_string()
        })?;
    Ok(total)
}

fn run_scan_worker(
    db: PathBuf,
    files: Vec<PathBuf>,
    album: bool,
    cancel: Arc<AtomicBool>,
    scanning: Arc<AtomicBool>,
    done: Arc<AtomicU64>,
    emit: impl Fn(RgScanProgress),
) {
    let total = files.len() as u64;
    let mut store = match ReplayGainStore::open(&db) {
        Ok(s) => s,
        Err(e) => {
            emit(RgScanProgress {
                done: 0,
                total,
                path: e.to_string(),
                track_gain_db: None,
                finished: true,
                cancelled: false,
            });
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
                emit(RgScanProgress {
                    done: n,
                    total,
                    path: p.to_string_lossy().into_owned(),
                    track_gain_db: v.track_gain_db,
                    finished: false,
                    cancelled: false,
                });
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
            emit(RgScanProgress {
                done: n,
                total,
                path: f.to_string_lossy().into_owned(),
                track_gain_db: gain,
                finished: false,
                cancelled: false,
            });
        }
    }
    emit(RgScanProgress {
        done: done.load(Ordering::Relaxed),
        total,
        path: String::new(),
        track_gain_db: None,
        finished: true,
        cancelled,
    });
    scanning.store(false, Ordering::SeqCst);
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
    write_tags_at(&db_path(&app)?, &state, paths)
}

fn write_tags_at(
    db: &Path,
    state: &ReplayGainState,
    paths: Vec<String>,
) -> Result<Vec<WriteTagResult>, String> {
    let mut out = Vec::with_capacity(paths.len());
    applog::applog!(
        info,
        APP_RG,
        3,
        "writing ReplayGain tags to files",
        P2("files", paths.len())
    );
    for path in paths {
        let p = PathBuf::from(&path);
        if is_under_readonly_corpus(&p) {
            out.push(WriteTagResult {
                path,
                written: false,
                error: Some("refused: read-only music corpus".into()),
            });
            continue;
        }
        if !lyra_library::is_local_entry(&p) {
            out.push(WriteTagResult {
                path,
                written: false,
                error: Some("refused: path must be a local file".into()),
            });
            continue;
        }
        let values =
            match with_store_at(db, state, |store| store.get(&p).map_err(|e| e.to_string())) {
                Ok(Some(v)) => v,
                Ok(None) => {
                    out.push(WriteTagResult {
                        path,
                        written: false,
                        error: Some("not scanned: no stored ReplayGain values".into()),
                    });
                    continue;
                }
                Err(e) => {
                    out.push(WriteTagResult {
                        path,
                        written: false,
                        error: Some(e),
                    });
                    continue;
                }
            };
        match write_tags(&p, &values) {
            Ok(()) => out.push(WriteTagResult {
                path,
                written: true,
                error: None,
            }),
            Err(e) => out.push(WriteTagResult {
                path,
                written: false,
                error: Some(e.to_string()),
            }),
        }
    }
    Ok(out)
}

/// `true` when `path` is inside the read-only corpus (case-insensitive,
/// separator-normalized, `..` collapsed, and verbatim `\\?\` prefix stripped).
fn is_under_readonly_corpus(path: &Path) -> bool {
    fn norm_segs(s: &str) -> Vec<String> {
        let stripped = s.replace('/', "\\");
        let stripped = stripped.strip_prefix(r"\\?\").unwrap_or(&stripped);
        let mut out: Vec<String> = Vec::new();
        for seg in stripped.split('\\') {
            match seg {
                "" | "." => {}
                ".." => {
                    if out.len() > 1 {
                        out.pop();
                    }
                }
                other => out.push(other.to_ascii_lowercase()),
            }
        }
        out
    }
    let p = norm_segs(&path.to_string_lossy());
    let corpus = norm_segs(READONLY_CORPUS);
    p.len() >= corpus.len() && p[..corpus.len()] == corpus[..]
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
        assert_eq!(
            RgSettings {
                mode: "album".into(),
                ..Default::default()
            }
            .to_core()
            .mode,
            ReplayGainMode::Album
        );
        assert_eq!(
            RgSettings {
                mode: "auto".into(),
                ..Default::default()
            }
            .to_core()
            .mode,
            ReplayGainMode::Auto
        );
        assert_eq!(
            RgSettings {
                mode: "nonsense".into(),
                ..Default::default()
            }
            .to_core()
            .mode,
            ReplayGainMode::Off
        );
    }

    #[test]
    fn readonly_corpus_is_refused() {
        assert!(is_under_readonly_corpus(Path::new(
            r"C:\SoulSeek_Music\complete\x\a.flac"
        )));
        assert!(is_under_readonly_corpus(Path::new(
            r"c:/soulseek_music/complete/x/a.flac"
        )));
        assert!(is_under_readonly_corpus(Path::new(
            r"C:\SoulSeek_Music\other\..\complete\x\a.flac"
        )));
        assert!(is_under_readonly_corpus(Path::new(
            r"\\?\C:\SoulSeek_Music\complete\x\a.flac"
        )));
        assert!(!is_under_readonly_corpus(Path::new(
            r"C:\Users\me\Music\a.flac"
        )));
    }

    #[test]
    fn rg_settings_validation_rejects_bad_mode_or_non_finite_preamp() {
        assert!(RgSettings::default().validate().is_ok());
        assert!(RgSettings {
            mode: "nonsense".into(),
            ..Default::default()
        }
        .validate()
        .is_err());
        assert!(RgSettings {
            preamp_with_rg_db: f64::NAN,
            ..Default::default()
        }
        .validate()
        .is_err());
        assert!(RgSettings {
            preamp_without_rg_db: f64::INFINITY,
            ..Default::default()
        }
        .validate()
        .is_err());
    }

    fn make_wav(frames: u32, amp: i16) -> Vec<u8> {
        let data_len = frames * 2;
        let mut b = Vec::with_capacity(44 + data_len as usize);
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + data_len).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&44_100u32.to_le_bytes());
        b.extend_from_slice(&(44_100u32 * 2).to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&data_len.to_le_bytes());
        for i in 0..frames {
            let s = (((i as f32) * 0.08).sin() * f32::from(amp)) as i16;
            b.extend_from_slice(&s.to_le_bytes());
        }
        b
    }

    #[test]
    fn scan_resolve_dto_and_write_tags_guardrails() {
        let dir = std::env::temp_dir().join(format!("lyra-tauri-rg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("replaygain.sqlite");
        let w1 = dir.join("t1.wav");
        let w2 = dir.join("t2.wav");
        std::fs::write(&w1, make_wav(22_050, 12_000)).unwrap();
        std::fs::write(&w2, make_wav(22_050, 8_000)).unwrap();

        let state = ReplayGainState::default();
        // Track scan.
        let events = Mutex::new(Vec::<RgScanProgress>::new());
        state.scanning.store(true, Ordering::SeqCst);
        run_scan_worker(
            db.clone(),
            vec![w1.clone()],
            false,
            Arc::clone(&state.cancel),
            Arc::clone(&state.scanning),
            Arc::new(AtomicU64::new(0)),
            |ev| events.lock().unwrap().push(ev),
        );
        assert!(!state.scanning.load(Ordering::SeqCst));
        assert!(events.into_inner().unwrap().last().unwrap().finished);

        // Album scan.
        let album_events = Mutex::new(Vec::<RgScanProgress>::new());
        run_scan_worker(
            db.clone(),
            vec![w1.clone(), w2.clone()],
            true,
            Arc::clone(&state.cancel),
            Arc::clone(&state.scanning),
            Arc::new(AtomicU64::new(0)),
            |ev| album_events.lock().unwrap().push(ev),
        );
        assert_eq!(album_events.into_inner().unwrap().last().unwrap().done, 2);

        // Resolve stored track in both deviceVolume and digital paths.
        let cfg = RgSettings {
            mode: "track".into(),
            ..Default::default()
        }
        .to_core();
        let (vals, res) = resolve_core_at(
            &db,
            &cfg,
            &state,
            &w1.to_string_lossy(),
            Some(false),
            Some(true),
        )
        .unwrap();
        let dto = to_dto(&vals, &res);
        assert!(dto.measured);
        assert_eq!(dto.basis, "track");
        let (_, res_dig) = resolve_core_at(
            &db,
            &cfg,
            &state,
            &w1.to_string_lossy(),
            Some(false),
            Some(false),
        )
        .unwrap();
        let dto_dig = to_dto(&vals, &res_dig);
        assert!(dto_dig.source == "digital" || dto_dig.source == "none");

        // Album + off + untagged DTO mapping.
        let cfg_album = RgSettings {
            mode: "album".into(),
            ..Default::default()
        }
        .to_core();
        let (_, res_alb) = resolve_core_at(
            &db,
            &cfg_album,
            &state,
            &w1.to_string_lossy(),
            Some(true),
            Some(true),
        )
        .unwrap();
        assert_eq!(to_dto(&vals, &res_alb).basis, "album");
        let cfg_off = RgSettings::default().to_core();
        let (_, res_off) =
            resolve_core_at(&db, &cfg_off, &state, &w1.to_string_lossy(), None, None).unwrap();
        assert_eq!(to_dto(&vals, &res_off).source, "none");

        // write_tags refuses read-only corpus, skips unscanned, and writes temp copy.
        let unscanned = dir.join("unscanned.wav");
        std::fs::write(&unscanned, make_wav(4410, 1000)).unwrap();
        let results = write_tags_at(
            &db,
            &state,
            vec![
                r"C:\SoulSeek_Music\complete\album\song.flac".into(),
                unscanned.to_string_lossy().into_owned(),
                w1.to_string_lossy().into_owned(),
            ],
        )
        .unwrap();
        assert!(!results[0].written);
        assert!(results[0].error.as_deref().unwrap().contains("read-only"));
        assert!(!results[1].written);
        assert!(results[1].error.as_deref().unwrap().contains("not scanned"));

        // Cancelled track scan + unopenable DB path.
        state.cancel.store(true, Ordering::SeqCst);
        let cev = Mutex::new(Vec::<RgScanProgress>::new());
        run_scan_worker(
            db,
            vec![w1.clone()],
            false,
            Arc::clone(&state.cancel),
            Arc::clone(&state.scanning),
            Arc::new(AtomicU64::new(0)),
            |ev| cev.lock().unwrap().push(ev),
        );
        assert!(cev.into_inner().unwrap().last().unwrap().cancelled);

        state.cancel.store(false, Ordering::SeqCst);
        let eev = Mutex::new(Vec::<RgScanProgress>::new());
        run_scan_worker(
            dir.join("missing_dir").join("rg.sqlite"),
            vec![w1],
            false,
            Arc::clone(&state.cancel),
            Arc::clone(&state.scanning),
            Arc::new(AtomicU64::new(0)),
            |ev| eev.lock().unwrap().push(ev),
        );
        assert!(eev.into_inner().unwrap().last().unwrap().finished);

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lyra-tauri-rg-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn start_scan_filters_non_local_paths_and_guards_the_scanning_flag() {
        let dir = temp("start");
        let wav = dir.join("t.wav");
        std::fs::write(&wav, make_wav(22_050, 9_000)).unwrap();
        let state = ReplayGainState::default();

        state.scanning.store(true, Ordering::SeqCst);
        let err = start_scan(
            &state,
            vec![],
            None,
            || panic!("must not resolve db"),
            |_| {},
        )
        .unwrap_err();
        assert!(err.contains("already in progress"));
        assert!(state.scanning.load(Ordering::SeqCst));
        state.scanning.store(false, Ordering::SeqCst);

        let err =
            start_scan(&state, vec![], None, || Err("no config dir".into()), |_| {}).unwrap_err();
        assert_eq!(err, "no config dir");
        assert!(
            !state.scanning.load(Ordering::SeqCst),
            "a failed start must release the flag"
        );

        let (tx, rx) = std::sync::mpsc::channel::<RgScanProgress>();
        state.cancel.store(true, Ordering::SeqCst); // a stale cancel is cleared by a new scan
        let total = start_scan(
            &state,
            vec![
                wav.to_string_lossy().into_owned(),
                r"\\example.invalid\share\remote.wav".into(),
            ],
            Some(false),
            || Ok(dir.join("replaygain.sqlite")),
            move |ev| {
                let _ = tx.send(ev);
            },
        )
        .unwrap();
        assert_eq!(total, 1, "the UNC path is filtered out");
        let mut events = Vec::new();
        while let Ok(ev) = rx.recv_timeout(std::time::Duration::from_secs(60)) {
            let fin = ev.finished;
            events.push(ev);
            if fin {
                break;
            }
        }
        let last = events.last().expect("scan must report progress");
        assert!(last.finished && !last.cancelled);
        assert_eq!(last.done, 1);
        assert!(
            events[0].track_gain_db.is_some(),
            "the local wav is measured"
        );
        // The sender drops only when the worker returns, after its store closed.
        while rx.recv_timeout(std::time::Duration::from_secs(60)).is_ok() {}
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn album_scan_cancelled_before_start_and_write_tags_refusals() {
        let dir = temp("alb");
        let wav = dir.join("t.wav");
        std::fs::write(&wav, make_wav(22_050, 9_000)).unwrap();
        let state = ReplayGainState::default();
        state.cancel.store(true, Ordering::SeqCst);
        let events = Mutex::new(Vec::<RgScanProgress>::new());
        run_scan_worker(
            dir.join("rg.sqlite"),
            vec![wav.clone()],
            true,
            Arc::clone(&state.cancel),
            Arc::clone(&state.scanning),
            Arc::new(AtomicU64::new(0)),
            |ev| events.lock().unwrap().push(ev),
        );
        let events = events.into_inner().unwrap();
        assert_eq!(
            events.len(),
            1,
            "a cancelled album scan only sends the final tick"
        );
        assert!(events[0].cancelled && events[0].finished && events[0].done == 0);

        // Non-local paths are refused; a store that cannot open is reported per file.
        let fresh = ReplayGainState::default();
        let blocker = dir.join("blocker");
        std::fs::write(&blocker, b"not a dir").unwrap();
        let res = write_tags_at(
            &blocker.join("rg.sqlite"),
            &fresh,
            vec![
                r"\\example.invalid\share\a.flac".into(),
                wav.to_string_lossy().into_owned(),
            ],
        )
        .unwrap();
        assert!(res[0].error.as_deref().unwrap().contains("local file"));
        assert!(!res[1].written);
        let e1 = res[1].error.as_deref().unwrap();
        assert!(
            !e1.contains("not scanned") && !e1.contains("refused"),
            "store-open error expected: {e1}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_validates_before_persisting_and_stores_the_choice() {
        let bad = RgSettings {
            mode: "loud".into(),
            ..Default::default()
        };
        assert!(set_with(bad, |_| panic!("an invalid choice must not be saved")).is_err());
        let album = RgSettings {
            mode: "album".into(),
            preamp_with_rg_db: 3.0,
            ..Default::default()
        };
        let mut stored = None;
        set_with(album, |edit| {
            let mut s = settings::AppSettings::default();
            edit(&mut s);
            stored = Some((s.replaygain.mode.clone(), s.replaygain.preamp_with_rg_db));
            Ok(s)
        })
        .unwrap();
        assert_eq!(stored, Some(("album".to_string(), 3.0)));
        assert_eq!(
            set_with(RgSettings::default(), |_| Err("disk full".into())).unwrap_err(),
            "disk full"
        );
    }

    #[test]
    fn unscanned_files_fall_back_to_tags_and_any_stored_value_counts_as_measured() {
        let dir = temp("tags");
        let wav = dir.join("plain.wav");
        std::fs::write(&wav, make_wav(4_410, 5_000)).unwrap();
        let state = ReplayGainState::default();
        let db = dir.join("rg.sqlite");
        let cfg = RgSettings {
            mode: "track".into(),
            ..Default::default()
        }
        .to_core();
        // Not in the store: the local file's own tags are read (it has none), so the
        // track resolves as untagged and unmeasured.
        let p = wav.to_string_lossy().into_owned();
        let (vals, r) = resolve_core_at(&db, &cfg, &state, &p, None, None).unwrap();
        let dto = to_dto(&vals, &r);
        assert!(!dto.measured);
        assert_eq!(dto.basis, "untagged");
        let only_peak = lyra_core::TrackGain {
            album_peak: Some(0.8),
            ..Default::default()
        };
        let r = resolve_replaygain(&cfg, &only_peak, false, true);
        assert!(
            to_dto(&only_peak, &r).measured,
            "an album peak alone is a measured value"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
