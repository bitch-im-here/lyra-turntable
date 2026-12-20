//! Crossfeed settings DTO, conversion to the engine [`CrossfeedConfig`], and the
//! `crossfeed_get` / `crossfeed_set` Tauri commands (ADR-020).
//!
//! Crossfeed is a **per-output** setting (headphones on, speakers off), so the
//! persisted value is keyed by endpoint id, sharing the per-device settings store
//! with the DSD delivery preference. `crossfeed_set` persists the per-device value
//! **and** pushes it to the running engine live ([`EngineCommand::SetCrossfeed`]),
//! so the badge and the sound update without a restart.

use lyra_core::{CrossfeedConfig, CrossfeedPreset};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::engine::EngineState;
use crate::settings;

/// The persisted / webview-facing crossfeed configuration for one output. Mirrors
/// [`CrossfeedConfig`] with camelCase JSON and `#[serde(default)]` so older settings
/// files load cleanly.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CrossfeedSettings {
    /// Master switch. Default off (bit-perfect).
    pub enabled: bool,
    /// `"natural" | "classic" | "strong" | "custom"`.
    pub preset: String,
    /// Custom cut frequency (Hz) — only read for the `custom` preset.
    pub cut_freq_hz: f64,
    /// Custom feed level (dB, ≤ 0) — only read for the `custom` preset.
    pub feed_db: f64,
}

impl Default for CrossfeedSettings {
    fn default() -> Self {
        // Default OFF with Natural pre-selected (design-004 / ROADMAP 2026-12-13).
        Self { enabled: false, preset: "natural".into(), cut_freq_hz: 700.0, feed_db: -4.0 }
    }
}

impl CrossfeedSettings {
    fn validate(&self) -> Result<(), String> {
        if !matches!(self.preset.as_str(), "natural" | "classic" | "strong" | "custom") {
            return Err(format!("invalid crossfeed preset: {}", self.preset));
        }
        if !self.cut_freq_hz.is_finite() || self.cut_freq_hz <= 0.0 || !self.feed_db.is_finite() {
            return Err("crossfeed parameters must be finite with positive cutFreqHz".into());
        }
        Ok(())
    }

    /// Build the engine [`CrossfeedConfig`] from these settings.
    #[must_use]
    pub fn to_core(&self) -> CrossfeedConfig {
        let preset = match self.preset.as_str() {
            "classic" => CrossfeedPreset::Classic,
            "strong" => CrossfeedPreset::Strong,
            "custom" => CrossfeedPreset::Custom,
            _ => CrossfeedPreset::Natural,
        };
        CrossfeedConfig { enabled: self.enabled, preset, cut_freq_hz: self.cut_freq_hz, feed_db: self.feed_db }
    }
}

/// Read the persisted crossfeed settings for a device (empty id = system default),
/// falling back to the default (off, Natural) when none is stored.
#[tauri::command]
pub fn crossfeed_get(app: AppHandle, device_id: Option<String>) -> CrossfeedSettings {
    let s = settings::load(&app);
    let key = device_id.unwrap_or_default();
    s.crossfeed_devices.get(&key).cloned().unwrap_or_default()
}

/// Persist the crossfeed settings for a device and apply them to the running engine
/// live. Non-blocking relative to audio I/O (the engine rebuilds its DSP stage off
/// the render thread).
#[tauri::command]
pub fn crossfeed_set(
    app: AppHandle,
    state: State<'_, EngineState>,
    device_id: Option<String>,
    crossfeed: CrossfeedSettings,
) -> Result<(), String> {
    crossfeed.validate()?;
    let key = device_id.unwrap_or_default();
    let s = settings::update(&app, |s| {
        s.crossfeed_devices.insert(key.clone(), crossfeed.clone());
    })?;

    // Apply live only when the edited device is the active one.
    if key == s.device_id {
        crate::engine::apply_crossfeed(&state, crossfeed.to_core());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crossfeed_validation_rejects_unknown_preset_and_non_finite() {
        assert!(CrossfeedSettings::default().validate().is_ok());
        assert!(CrossfeedSettings { preset: "other".into(), ..Default::default() }.validate().is_err());
        assert!(CrossfeedSettings { cut_freq_hz: f64::NAN, ..Default::default() }.validate().is_err());
        assert!(CrossfeedSettings { feed_db: f64::NEG_INFINITY, ..Default::default() }.validate().is_err());
    }

    #[test]
    fn default_is_off_natural() {
        let c = CrossfeedSettings::default().to_core();
        assert!(!c.enabled);
        assert_eq!(c.preset, CrossfeedPreset::Natural);
    }

    #[test]
    fn maps_presets() {
        let s = CrossfeedSettings { enabled: true, preset: "strong".into(), ..Default::default() };
        assert_eq!(s.to_core().preset, CrossfeedPreset::Strong);
        assert_eq!(s.to_core().effective_params(), (500.0, -2.0));
    }

    #[test]
    fn custom_uses_fields() {
        let s = CrossfeedSettings { enabled: true, preset: "custom".into(), cut_freq_hz: 600.0, feed_db: -5.0 };
        let c = s.to_core();
        assert_eq!(c.effective_params(), (600.0, -5.0));
    }

    #[test]
    fn maps_classic_and_unknown_to_natural() {
        let classic = CrossfeedSettings { enabled: true, preset: "classic".into(), ..Default::default() };
        assert_eq!(classic.to_core().preset, CrossfeedPreset::Classic);
        let fallback = CrossfeedSettings { enabled: true, preset: "other".into(), ..Default::default() };
        assert_eq!(fallback.to_core().preset, CrossfeedPreset::Natural);
    }
}
