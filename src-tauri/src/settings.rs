//! App settings: the backend choice and native-engine output options, persisted
//! as a small typed JSON file under the Tauri app config dir.
//!
//! P4.4 builds the settings UI, P4.5 reads the backend choice to pick which
//! `PlayerBackend` the React app talks to. This module only provides the typed
//! storage and the `settings_get` / `settings_set` commands, plus the mapping
//! from stored settings to an [`EngineConfig`] the native engine opens with.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};

use lyra_core::OutputMode;
use lyra_engine::EngineConfig;
use lyra_output::DeviceId;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

/// Per-device DSD delivery preference (feat-ui-002, design-003). Remembered per
/// endpoint id. `"pcm"` (the safe default) always plays; `"dop"` is honoured only
/// once `dop_tested` is `true` (a Test DoP on this device passed), so a DoP stream
/// never reaches a DAC that was not confirmed to accept it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DsdDevicePref {
    /// `"pcm"` (default) or `"dop"`.
    pub delivery: String,
    /// `true` once a Test DoP passed on this device; DoP is ignored until then.
    pub dop_tested: bool,
    /// Device signature at the last successful test (name + max rate). A changed
    /// signature (new DAC/driver) prompts a re-test and clears `dop_tested`.
    pub signature: String,
}

impl Default for DsdDevicePref {
    fn default() -> Self {
        Self {
            delivery: "pcm".into(),
            dop_tested: false,
            signature: String::new(),
        }
    }
}

/// Persisted app settings. Kept small and flat so the JSON file is easy to read
/// and forward-compatible (`#[serde(default)]` fills in any field a future
/// version adds).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    /// Which player drives the UI: `"native"` (the lyra-engine path, the default
    /// since P8.4's cutover) or `"foobar"` (the legacy Beefweb path, kept as a
    /// hidden advanced setting). A fresh install comes up on `"native"`.
    pub backend: String,
    /// Selected render endpoint id (the `IMMDevice::GetId` string from
    /// [`crate::engine::devices`]). Empty string means the system default.
    pub device_id: String,
    /// Friendly name of the selected device at the time it was chosen, used only
    /// to name it in the "… isn't connected — playing on <default>" message when
    /// the saved endpoint is missing. Never shown as an id. Empty = unknown.
    pub device_name: String,
    /// WASAPI output mode: `"exclusive"` (default) or `"shared"`.
    pub mode: String,
    /// DSD handling: `"auto"` (default), `"dop"`, `"native"` (ASIO native DSD) or
    /// `"pcm"` (convert to PCM). Only `"native"` currently affects the engine
    /// config (sets `OutputMode::Asio { native_dsd: true }`); the rest are routing
    /// hints the engine resolves against device caps (ADR-009).
    pub dsd_mode: String,
    /// One-time guard for the foobar2000 → native playlist migration (P8.4). Set
    /// to `true` once the migration has run (or was attempted against an existing
    /// foobar2000 v2 profile) so it never re-runs and never clobbers playlists the
    /// user has since edited. Stays `false` when no foobar2000 profile was present,
    /// so a later foobar2000 install can still be imported once.
    pub foobar_migrated: bool,
    /// Equalizer configuration (ADR-018). Defaults to disabled/flat, so an existing
    /// settings file without this block loads as bit-perfect (no EQ).
    pub eq: crate::eq::EqSettings,
    /// Per-device DSD delivery (feat-ui-002, design-003), keyed by endpoint id. A
    /// missing entry means the safe default (Convert to PCM).
    pub dsd_devices: BTreeMap<String, DsdDevicePref>,
    /// Whether the stereo VU meters show in the deck column (feat-ui-002). Default
    /// on; metering only reads samples, so the bit-perfect path is untouched.
    pub vu_meters: bool,
    /// Left-column player skin (ui-007 / design-006): `"turntable"` (default) or
    /// `"cassette"`. A cosmetic choice — the decode→output path is untouched.
    pub player_style: String,
    /// Cassette colourway when `player_style == "cassette"`: `"orange"` (default, a
    /// flat orange band) or `"black"` (black band + red lettering).
    pub cassette_colour: String,
    /// Turntable finish when `player_style == "turntable"`: `"walnut"` (default,
    /// dark walnut plinth + brass rim) or `"obsidian"` (graphite plinth + silver platter).
    pub turntable_colour: String,
    /// Deck meter style: `"vu"` (needle VU, default) or `"led"` (segmented LED bars).
    /// Driven by the same level data as the VU; read-only, so still bit-perfect.
    pub meter_style: String,
    /// ReplayGain configuration (ADR-021). Defaults to Off (bit-perfect). The gain
    /// is applied per track by the webview (device volume or a digital `SetGain`),
    /// so this block only stores the mode + preamps.
    pub replaygain: crate::replaygain::RgSettings,
    /// Per-output crossfeed configuration (ADR-020), keyed by endpoint id. A missing
    /// entry means off (Natural pre-selected). Shares the per-device store idea with
    /// `dsd_devices`.
    pub crossfeed_devices: BTreeMap<String, crate::crossfeed::CrossfeedSettings>,
    /// Whether the user has explicitly put content into the Default Playlist (added
    /// files by hand) and wants it kept across restarts. The Default Playlist is a
    /// scratch list that startup clears UNLESS this is set. Persisted HERE (next to
    /// `playlists.sqlite`, both in the config dir) instead of the webview's
    /// localStorage, so the "keep my playlist" intent can never desync from the
    /// playlist data — clearing the webview cache no longer wipes a real playlist
    /// (fix-ux-002 R5 data-loss fix).
    pub default_touched: bool,
    /// Whether the Soulseek plugin was left ON by the user (slsk-ui / fix-slsk R61).
    /// Persisted so a quit/relaunch restores the user's choice: when `true` and
    /// credentials are stored, the app starts the slskd sidecar in the background at
    /// launch instead of dropping the user back into first-run setup. Off by default.
    pub soulseek_enabled: bool,
    /// Folders the user has pointed Lyra's Library (quality) scan at, de-duplicated,
    /// most-recent last (slsk-polish task 1). Recorded so the Soulseek share picker
    /// can offer them as read-only share candidates without re-walking the disk.
    /// Never auto-shared — the picker shows them unchecked. Empty until the first scan.
    pub library_roots: Vec<String>,
    /// The Soulseek completed-downloads folder the user last ran with (slsk-polish
    /// task 3). Persisted so the choice survives a quit/relaunch (autostart used to
    /// reset it to the AppData default every launch). `None` until the plugin is first
    /// enabled, at which point it resolves to `<Music>\Lyra Soulseek` (or a pre-existing
    /// AppData default that already holds files). Never points at the real Music folder
    /// in tests (they override the base dir).
    pub soulseek_downloads_dir: Option<String>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            backend: "native".into(),
            device_id: String::new(),
            device_name: String::new(),
            mode: "exclusive".into(),
            dsd_mode: "auto".into(),
            foobar_migrated: false,
            eq: crate::eq::EqSettings::default(),
            dsd_devices: BTreeMap::new(),
            vu_meters: true,
            player_style: "turntable".into(),
            cassette_colour: "orange".into(),
            turntable_colour: "walnut".into(),
            meter_style: "vu".into(),
            replaygain: crate::replaygain::RgSettings::default(),
            crossfeed_devices: BTreeMap::new(),
            default_touched: false,
            soulseek_enabled: false,
            library_roots: Vec::new(),
            soulseek_downloads_dir: None,
        }
    }
}

impl AppSettings {
    /// Build the [`EngineConfig`] the native engine should open with. The app
    /// never taps or runs offline, so those fields stay `None`.
    #[must_use]
    pub fn to_engine_config(&self) -> EngineConfig {
        let (force_dop, force_pcm) = self.dsd_flags();
        EngineConfig {
            eq: self.eq.to_core(),
            crossfeed: self.active_crossfeed().to_core(),
            // ReplayGain gain is applied per track by the webview (device volume or a
            // live SetGain), so the engine starts at unity.
            gain_db: 0.0,
            force_dop,
            force_pcm,
            device: if self.device_id.is_empty() {
                DeviceId::Default
            } else {
                DeviceId::Endpoint(self.device_id.clone())
            },
            mode: if self.mode == "shared" {
                OutputMode::WasapiShared
            } else {
                OutputMode::WasapiExclusive
            },
            ..EngineConfig::default()
        }
    }

    /// The crossfeed settings for the active output (empty / missing = off).
    #[must_use]
    pub fn active_crossfeed(&self) -> crate::crossfeed::CrossfeedSettings {
        self.crossfeed_devices
            .get(&self.device_id)
            .cloned()
            .unwrap_or_default()
    }

    /// Resolve `(force_dop, force_pcm)` for the selected device from its per-device
    /// DSD preference (feat-ui-002). Only an explicit exclusive endpoint can use DoP.
    /// Everything else defaults to Convert-to-PCM (the safe path), and only switches
    /// to DoP for a device whose DoP test has passed.
    #[must_use]
    pub fn dsd_flags(&self) -> (bool, bool) {
        if self.mode != "exclusive" || self.device_id.is_empty() {
            return (false, true);
        }
        match self.dsd_devices.get(&self.device_id) {
            Some(p) if p.delivery == "dop" && p.dop_tested => (true, false),
            _ => (false, true),
        }
    }
}

/// Path to the settings file, creating the config dir if needed.
fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::paths::config_dir(app)?.join("settings.json"))
}

fn read_settings(path: &Path) -> Result<Option<AppSettings>, String> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let mut settings: AppSettings =
                serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            if settings.mode == "asio" {
                settings.mode = "exclusive".into();
                settings.dsd_mode = "auto".into();
            }
            Ok(Some(settings))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Start with defaults on failure, but never treat unreadable settings as permission to clear.
#[must_use]
pub fn load(app: &AppHandle) -> AppSettings {
    load_from(settings_path(app))
}

/// Body of [`load`] for an already-resolved settings path.
fn load_from(path: Result<PathBuf, String>) -> AppSettings {
    path.and_then(|path| read_settings(&path))
        .unwrap_or_else(|_| {
            Some(AppSettings {
                default_touched: true,
                ..Default::default()
            })
        })
        .unwrap_or_default()
}

/// Read the current app settings.
#[tauri::command]
pub fn settings_get(app: AppHandle) -> AppSettings {
    load(&app)
}

/// Serialize writers in this single-instance app. Rename only after flushing the
/// complete file in the same directory, so an interrupted write leaves the old JSON.
pub(crate) fn write_atomic(path: &Path, json: &str) -> Result<(), String> {
    static WRITER: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = WRITER.lock().map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let result = (|| -> std::io::Result<()> {
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(json.as_bytes())?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result.map_err(|e| e.to_string())
}

/// Serialize settings read-modify-write across commands.
pub(crate) fn update(
    app: &AppHandle,
    edit: impl FnOnce(&mut AppSettings),
) -> Result<AppSettings, String> {
    update_file(&settings_path(app)?, edit)
}

fn update_file(path: &Path, edit: impl FnOnce(&mut AppSettings)) -> Result<AppSettings, String> {
    static SETTINGS: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = SETTINGS.lock().map_err(|e| e.to_string())?;
    let mut current = read_settings(path)?.unwrap_or_default();
    edit(&mut current);
    let json = serde_json::to_string_pretty(&current).map_err(|e| e.to_string())?;
    write_atomic(path, &json)?;
    Ok(current)
}

/// Settings UI fields. Omitted values keep the latest persisted settings.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    backend: Option<String>,
    device_id: Option<String>,
    device_name: Option<String>,
    mode: Option<String>,
    dsd_mode: Option<String>,
    dsd_devices: Option<BTreeMap<String, DsdDevicePref>>,
    vu_meters: Option<bool>,
    player_style: Option<String>,
    cassette_colour: Option<String>,
    turntable_colour: Option<String>,
    meter_style: Option<String>,
}

impl SettingsPatch {
    fn validate(&self) -> Result<(), String> {
        fn check_opt(field: &str, value: Option<&str>, allowed: &[&str]) -> Result<(), String> {
            if let Some(v) = value {
                if !allowed.contains(&v) {
                    return Err(format!("invalid {field}: {v}"));
                }
            }
            Ok(())
        }
        check_opt("backend", self.backend.as_deref(), &["native", "foobar"])?;
        check_opt("mode", self.mode.as_deref(), &["exclusive", "shared"])?;
        check_opt(
            "dsdMode",
            self.dsd_mode.as_deref(),
            &["auto", "dop", "native", "pcm"],
        )?;
        check_opt(
            "playerStyle",
            self.player_style.as_deref(),
            &["turntable", "cassette"],
        )?;
        check_opt(
            "cassetteColour",
            self.cassette_colour.as_deref(),
            &["orange", "black"],
        )?;
        check_opt(
            "turntableColour",
            self.turntable_colour.as_deref(),
            &["walnut", "obsidian"],
        )?;
        check_opt("meterStyle", self.meter_style.as_deref(), &["vu", "led"])?;
        if let Some(devs) = &self.dsd_devices {
            for pref in devs.values() {
                if !matches!(pref.delivery.as_str(), "pcm" | "dop") {
                    return Err(format!("invalid dsd delivery: {}", pref.delivery));
                }
            }
        }
        Ok(())
    }

    fn apply(self, current: &mut AppSettings) {
        if let Some(value) = self.backend {
            current.backend = value;
        }
        if let Some(value) = self.device_id {
            current.device_id = value;
        }
        if let Some(value) = self.device_name {
            current.device_name = value;
        }
        if let Some(value) = self.mode {
            current.mode = value;
        }
        if let Some(value) = self.dsd_mode {
            current.dsd_mode = value;
        }
        if let Some(value) = self.dsd_devices {
            current.dsd_devices.extend(value);
        }
        if let Some(value) = self.vu_meters {
            current.vu_meters = value;
        }
        if let Some(value) = self.player_style {
            current.player_style = value;
        }
        if let Some(value) = self.cassette_colour {
            current.cassette_colour = value;
        }
        if let Some(value) = self.turntable_colour {
            current.turntable_colour = value;
        }
        if let Some(value) = self.meter_style {
            current.meter_style = value;
        }
    }
}

#[tauri::command]
pub fn settings_set(app: AppHandle, settings: SettingsPatch) -> Result<AppSettings, String> {
    set_patch(settings, || settings_path(&app))
}

/// Body of [`settings_set`]; `path` resolves the settings file after validation.
fn set_patch(
    settings: SettingsPatch,
    path: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<AppSettings, String> {
    settings.validate()?;
    path()
        .and_then(|path| update_file(&path, |current| settings.apply(current)))
        .inspect(|s| {
            applog::applog!(
                info,
                APP_CFG,
                1,
                "settings saved",
                P2("backend", &s.backend),
                P2("device_id", &s.device_id),
                P2("mode", &s.mode),
                P2("dsd_mode", &s.dsd_mode)
            );
        })
        .inspect_err(|e| {
            applog::applog!(error, APP_CFG, 2, "settings save failed", P2("error", e));
        })
}

/// Whether the Default Playlist has user-kept content (fix-ux-002 R5). Read on startup
/// to decide if the scratch Default should be cleared. Lives in settings.json next to
/// the playlist DB, so it never desyncs from the data.
#[tauri::command]
pub fn default_touched_get(app: AppHandle) -> Result<Option<bool>, String> {
    Ok(read_settings(&settings_path(&app)?)?.map(|s| s.default_touched))
}

/// Record whether the Default Playlist should be kept across restarts. Loads, updates
/// only this field, and re-persists (never clobbers other settings).
#[tauri::command]
pub fn default_touched_set(app: AppHandle, touched: bool) -> Result<(), String> {
    update(&app, |s| s.default_touched = touched).map(|_| ())
}

/// Record whether the Soulseek plugin is ON (slsk-ui / fix-slsk R61). Loads, updates
/// only this field, and re-persists (never clobbers other settings). Called by the
/// Soulseek enable/disable commands so the choice survives a quit/relaunch.
#[cfg_attr(not(feature = "soulseek"), allow(dead_code))]
pub fn set_soulseek_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
    update(app, |s| s.soulseek_enabled = enabled).map(|_| ())
}

/// Merge directory `roots` into the persisted library-roots list, de-duplicated
/// (case-insensitively, since Windows paths are case-insensitive), preserving the
/// existing order and appending any new ones at the end (slsk-polish task 1). Only
/// directories are recorded. Best-effort: a persist failure is swallowed so a scan
/// is never blocked by a settings write.
pub fn add_library_roots(app: &AppHandle, roots: &[String]) {
    if let Ok(path) = settings_path(app) {
        add_library_roots_to(&path, roots);
    }
}

fn add_library_roots_to(path: &Path, roots: &[String]) {
    let directories: Vec<_> = roots
        .iter()
        .map(|r| r.trim())
        .filter(|r| Path::new(r).is_dir())
        .collect();
    if !directories.is_empty() {
        let _ = update_file(path, |s| {
            for r in directories {
                if !s.library_roots.iter().any(|x| x.eq_ignore_ascii_case(r)) {
                    s.library_roots.push(r.to_string());
                }
            }
        });
    }
}

/// Record the resolved Soulseek downloads folder (slsk-polish task 3), updating only
/// this field. Best-effort; a persist failure never blocks enabling the plugin.
#[cfg_attr(not(feature = "soulseek"), allow(dead_code))]
pub fn set_soulseek_downloads_dir(app: &AppHandle, dir: &str) {
    let _ = update(app, |s| s.soulseek_downloads_dir = Some(dir.to_string()));
}

#[cfg(test)]
mod tests {
    #[test]
    fn load_from_falls_back_safely_and_set_patch_validates_before_writing() {
        use super::{load_from, set_patch, SettingsPatch};
        let dir = std::env::temp_dir().join(format!("lyra-settings-seam-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");

        // No config dir or unreadable JSON: defaults, but never "safe to clear".
        assert!(load_from(Err("no config dir".into())).default_touched);
        std::fs::write(&path, b"{ not json").unwrap();
        assert!(load_from(Ok(path.clone())).default_touched);
        std::fs::remove_file(&path).unwrap();
        // A missing file is a clean first run.
        assert!(!load_from(Ok(path.clone())).default_touched);

        let bad: SettingsPatch = serde_json::from_str(r#"{"mode":"asio"}"#).unwrap();
        assert!(set_patch(bad, || panic!("an invalid patch must not resolve the path")).is_err());
        assert!(!path.exists(), "nothing written for an invalid patch");
        let none: SettingsPatch = serde_json::from_str(r#"{"mode":"shared"}"#).unwrap();
        assert_eq!(
            set_patch(none, || Err("no config dir".into())).unwrap_err(),
            "no config dir"
        );

        let good: SettingsPatch =
            serde_json::from_str(r#"{"mode":"shared","deviceName":"DAC"}"#).unwrap();
        let saved = set_patch(good, || Ok(path.clone())).unwrap();
        assert_eq!(
            (saved.mode.as_str(), saved.device_name.as_str()),
            ("shared", "DAC")
        );
        let reread = load_from(Ok(path.clone()));
        assert_eq!(
            (reread.mode.as_str(), reread.device_name.as_str()),
            ("shared", "DAC")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_patch_rejects_unknown_enum_values() {
        let valid: SettingsPatch = serde_json::from_str(
            r#"{"backend":"native","mode":"exclusive","dsdMode":"dop","playerStyle":"turntable","cassetteColour":"orange","turntableColour":"walnut","meterStyle":"vu","dsdDevices":{"ep1":{"delivery":"dop"}}}"#,
        ).unwrap();
        assert!(valid.validate().is_ok());

        for bad_json in [
            r#"{"backend":"other"}"#,
            r#"{"mode":"asio"}"#,
            r#"{"dsdMode":"magic"}"#,
            r#"{"playerStyle":"reel"}"#,
            r#"{"cassetteColour":"pink"}"#,
            r#"{"turntableColour":"gold"}"#,
            r#"{"meterStyle":"analog"}"#,
            r#"{"dsdDevices":{"ep1":{"delivery":"raw"}}}"#,
        ] {
            let patch: SettingsPatch = serde_json::from_str(bad_json).unwrap();
            assert!(
                patch.validate().is_err(),
                "expected validation failure for {bad_json}"
            );
        }
    }

    #[test]
    fn concurrent_soulseek_and_output_updates_keep_both_changes() {
        let path =
            std::env::temp_dir().join(format!("lyra-settings-overlap-{}.json", std::process::id()));
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                start.wait();
                update_file(&path, |s| s.soulseek_downloads_dir = Some("music".into())).unwrap();
            });
            start.wait();
            update_file(&path, |s| s.mode = "shared".into()).unwrap();
        });
        let saved = read_settings(&path).unwrap().unwrap();
        assert_eq!(saved.soulseek_downloads_dir.as_deref(), Some("music"));
        assert_eq!(saved.mode, "shared");
    }

    #[test]
    fn settings_patch_keeps_other_writers_changes() {
        let mut current = AppSettings {
            default_touched: true,
            ..AppSettings::default()
        };
        current.eq.enabled = true;
        current
            .dsd_devices
            .insert("saved-device".into(), DsdDevicePref::default());
        let patch: SettingsPatch = serde_json::from_str(
            r#"{"mode":"shared","dsdDevices":{"new-device":{"delivery":"pcm"}}}"#,
        )
        .unwrap();
        patch.apply(&mut current);
        assert_eq!(current.mode, "shared");
        assert!(current.eq.enabled && current.default_touched);
        assert!(current.dsd_devices.contains_key("saved-device"));
        assert!(current.dsd_devices.contains_key("new-device"));
    }

    use super::*;

    #[test]
    fn startup_distinguishes_missing_corrupt_and_explicit_scratch_settings() {
        let dir = std::env::temp_dir().join(format!("lyra-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        assert!(read_settings(&path).unwrap().is_none());
        write_atomic(&path, "{").unwrap();
        assert!(read_settings(&path).is_err());
        write_atomic(&path, r#"{"defaultTouched":false}"#).unwrap();
        assert!(!read_settings(&path).unwrap().unwrap().default_touched);
        let tmp = path.with_extension("json.tmp");
        std::fs::create_dir(&tmp).unwrap();
        assert!(write_atomic(&path, "{}").is_err());
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            r#"{"defaultTouched":false}"#
        );
        std::fs::remove_dir(tmp).unwrap();
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn default_backend_is_native() {
        // P8.4 cutover: a fresh install / unset settings must come up on native.
        let s = AppSettings::default();
        assert_eq!(s.backend, "native");
        assert!(!s.foobar_migrated, "migration guard starts un-run");
    }

    #[test]
    fn missing_fields_fill_from_default() {
        // A settings.json written before the `foobarMigrated` field existed must
        // still load (serde(default)) and resolve to the native default.
        let old = r#"{"backend":"native","deviceId":"","mode":"exclusive","dsdMode":"auto"}"#;
        let s: AppSettings = serde_json::from_str(old).unwrap();
        assert_eq!(s.backend, "native");
        assert!(!s.foobar_migrated);
    }

    #[test]
    fn default_touched_defaults_false_and_round_trips() {
        // The Default-Playlist keep flag (R5 data-loss fix) starts false and survives a
        // JSON round trip, and an older settings.json without it loads as false.
        assert!(!AppSettings::default().default_touched);
        let s = AppSettings {
            default_touched: true,
            ..AppSettings::default()
        };
        let json = serde_json::to_string(&s).unwrap();
        assert!(
            json.contains("\"defaultTouched\":true"),
            "serialised as camelCase: {json}"
        );
        let back: AppSettings = serde_json::from_str(&json).unwrap();
        assert!(back.default_touched);
        let old = r#"{"backend":"native"}"#; // pre-R5 file
        assert!(
            !serde_json::from_str::<AppSettings>(old)
                .unwrap()
                .default_touched
        );
    }

    #[test]
    fn soulseek_enabled_defaults_false_and_round_trips() {
        // fix-slsk R61: the plugin's ON/OFF choice is persisted. It starts OFF, survives
        // a JSON round trip as camelCase, and an older settings.json without it loads OFF
        // (so a user who never touched Soulseek never auto-starts slskd).
        assert!(!AppSettings::default().soulseek_enabled);
        let s = AppSettings {
            soulseek_enabled: true,
            ..AppSettings::default()
        };
        let json = serde_json::to_string(&s).unwrap();
        assert!(
            json.contains("\"soulseekEnabled\":true"),
            "serialised as camelCase: {json}"
        );
        let back: AppSettings = serde_json::from_str(&json).unwrap();
        assert!(back.soulseek_enabled);
        let old = r#"{"backend":"native"}"#; // pre-fix file
        assert!(
            !serde_json::from_str::<AppSettings>(old)
                .unwrap()
                .soulseek_enabled
        );
    }

    #[test]
    fn dsd_flags_default_to_convert_to_pcm() {
        // A device with no per-device DSD preference converts DSD to PCM (the safe
        // default): force_pcm set, force_dop clear.
        let s = AppSettings {
            device_id: "dev-1".into(),
            ..AppSettings::default()
        };
        assert_eq!(s.dsd_flags(), (false, true));
    }

    #[test]
    fn dsd_flags_dop_only_after_tested() {
        let mut s = AppSettings {
            device_id: "dev-1".into(),
            ..AppSettings::default()
        };
        // DoP picked but not yet tested → still PCM (safe).
        s.dsd_devices.insert(
            "dev-1".into(),
            DsdDevicePref {
                delivery: "dop".into(),
                dop_tested: false,
                signature: "x".into(),
            },
        );
        assert_eq!(s.dsd_flags(), (false, true));
        // DoP picked AND tested → force_dop.
        s.dsd_devices.get_mut("dev-1").unwrap().dop_tested = true;
        assert_eq!(s.dsd_flags(), (true, false));
    }

    #[test]
    fn dsd_flags_per_device() {
        // The preference is keyed by device id: a passing test on one device does
        // not enable DoP on another.
        let mut s = AppSettings {
            device_id: "dev-2".into(),
            ..AppSettings::default()
        };
        s.dsd_devices.insert(
            "dev-1".into(),
            DsdDevicePref {
                delivery: "dop".into(),
                dop_tested: true,
                signature: "x".into(),
            },
        );
        assert_eq!(s.dsd_flags(), (false, true), "dev-2 has no pref → PCM");
    }

    #[test]
    fn legacy_asio_settings_open_with_wasapi() {
        let path = std::env::temp_dir().join(format!("lyra-asio-{}.json", std::process::id()));
        write_atomic(
            &path,
            r#"{"mode":"asio","dsdMode":"native","deviceId":"dac"}"#,
        )
        .unwrap();
        let settings = read_settings(&path).unwrap().unwrap();
        std::fs::remove_file(path).unwrap();
        assert_eq!(settings.mode, "exclusive");
        assert_eq!(settings.dsd_mode, "auto");
        let config = settings.to_engine_config();
        assert_eq!(config.mode, OutputMode::WasapiExclusive);
        assert!(config.force_pcm);
    }

    #[test]
    fn vu_meters_defaults_on_and_round_trips() {
        assert!(AppSettings::default().vu_meters);
        let s = AppSettings {
            vu_meters: false,
            ..AppSettings::default()
        };
        let json = serde_json::to_string(&s).unwrap();
        let back: AppSettings = serde_json::from_str(&json).unwrap();
        assert!(!back.vu_meters);
        // An old settings file without the field loads as VU on.
        let old = r#"{"backend":"native","deviceId":"","mode":"exclusive","dsdMode":"auto"}"#;
        let s: AppSettings = serde_json::from_str(old).unwrap();
        assert!(s.vu_meters);
        assert!(s.dsd_devices.is_empty());
    }

    #[test]
    fn player_style_defaults_and_round_trips() {
        // ui-007: a fresh install is the turntable + needle VU + cream colourway.
        let d = AppSettings::default();
        assert_eq!(d.player_style, "turntable");
        assert_eq!(d.cassette_colour, "orange");
        assert_eq!(d.turntable_colour, "walnut");
        assert_eq!(d.meter_style, "vu");
        // A cassette + black + LED choice survives a JSON round trip (camelCase).
        let s = AppSettings {
            player_style: "cassette".into(),
            cassette_colour: "black".into(),
            turntable_colour: "obsidian".into(),
            meter_style: "led".into(),
            ..AppSettings::default()
        };
        let json = serde_json::to_string(&s).unwrap();
        assert!(
            json.contains("\"playerStyle\":\"cassette\""),
            "camelCase: {json}"
        );
        assert!(json.contains("\"cassetteColour\":\"black\""));
        assert!(json.contains("\"turntableColour\":\"obsidian\""));
        assert!(json.contains("\"meterStyle\":\"led\""));
        let back: AppSettings = serde_json::from_str(&json).unwrap();
        assert_eq!(back.player_style, "cassette");
        assert_eq!(back.cassette_colour, "black");
        assert_eq!(back.turntable_colour, "obsidian");
        assert_eq!(back.meter_style, "led");
        // An older settings file without these fields loads as the turntable default.
        let old = r#"{"backend":"native","deviceId":"","mode":"exclusive","dsdMode":"auto"}"#;
        let o: AppSettings = serde_json::from_str(old).unwrap();
        assert_eq!(o.player_style, "turntable");
        assert_eq!(o.turntable_colour, "walnut");
        assert_eq!(o.meter_style, "vu");
    }

    #[test]
    fn migrated_flag_round_trips() {
        let s = AppSettings {
            foobar_migrated: true,
            ..AppSettings::default()
        };
        let json = serde_json::to_string(&s).unwrap();
        assert!(json.contains("\"foobarMigrated\":true"));
        let back: AppSettings = serde_json::from_str(&json).unwrap();
        assert!(back.foobar_migrated);
    }

    #[test]
    fn settings_patch_applies_every_field_and_roots_dedup() {
        let mut s = AppSettings::default();
        let patch: SettingsPatch = serde_json::from_str(
            r#"{
                "backend":"foobar",
                "deviceId":"ep-1",
                "deviceName":"My DAC",
                "mode":"shared",
                "dsdMode":"dop",
                "dsdDevices":{"ep-1":{"delivery":"dop","dopTested":true,"signature":"sig"}},
                "vuMeters":false,
                "playerStyle":"cassette",
                "cassetteColour":"black",
                "turntableColour":"obsidian",
                "meterStyle":"led"
            }"#,
        )
        .unwrap();
        patch.apply(&mut s);
        assert_eq!(s.backend, "foobar");
        assert_eq!(s.device_id, "ep-1");
        assert_eq!(s.device_name, "My DAC");
        assert_eq!(s.mode, "shared");
        assert_eq!(s.dsd_mode, "dop");
        assert!(!s.vu_meters);
        assert_eq!(s.player_style, "cassette");
        assert_eq!(s.cassette_colour, "black");
        assert_eq!(s.turntable_colour, "obsidian");
        assert_eq!(s.meter_style, "led");
        assert_eq!(s.to_engine_config().mode, OutputMode::WasapiShared);

        let dir = std::env::temp_dir().join(format!("lyra-settings-roots-{}", std::process::id()));
        let music = dir.join("Music");
        std::fs::create_dir_all(&music).unwrap();
        let path = dir.join("settings.json");
        let ms = music.to_string_lossy().into_owned();
        add_library_roots_to(
            &path,
            &[
                ms.clone(),
                ms.to_uppercase(),
                dir.join("missing").to_string_lossy().into_owned(),
            ],
        );
        let saved = read_settings(&path).unwrap().unwrap();
        assert_eq!(saved.library_roots.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
