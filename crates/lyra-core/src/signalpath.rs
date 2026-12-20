//! The signal-path read model (ADR-022).
//!
//! A *read model* over the engine's live pipeline: source file → decoder → each DSP
//! stage (EQ, Crossfeed, ReplayGain) → output mode → device, each with its format
//! and a quality dot. The engine builds one whenever the chain changes and emits it
//! as [`crate::EngineEvent::SignalPath`]; the UI (design-004's Roon-style vertical
//! chain) renders it without having to guess any format.
//!
//! This is **data only** — the engine fills it in; nothing here does I/O. The one
//! source of truth for "is this bit-perfect?" stays the engine's own flag, mirrored
//! into [`SignalPath::bit_perfect`] and each stage's [`StageQuality`].

use std::borrow::Cow;

/// The quality dot shown next to a stage (design-004's one colour story).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum StageQuality {
    /// Green — the samples pass this stage untouched (lossless decode, bit-exact
    /// exclusive output, ReplayGain via device volume, native DSD/DoP).
    BitPerfect,
    /// Amber — this stage processes the samples in 32-bit float (EQ, crossfeed,
    /// digital ReplayGain, DSD→PCM, a re-quantized output).
    Processed,
    /// Grey — this stage exists but is disabled, so it does nothing.
    Off,
}

impl StageQuality {
    /// Stable lower-case name for the webview (`"bitPerfect"`, `"processed"`,
    /// `"off"`).
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            StageQuality::BitPerfect => "bitPerfect",
            StageQuality::Processed => "processed",
            StageQuality::Off => "off",
        }
    }
}

/// One step of the signal path.
#[derive(Debug, Clone, PartialEq)]
pub struct SignalStage {
    /// Short step name, e.g. `"Source"`, `"Decoder"`, `"EQ"`, `"Crossfeed"`,
    /// `"ReplayGain"`, `"Output"`, `"Device"`.
    pub name: Cow<'static, str>,
    /// The format at this step if meaningful, e.g. `"FLAC 24/96"`, `"24/96"`,
    /// `"DSD64"`, or `None` when the step is not about a format change.
    pub format: Option<String>,
    /// A short extra line, e.g. `"Symphonia"`, `"via device volume −6.2 dB"`,
    /// `"off"`, `"WASAPI exclusive"`.
    pub detail: Option<String>,
    /// The quality dot for this step.
    pub quality: StageQuality,
}

impl SignalStage {
    /// Build a stage with a static name.
    #[must_use]
    pub fn new(
        name: &'static str,
        format: Option<String>,
        detail: Option<String>,
        quality: StageQuality,
    ) -> Self {
        Self {
            name: Cow::Borrowed(name),
            format,
            detail,
            quality,
        }
    }
}

/// The complete live chain, in order from source to device.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SignalPath {
    /// The stages, source-first.
    pub stages: Vec<SignalStage>,
    /// `true` when the whole path is bit-perfect (every active stage is green). This
    /// equals the engine's own `bit_perfect` flag and the deck badge.
    pub bit_perfect: bool,
}

impl SignalPath {
    /// Build a path from its stages, deriving [`Self::bit_perfect`] as "no stage is
    /// [`StageQuality::Processed`]".
    #[must_use]
    pub fn from_stages(stages: Vec<SignalStage>) -> Self {
        let bit_perfect = stages.iter().all(|s| s.quality != StageQuality::Processed);
        Self {
            stages,
            bit_perfect,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bit_perfect_when_no_processed_stage() {
        let p = SignalPath::from_stages(vec![
            SignalStage::new(
                "Source",
                Some("FLAC 24/96".into()),
                None,
                StageQuality::BitPerfect,
            ),
            SignalStage::new("EQ", None, Some("off".into()), StageQuality::Off),
            SignalStage::new(
                "Device",
                Some("24/96".into()),
                Some("WASAPI exclusive".into()),
                StageQuality::BitPerfect,
            ),
        ]);
        assert!(p.bit_perfect);
    }

    #[test]
    fn not_bit_perfect_with_a_processed_stage() {
        let p = SignalPath::from_stages(vec![
            SignalStage::new(
                "Source",
                Some("FLAC 24/96".into()),
                None,
                StageQuality::BitPerfect,
            ),
            SignalStage::new("EQ", None, Some("graphic".into()), StageQuality::Processed),
            SignalStage::new(
                "Device",
                Some("24/96".into()),
                None,
                StageQuality::BitPerfect,
            ),
        ]);
        assert!(!p.bit_perfect);
    }

    #[test]
    fn quality_names_are_stable() {
        assert_eq!(StageQuality::BitPerfect.as_str(), "bitPerfect");
        assert_eq!(StageQuality::Processed.as_str(), "processed");
        assert_eq!(StageQuality::Off.as_str(), "off");
    }
}
