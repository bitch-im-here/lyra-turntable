//! Equalizer settings DTO, conversion to the engine [`EqConfig`], and the
//! `eq_get` / `eq_set` Tauri commands (ADR-018).
//!
//! The webview owns the EQ UI and persists its state through these commands, exactly
//! as the output settings do. `eq_set` writes the config to the settings file **and**
//! pushes it to the running engine live ([`EngineCommand::SetEq`]), so the badge and
//! the sound update without a restart.

use std::io::Read;

use lyra_core::{EqConfig, EqFilter, EqMode, FilterType, GRAPHIC_BANDS};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::engine::EngineState;
use crate::settings;

/// One parametric filter, as the webview sends it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EqFilterDto {
    /// `"peak" | "lowShelf" | "highShelf" | "lowPass" | "highPass"`.
    pub kind: String,
    /// Centre / corner frequency in Hz.
    pub freq: f64,
    /// Gain in dB (peak/shelf only).
    pub gain_db: f64,
    /// Quality factor.
    pub q: f64,
    /// Whether the stage is active.
    pub enabled: bool,
}

impl Default for EqFilterDto {
    fn default() -> Self {
        Self {
            kind: "peak".into(),
            freq: 1000.0,
            gain_db: 0.0,
            q: 1.0,
            enabled: true,
        }
    }
}

impl EqFilterDto {
    fn to_core(&self) -> EqFilter {
        let kind = match self.kind.as_str() {
            "lowShelf" => FilterType::LowShelf,
            "highShelf" => FilterType::HighShelf,
            "lowPass" => FilterType::LowPass,
            "highPass" => FilterType::HighPass,
            _ => FilterType::Peak,
        };
        EqFilter {
            kind,
            freq: self.freq,
            gain_db: self.gain_db,
            q: self.q.max(1e-4),
            enabled: self.enabled,
        }
    }
}

/// The persisted / webview-facing EQ configuration. Mirrors [`EqConfig`] with
/// camelCase JSON and `#[serde(default)]` so older settings files load cleanly.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EqSettings {
    /// Master bypass.
    pub enabled: bool,
    /// `"graphic" | "parametric"`.
    pub mode: String,
    /// Ten graphic-band gains in dB (indexes match the ISO band frequencies).
    pub graphic_gains_db: Vec<f64>,
    /// Shared `Q` for the graphic peaking filters.
    pub graphic_q: f64,
    /// Parametric filter chain.
    pub filters: Vec<EqFilterDto>,
    /// Manual preamp in dB.
    pub preamp_db: f64,
    /// Auto-headroom (lower the preamp so a boosted curve cannot clip).
    pub auto_headroom: bool,
    /// Last chosen preset id (UI convenience; not used by the engine).
    pub preset: String,
}

impl Default for EqSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: "graphic".into(),
            graphic_gains_db: vec![0.0; GRAPHIC_BANDS],
            graphic_q: lyra_core::DEFAULT_GRAPHIC_Q,
            filters: Vec::new(),
            preamp_db: 0.0,
            auto_headroom: true,
            preset: "flat".into(),
        }
    }
}

impl EqSettings {
    fn validate(&self) -> Result<(), String> {
        if !matches!(self.mode.as_str(), "graphic" | "parametric") {
            return Err(format!("invalid EQ mode: {}", self.mode));
        }
        if !self.graphic_q.is_finite() || self.graphic_q <= 0.0 {
            return Err("EQ graphicQ must be finite and positive".into());
        }
        if !self.preamp_db.is_finite() {
            return Err("EQ preampDb must be finite".into());
        }
        if self.graphic_gains_db.iter().any(|g| !g.is_finite()) {
            return Err("EQ graphic gains must be finite".into());
        }
        for f in &self.filters {
            if !matches!(
                f.kind.as_str(),
                "peak" | "lowShelf" | "highShelf" | "lowPass" | "highPass"
            ) {
                return Err(format!("invalid EQ filter kind: {}", f.kind));
            }
            if !f.freq.is_finite()
                || f.freq <= 0.0
                || !f.gain_db.is_finite()
                || !f.q.is_finite()
                || f.q <= 0.0
            {
                return Err("EQ filter parameters must be finite with positive freq and q".into());
            }
        }
        Ok(())
    }

    /// Build the engine [`EqConfig`] from these settings (clamping the band array to
    /// exactly [`GRAPHIC_BANDS`] entries).
    #[must_use]
    pub fn to_core(&self) -> EqConfig {
        let mut gains = [0.0f64; GRAPHIC_BANDS];
        for (slot, g) in gains.iter_mut().zip(self.graphic_gains_db.iter()) {
            *slot = *g;
        }
        let mode = if self.mode == "parametric" {
            EqMode::Parametric
        } else {
            EqMode::Graphic
        };
        EqConfig {
            enabled: self.enabled,
            mode,
            graphic_gains_db: gains,
            graphic_q: if self.graphic_q > 0.0 {
                self.graphic_q
            } else {
                lyra_core::DEFAULT_GRAPHIC_Q
            },
            filters: self.filters.iter().map(EqFilterDto::to_core).collect(),
            preamp_db: self.preamp_db,
            auto_headroom: self.auto_headroom,
        }
    }
}

/// Read the persisted EQ settings.
#[tauri::command]
pub fn eq_get(app: AppHandle) -> EqSettings {
    settings::load(&app).eq
}

/// Return the chosen AutoEQ text, or None when the user cancels.
#[tauri::command]
pub async fn eq_read_text(window: tauri::Window) -> Result<Option<String>, String> {
    let Some(path) = crate::file_dialog::FileDialog::ImportAutoEq
        .select(window)
        .await?
    else {
        return Ok(None);
    };
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    read_autoeq(file).map(Some)
}

fn read_autoeq(file: impl Read) -> Result<String, String> {
    const LIMIT: usize = 64 * 1024;
    let mut text = String::new();
    file.take((LIMIT + 1) as u64)
        .read_to_string(&mut text)
        .map_err(|e| e.to_string())?;
    if text.len() > LIMIT {
        return Err("AutoEQ file exceeds 64 KiB".into());
    }
    Ok(text)
}

/// Persist the EQ settings and apply them to the running engine live. Non-blocking
/// relative to audio I/O: the engine swaps its filter bank off the render thread.
#[tauri::command]
pub fn eq_set(app: AppHandle, state: State<'_, EngineState>, eq: EqSettings) -> Result<(), String> {
    set_with(
        eq,
        |edit| settings::update(&app, edit),
        |enabled, cfg| crate::engine::apply_eq(&state, enabled, cfg),
    )
}

/// Body of [`eq_set`] with the settings update and the live apply passed in.
fn set_with(
    eq: EqSettings,
    update: impl FnOnce(&dyn Fn(&mut settings::AppSettings)) -> Result<settings::AppSettings, String>,
    apply: impl FnOnce(bool, EqConfig),
) -> Result<(), String> {
    eq.validate()?;
    // Persist first so a crash or restart keeps the choice.
    update(&|s| s.eq = eq.clone())?;

    // Push live to the engine if it is running (and update the badge flag).
    apply(eq.enabled, eq.to_core());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eq_settings_validation_rejects_bad_mode_kind_and_non_finite() {
        assert!(EqSettings::default().validate().is_ok());
        assert!(EqSettings {
            mode: "bad".into(),
            ..Default::default()
        }
        .validate()
        .is_err());
        assert!(EqSettings {
            preamp_db: f64::NAN,
            ..Default::default()
        }
        .validate()
        .is_err());
        assert!(EqSettings {
            graphic_q: 0.0,
            ..Default::default()
        }
        .validate()
        .is_err());
        assert!(EqSettings {
            graphic_gains_db: vec![f64::INFINITY],
            ..Default::default()
        }
        .validate()
        .is_err());
        let bad_filter = EqFilterDto {
            kind: "notch".into(),
            ..Default::default()
        };
        assert!(EqSettings {
            filters: vec![bad_filter],
            ..Default::default()
        }
        .validate()
        .is_err());
        let bad_freq = EqFilterDto {
            freq: -10.0,
            ..Default::default()
        };
        assert!(EqSettings {
            filters: vec![bad_freq],
            ..Default::default()
        }
        .validate()
        .is_err());
        let bad_q = EqFilterDto {
            q: f64::NAN,
            ..Default::default()
        };
        assert!(EqSettings {
            filters: vec![bad_q],
            ..Default::default()
        }
        .validate()
        .is_err());
    }

    #[test]
    fn autoeq_import_checks_text_format_and_size() {
        let preset = "a".repeat(65_536);
        assert_eq!(read_autoeq(preset.as_bytes()).unwrap(), preset);
        assert!(read_autoeq(format!("{preset}b").as_bytes()).is_err());
        assert!(read_autoeq(&[0xff][..]).is_err());
    }

    #[test]
    fn default_is_disabled_and_flat() {
        let c = EqSettings::default().to_core();
        assert!(!c.enabled);
        assert_eq!(c.graphic_gains_db, [0.0; GRAPHIC_BANDS]);
        assert_eq!(c.mode, EqMode::Graphic);
    }

    #[test]
    fn missing_eq_fills_from_default() {
        // An old settings JSON with no `eq` block parses with the flat default.
        let s: EqSettings = serde_json::from_str("{}").unwrap();
        assert!(!s.enabled);
        assert_eq!(s.graphic_gains_db.len(), GRAPHIC_BANDS);
    }

    #[test]
    fn maps_mode_and_filter_kinds() {
        let s = EqSettings {
            enabled: true,
            mode: "parametric".into(),
            filters: vec![
                EqFilterDto {
                    kind: "lowShelf".into(),
                    freq: 100.0,
                    gain_db: 3.0,
                    q: 0.7,
                    enabled: true,
                },
                EqFilterDto {
                    kind: "highPass".into(),
                    freq: 30.0,
                    gain_db: 0.0,
                    q: 0.7,
                    enabled: true,
                },
            ],
            ..Default::default()
        };
        let c = s.to_core();
        assert_eq!(c.mode, EqMode::Parametric);
        assert_eq!(c.filters[0].kind, FilterType::LowShelf);
        assert_eq!(c.filters[1].kind, FilterType::HighPass);
    }

    #[test]
    fn short_gain_array_is_padded_not_dropped() {
        let s = EqSettings {
            graphic_gains_db: vec![5.0, -3.0],
            ..Default::default()
        };
        let c = s.to_core();
        assert_eq!(c.graphic_gains_db[0], 5.0);
        assert_eq!(c.graphic_gains_db[1], -3.0);
        assert_eq!(c.graphic_gains_db[9], 0.0);
    }

    #[test]
    fn round_trips_through_json() {
        let s = EqSettings {
            enabled: true,
            preamp_db: -2.5,
            ..Default::default()
        };
        let j = serde_json::to_string(&s).unwrap();
        assert!(j.contains("\"preampDb\":-2.5"));
        assert!(j.contains("\"autoHeadroom\":true"));
        let back: EqSettings = serde_json::from_str(&j).unwrap();
        assert!(back.enabled);
        assert_eq!(back.preamp_db, -2.5);
    }

    #[test]
    fn set_persists_before_applying_and_maps_every_filter_kind() {
        let mut eq = EqSettings {
            enabled: true,
            mode: "parametric".into(),
            ..Default::default()
        };
        eq.filters = ["highShelf", "lowPass", "highPass", "lowShelf", "peak"]
            .iter()
            .map(|k| EqFilterDto {
                kind: (*k).into(),
                ..Default::default()
            })
            .collect();
        let order = std::cell::RefCell::new(Vec::new());
        set_with(
            eq.clone(),
            |edit| {
                let mut s = settings::AppSettings::default();
                edit(&mut s);
                assert!(
                    s.eq.enabled && s.eq.filters.len() == 5,
                    "the edit stores the new EQ"
                );
                order.borrow_mut().push("persist");
                Ok(s)
            },
            |enabled, cfg| {
                assert!(enabled);
                let kinds: Vec<FilterType> = cfg.filters.iter().map(|f| f.kind).collect();
                assert_eq!(
                    kinds,
                    [
                        FilterType::HighShelf,
                        FilterType::LowPass,
                        FilterType::HighPass,
                        FilterType::LowShelf,
                        FilterType::Peak
                    ]
                );
                order.borrow_mut().push("apply");
            },
        )
        .unwrap();
        assert_eq!(*order.borrow(), ["persist", "apply"]);

        // A failed save is returned and the engine is left alone; invalid input never saves.
        assert_eq!(
            set_with(
                eq,
                |_| Err("disk full".into()),
                |_, _| panic!("must not apply")
            )
            .unwrap_err(),
            "disk full"
        );
        let bad = EqSettings {
            mode: "spline".into(),
            ..Default::default()
        };
        assert!(set_with(
            bad,
            |_| panic!("must not persist"),
            |_, _| panic!("must not apply")
        )
        .is_err());
        // An unknown kind maps to Peak in the engine config.
        assert_eq!(
            EqFilterDto {
                kind: "notch".into(),
                ..Default::default()
            }
            .to_core()
            .kind,
            FilterType::Peak
        );
    }
}
