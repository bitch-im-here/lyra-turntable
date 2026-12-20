//! Crossfeed configuration — the shared data contract (ADR-020).
//!
//! Like [`crate::EqConfig`], this module holds **only data**: the preset, the cut
//! frequency and the feed level. It performs no DSP. The Bauer-style crossfeed
//! maths lives in `lyra-crossfeed`, and the engine inserts that stage after the EQ
//! in the DSP pipeline (ADR-020). Keeping the config here (free of DSP) lets the
//! engine command/event vocabulary carry a [`CrossfeedConfig`] without pulling a
//! DSP crate into `lyra-core`.
//!
//! The honesty rule (ADR-004): whenever [`CrossfeedConfig::enabled`] is `true` the
//! signal is processed (a low-passed, delayed, level-reduced blend of the opposite
//! channel is mixed in), so the engine reports `bit_perfect = false`. When it is
//! `false` the engine does not call the crossfeed stage at all, so the output stays
//! byte-identical to the bit-perfect path.

/// A Bauer-style crossfeed preset. The named presets set the cut frequency and feed
/// level together; [`CrossfeedPreset::Custom`] lets the two move independently.
///
/// The named curves follow the classic `bs2b` levels (Chu Moy / Jan Meier style):
/// a gentle "Natural" default, a slightly stronger "Classic", and a pronounced
/// "Strong". See [`CrossfeedConfig::preset_params`] for the exact values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CrossfeedPreset {
    /// 700 Hz / −4 dB — closest to a speaker-in-room image; the safe default.
    Natural,
    /// 650 Hz / −3 dB — a touch stronger than Natural.
    Classic,
    /// 500 Hz / −2 dB — a pronounced, wide crossfeed.
    Strong,
    /// User-set cut frequency and feed level (dragging either fader selects this).
    Custom,
}

impl CrossfeedPreset {
    /// The `(cut_freq_hz, feed_db)` pair for a named preset, or `None` for
    /// [`CrossfeedPreset::Custom`] (whose values come from the config fields).
    #[must_use]
    pub fn params(self) -> Option<(f64, f64)> {
        match self {
            CrossfeedPreset::Natural => Some((700.0, -4.0)),
            CrossfeedPreset::Classic => Some((650.0, -3.0)),
            CrossfeedPreset::Strong => Some((500.0, -2.0)),
            CrossfeedPreset::Custom => None,
        }
    }
}

/// The lowest cut frequency the UI/engine accepts (Hz).
pub const CROSSFEED_MIN_CUT_HZ: f64 = 300.0;
/// The highest cut frequency the UI/engine accepts (Hz).
pub const CROSSFEED_MAX_CUT_HZ: f64 = 2000.0;
/// The most attenuation (dB) a feed level may have (quietest cross-feed).
pub const CROSSFEED_MIN_FEED_DB: f64 = -12.0;
/// The least attenuation (dB) a feed level may have (loudest cross-feed).
pub const CROSSFEED_MAX_FEED_DB: f64 = -1.0;

/// Full crossfeed configuration — the single source of truth passed from the UI
/// through settings into the engine's DSP stage.
///
/// Per-output: the app persists one of these per device (headphones on, speakers
/// off), sharing the per-device settings store with the DSD delivery preference.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CrossfeedConfig {
    /// Master switch. `false` (the default) = bit-perfect passthrough
    /// (byte-identical to no crossfeed).
    pub enabled: bool,
    /// The active preset. For a named preset the engine uses
    /// [`CrossfeedPreset::params`]; for [`CrossfeedPreset::Custom`] it uses
    /// [`Self::cut_freq_hz`] / [`Self::feed_db`].
    pub preset: CrossfeedPreset,
    /// Custom cut frequency (Hz) — the corner of the low-pass applied to the
    /// cross-fed (opposite-channel) signal. Only read for
    /// [`CrossfeedPreset::Custom`].
    pub cut_freq_hz: f64,
    /// Custom feed level (dB, ≤ 0) — how much of the opposite channel is mixed in.
    /// Only read for [`CrossfeedPreset::Custom`].
    pub feed_db: f64,
}

impl Default for CrossfeedConfig {
    fn default() -> Self {
        // Default OFF, with Natural pre-selected so the UI shows a sensible curve the
        // moment the user turns it on (design-004 decision, ROADMAP 2026-12-13).
        Self {
            enabled: false,
            preset: CrossfeedPreset::Natural,
            cut_freq_hz: 700.0,
            feed_db: -4.0,
        }
    }
}

impl CrossfeedConfig {
    /// Resolve the effective `(cut_freq_hz, feed_db)` the engine should apply,
    /// taking the named preset's values when one is selected, and clamping a custom
    /// pair into the accepted range.
    #[must_use]
    pub fn effective_params(&self) -> (f64, f64) {
        let (cut, feed) = self
            .preset
            .params()
            .unwrap_or((self.cut_freq_hz, self.feed_db));
        (
            cut.clamp(CROSSFEED_MIN_CUT_HZ, CROSSFEED_MAX_CUT_HZ),
            feed.clamp(CROSSFEED_MIN_FEED_DB, CROSSFEED_MAX_FEED_DB),
        )
    }

    /// The `(cut_freq_hz, feed_db)` for a named preset (convenience over
    /// [`CrossfeedPreset::params`]).
    #[must_use]
    pub fn preset_params(preset: CrossfeedPreset) -> Option<(f64, f64)> {
        preset.params()
    }

    /// `true` when the stage will actually process samples (enabled). Mirrors
    /// [`crate::EqConfig::has_effect`]; crossfeed has no "flat" state, so enabled
    /// always means processed.
    #[must_use]
    pub fn has_effect(&self) -> bool {
        self.enabled
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_is_disabled_with_natural_preselected() {
        let c = CrossfeedConfig::default();
        assert!(!c.enabled);
        assert!(!c.has_effect());
        assert_eq!(c.preset, CrossfeedPreset::Natural);
        assert_eq!(c.effective_params(), (700.0, -4.0));
    }

    #[test]
    fn named_presets_override_custom_fields() {
        let c = CrossfeedConfig {
            enabled: true,
            preset: CrossfeedPreset::Strong,
            cut_freq_hz: 1234.0, // ignored while a named preset is selected
            feed_db: -9.0,
        };
        assert_eq!(c.effective_params(), (500.0, -2.0));
    }

    #[test]
    fn custom_uses_fields_and_clamps() {
        let c = CrossfeedConfig {
            enabled: true,
            preset: CrossfeedPreset::Custom,
            cut_freq_hz: 50_000.0, // clamps to max
            feed_db: -100.0,       // clamps to min
        };
        assert_eq!(
            c.effective_params(),
            (CROSSFEED_MAX_CUT_HZ, CROSSFEED_MIN_FEED_DB)
        );
    }

    #[test]
    fn all_named_presets_have_params() {
        for p in [
            CrossfeedPreset::Natural,
            CrossfeedPreset::Classic,
            CrossfeedPreset::Strong,
        ] {
            assert!(p.params().is_some());
        }
        assert!(CrossfeedPreset::Custom.params().is_none());
    }

    #[test]
    fn preset_params_convenience_matches_enum() {
        assert_eq!(
            CrossfeedConfig::preset_params(CrossfeedPreset::Natural),
            Some((700.0, -4.0))
        );
        assert_eq!(
            CrossfeedConfig::preset_params(CrossfeedPreset::Custom),
            None
        );
    }
}
