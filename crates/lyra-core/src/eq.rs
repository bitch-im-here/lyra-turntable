//! Equalizer configuration — the shared data contract (ADR-018).
//!
//! This module holds **only data**: the filter shapes, the per-band gains and the
//! preamp. It performs no DSP. The actual biquad maths lives in `lyra-eq`, and the
//! UI mirrors the same magnitude formula so the curve it draws equals what the
//! engine applies. Keeping the config here (and free of DSP) means the engine
//! command/event vocabulary can carry an [`EqConfig`] without pulling a DSP crate
//! into `lyra-core`.
//!
//! The honesty rule (ADR-004): whenever [`EqConfig::enabled`] is `true` the signal
//! is processed, so the engine reports `bit_perfect = false` even if every gain is
//! 0 dB (the samples still pass through the 64-bit filter + dither).

/// EQ operating mode: a fixed 10-band graphic EQ, or free parametric filters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EqMode {
    /// Ten fixed ISO-octave peaking bands ([`GRAPHIC_FREQS`]).
    Graphic,
    /// Arbitrary [`EqFilter`]s (peak, shelf, pass), each with its own `Q`.
    Parametric,
}

/// The shape of a single parametric filter (RBJ audio-EQ cookbook).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FilterType {
    /// Peaking (bell) filter: boost/cut around `freq` with bandwidth set by `Q`.
    Peak,
    /// Low shelf: boost/cut everything below `freq`.
    LowShelf,
    /// High shelf: boost/cut everything above `freq`.
    HighShelf,
    /// Low-pass: attenuate above `freq` (gain is ignored).
    LowPass,
    /// High-pass: attenuate below `freq` (gain is ignored).
    HighPass,
}

/// One parametric filter stage.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EqFilter {
    /// Filter shape.
    pub kind: FilterType,
    /// Centre / corner frequency in Hz.
    pub freq: f64,
    /// Gain in dB (used by peak/shelf; ignored by pass filters).
    pub gain_db: f64,
    /// Quality factor (bandwidth). Higher `Q` = narrower.
    pub q: f64,
    /// When `false` the stage is skipped (kept in the list so the UI can toggle it).
    pub enabled: bool,
}

/// The ten ISO-octave graphic-EQ centre frequencies, in Hz. Matches the design
/// faders (31 Hz … 16 kHz) and the drawn curve grid.
pub const GRAPHIC_FREQS: [f64; 10] = [
    31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];

/// Number of graphic-EQ bands.
pub const GRAPHIC_BANDS: usize = 10;

/// Default `Q` for the graphic-EQ peaking filters.
///
/// `Q ≈ 1.41` gives each octave band a roughly ±1-octave reach, so adjacent bands
/// overlap smoothly into one continuous curve rather than ten isolated bumps.
pub const DEFAULT_GRAPHIC_Q: f64 = 1.41;

/// The maximum graphic-band / shelf gain the UI exposes (± this many dB).
pub const MAX_BAND_DB: f64 = 12.0;

/// Full equalizer configuration — the single source of truth passed from the UI
/// through settings into the engine's DSP stage.
#[derive(Debug, Clone, PartialEq)]
pub struct EqConfig {
    /// Master bypass. `false` = bit-perfect passthrough (byte-identical to no EQ).
    pub enabled: bool,
    /// Which bank is active.
    pub mode: EqMode,
    /// Per-band gains in dB for [`EqMode::Graphic`] (indexes match [`GRAPHIC_FREQS`]).
    pub graphic_gains_db: [f64; GRAPHIC_BANDS],
    /// Shared `Q` for the graphic peaking filters.
    pub graphic_q: f64,
    /// The parametric filter chain for [`EqMode::Parametric`].
    pub filters: Vec<EqFilter>,
    /// Manual preamp in dB applied before the filters (headroom + overall level).
    pub preamp_db: f64,
    /// When `true` the engine lowers the effective preamp so the filter bank's peak
    /// gain cannot clip (the "auto headroom" meter in the UI). The manual
    /// [`EqConfig::preamp_db`] still applies on top as a further trim.
    pub auto_headroom: bool,
}

impl Default for EqConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: EqMode::Graphic,
            graphic_gains_db: [0.0; GRAPHIC_BANDS],
            graphic_q: DEFAULT_GRAPHIC_Q,
            filters: Vec::new(),
            preamp_db: 0.0,
            auto_headroom: true,
        }
    }
}

impl EqConfig {
    /// `true` when the stage will actually process samples: enabled **and** either
    /// mode has at least one active, non-trivial filter, or a non-zero preamp.
    ///
    /// Note this is *not* the bit-perfect test — ADR-004 treats any enabled EQ as
    /// processed (even all-flat, because of the dither round-trip). This helper is
    /// only for internal shortcuts (e.g. skipping coefficient work when flat).
    #[must_use]
    pub fn has_effect(&self) -> bool {
        if !self.enabled {
            return false;
        }
        if self.preamp_db.abs() > f64::EPSILON {
            return true;
        }
        match self.mode {
            EqMode::Graphic => self.graphic_gains_db.iter().any(|g| g.abs() > f64::EPSILON),
            EqMode::Parametric => self.filters.iter().any(|f| {
                f.enabled
                    && (matches!(f.kind, FilterType::LowPass | FilterType::HighPass)
                        || f.gain_db.abs() > f64::EPSILON)
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_is_disabled_and_flat() {
        let c = EqConfig::default();
        assert!(!c.enabled);
        assert!(!c.has_effect());
        assert_eq!(c.graphic_gains_db, [0.0; GRAPHIC_BANDS]);
        assert_eq!(GRAPHIC_FREQS.len(), GRAPHIC_BANDS);
    }

    #[test]
    fn enabled_but_flat_has_no_effect() {
        let c = EqConfig {
            enabled: true,
            ..Default::default()
        };
        // No gains, no preamp: has_effect() is false even though `enabled`.
        assert!(!c.has_effect());
    }

    #[test]
    fn a_band_or_preamp_gives_effect() {
        let mut c = EqConfig {
            enabled: true,
            ..Default::default()
        };
        c.graphic_gains_db[0] = 3.0;
        assert!(c.has_effect());

        let c2 = EqConfig {
            enabled: true,
            preamp_db: -2.0,
            ..Default::default()
        };
        assert!(c2.has_effect());
    }

    #[test]
    fn pass_filters_count_as_effect_without_gain() {
        let c = EqConfig {
            enabled: true,
            mode: EqMode::Parametric,
            filters: vec![EqFilter {
                kind: FilterType::LowPass,
                freq: 1000.0,
                gain_db: 0.0,
                q: 0.7,
                enabled: true,
            }],
            ..Default::default()
        };
        assert!(c.has_effect());
    }
}
