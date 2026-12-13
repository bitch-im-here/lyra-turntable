//! The signal-path read model for the webview (ADR-022).
//!
//! The engine does not emit a signal path itself (it stays a pure byte-mover); this
//! module builds one in the app layer from the pieces the engine already reports —
//! the source/device formats of the last `Format` event, the container codec, and
//! the live DSP state (EQ / crossfeed / ReplayGain) — and the app's output mode and
//! device name. It is emitted on the `signal_path` channel on every change and
//! cached so [`signal_path_get`] can return the current one.
//!
//! One colour story (design-004): green = samples untouched to the DAC; amber =
//! processed in 32-bit float; grey = a stage that exists but is off.

use serde::Serialize;
use tauri::State;

use crate::engine::EngineState;

/// The event channel the webview listens on for signal-path updates.
pub const EVENT_CHANNEL: &str = "signal_path";

/// One step of the signal path, serialized for the webview.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalStageDto {
    /// Step name (`"Source"`, `"Decoder"`, `"ReplayGain"`, `"EQ"`, `"Crossfeed"`,
    /// `"Output"`, `"Device"`).
    pub name: String,
    /// The format at this step, if meaningful.
    pub format: Option<String>,
    /// A short extra line.
    pub detail: Option<String>,
    /// Quality dot: `"bitPerfect" | "processed" | "off"`.
    pub quality: &'static str,
}

/// The full live chain, source→device.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SignalPathDto {
    /// The stages, source-first.
    pub stages: Vec<SignalStageDto>,
    /// `true` when the whole path is bit-perfect (the engine's own flag).
    pub bit_perfect: bool,
}

/// The inputs needed to build a signal path, gathered by the engine event thread.
pub struct BuildCtx<'a> {
    /// Short source format, e.g. `"24/96"` or `"DSD64"`.
    pub source_desc: &'a str,
    /// Short device format, e.g. `"24/96"`.
    pub device_desc: &'a str,
    /// Upper-cased container extension (`"FLAC"`), if known.
    pub codec_ext: Option<&'a str>,
    /// `true` when the source is DSD.
    pub source_is_dsd: bool,
    /// EQ stage active.
    pub eq_enabled: bool,
    /// Crossfeed preset label when on (`"Natural"`), or `None` when off.
    pub crossfeed_label: Option<&'a str>,
    /// ReplayGain application: `"none" | "deviceVolume" | "digital"` and its dB.
    pub rg_source: &'a str,
    /// ReplayGain gain in dB (for the detail line).
    pub rg_db: f64,
    /// Output mode label, e.g. `"WASAPI exclusive"`.
    pub output_mode_label: &'a str,
    /// Device name.
    pub device_name: &'a str,
    /// The engine's authoritative bit-perfect flag for the whole path.
    pub bit_perfect: bool,
}

const BITPERFECT: &str = "bitPerfect";
const PROCESSED: &str = "processed";
const OFF: &str = "off";

/// Build the signal-path DTO from the live engine state.
#[must_use]
pub fn build(ctx: &BuildCtx<'_>) -> SignalPathDto {
    let mut stages = Vec::new();

    // Source.
    let src_fmt = match ctx.codec_ext {
        Some(c) => format!("{c} {}", ctx.source_desc),
        None => ctx.source_desc.to_string(),
    };
    stages.push(SignalStageDto { name: "Source".into(), format: Some(src_fmt), detail: None, quality: BITPERFECT });

    // Decoder.
    let dec = if ctx.source_is_dsd { "DSD reader" } else { "Symphonia" };
    stages.push(SignalStageDto { name: "Decoder".into(), format: None, detail: Some(dec.into()), quality: BITPERFECT });

    // ReplayGain.
    let (rg_detail, rg_quality) = match ctx.rg_source {
        "deviceVolume" => (Some(format!("via device volume {:+.1} dB", ctx.rg_db)), BITPERFECT),
        "digital" => (Some(format!("digital {:+.1} dB", ctx.rg_db)), PROCESSED),
        _ => (Some("off".into()), OFF),
    };
    stages.push(SignalStageDto { name: "ReplayGain".into(), format: None, detail: rg_detail, quality: rg_quality });

    // EQ.
    let (eq_detail, eq_quality) = if ctx.eq_enabled { (Some("active".into()), PROCESSED) } else { (Some("off".into()), OFF) };
    stages.push(SignalStageDto { name: "EQ".into(), format: None, detail: eq_detail, quality: eq_quality });

    // Crossfeed.
    let (cf_detail, cf_quality) = match ctx.crossfeed_label {
        Some(label) => (Some(label.to_string()), PROCESSED),
        None => (Some("off".into()), OFF),
    };
    stages.push(SignalStageDto { name: "Crossfeed".into(), format: None, detail: cf_detail, quality: cf_quality });

    // Output. If the engine reports not bit-perfect but no DSP stage is processed,
    // the amber is a format conversion (DSD→PCM or a re-quantized output): mark it
    // here so the chain's colours stay consistent with the badge.
    let dsp_processed = ctx.eq_enabled || ctx.crossfeed_label.is_some() || ctx.rg_source == "digital";
    let output_processed = !ctx.bit_perfect && !dsp_processed;
    let out_detail = if output_processed {
        if ctx.source_is_dsd {
            Some(format!("{} · DSD→PCM", ctx.output_mode_label))
        } else {
            Some(format!("{} · re-quantized", ctx.output_mode_label))
        }
    } else {
        Some(ctx.output_mode_label.to_string())
    };
    stages.push(SignalStageDto {
        name: "Output".into(),
        format: Some(ctx.device_desc.to_string()),
        detail: out_detail,
        quality: if output_processed { PROCESSED } else { BITPERFECT },
    });

    // Device.
    stages.push(SignalStageDto {
        name: "Device".into(),
        format: None,
        detail: Some(ctx.device_name.to_string()),
        quality: if ctx.bit_perfect { BITPERFECT } else { PROCESSED },
    });

    SignalPathDto { stages, bit_perfect: ctx.bit_perfect }
}

/// Return the current (cached) signal path, or an empty one if nothing has played.
#[tauri::command]
pub fn signal_path_get(state: State<'_, EngineState>) -> SignalPathDto {
    crate::engine::current_signal_path(&state).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> BuildCtx<'static> {
        BuildCtx {
            source_desc: "24/96",
            device_desc: "24/96",
            codec_ext: Some("FLAC"),
            source_is_dsd: false,
            eq_enabled: false,
            crossfeed_label: None,
            rg_source: "none",
            rg_db: 0.0,
            output_mode_label: "WASAPI exclusive",
            device_name: "DAC",
            bit_perfect: true,
        }
    }

    #[test]
    fn all_off_is_bit_perfect() {
        let p = build(&ctx());
        assert!(p.bit_perfect);
        assert!(p.stages.iter().all(|s| s.quality != PROCESSED));
        assert_eq!(p.stages[0].format.as_deref(), Some("FLAC 24/96"));
    }

    #[test]
    fn eq_and_crossfeed_mark_processed() {
        let c = BuildCtx { eq_enabled: true, crossfeed_label: Some("Natural"), bit_perfect: false, ..ctx() };
        let p = build(&c);
        assert!(!p.bit_perfect);
        let eq = p.stages.iter().find(|s| s.name == "EQ").unwrap();
        assert_eq!(eq.quality, PROCESSED);
        let cf = p.stages.iter().find(|s| s.name == "Crossfeed").unwrap();
        assert_eq!(cf.quality, PROCESSED);
    }

    #[test]
    fn device_volume_replaygain_stays_green() {
        let c = BuildCtx { rg_source: "deviceVolume", rg_db: -6.2, ..ctx() };
        let p = build(&c);
        assert!(p.bit_perfect, "device-volume RG does not alter samples");
        let rg = p.stages.iter().find(|s| s.name == "ReplayGain").unwrap();
        assert_eq!(rg.quality, BITPERFECT);
        assert!(rg.detail.as_deref().unwrap().contains("device volume"));
    }

    #[test]
    fn dsd_to_pcm_marks_output_processed() {
        let c = BuildCtx { source_desc: "DSD64", source_is_dsd: true, bit_perfect: false, ..ctx() };
        let p = build(&c);
        let out = p.stages.iter().find(|s| s.name == "Output").unwrap();
        assert_eq!(out.quality, PROCESSED);
        assert!(out.detail.as_deref().unwrap().contains("DSD→PCM"));
    }
}
