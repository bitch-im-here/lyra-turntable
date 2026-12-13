//! ReplayGain configuration, stored values and the pure gain resolver (ADR-021).
//!
//! Like the other config modules this holds **data and pure math only** — no I/O,
//! no file access, no device calls. The library crate measures loudness and stores
//! the per-track values; this module turns those values plus the user's
//! [`ReplayGainConfig`] into a single [`ResolvedGain`]: how many dB to apply and
//! *how* to apply it.
//!
//! # How gain is applied (the honesty rule, ADR-004 / design-004)
//! Lyra prefers to realize an attenuation through the **device's endpoint volume**
//! so the sample path stays bit-perfect (green badge). Only when that is not
//! possible — a positive gain, or no endpoint-volume control — does it fall back to
//! a **digital** gain in the 32-bit-float DSP stage (amber badge, TPDF-dithered to
//! the output depth). [`resolve`] reports which path to use via [`GainSource`]; the
//! engine applies the digital part and the app applies the device-volume part.
//!
//! # Reference level
//! ReplayGain 2.0 (EBU R128) uses a **−18 LUFS** reference. A track measured at
//! `L` LUFS gets `track_gain = −18 − L` dB. [`gain_from_loudness`] encodes this so
//! the scan and any re-derivation agree to the bit.

/// The ReplayGain reference loudness (LUFS) — ReplayGain 2.0 / EBU R128.
pub const REFERENCE_LUFS: f64 = -18.0;

/// How ReplayGain leveling is chosen for the current track.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ReplayGainMode {
    /// No leveling — unity gain, always bit-perfect.
    Off,
    /// Always use the per-track gain.
    Track,
    /// Always use the per-album gain (falls back to track gain when absent).
    Album,
    /// Album gain when the queue is a full album in track order, else track gain.
    Auto,
}

impl ReplayGainMode {
    /// Lower-case stable name for the webview/settings (`"off"`, `"track"`, …).
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ReplayGainMode::Off => "off",
            ReplayGainMode::Track => "track",
            ReplayGainMode::Album => "album",
            ReplayGainMode::Auto => "auto",
        }
    }

    /// Parse the stable name; unknown strings fall back to [`ReplayGainMode::Off`].
    #[must_use]
    pub fn from_str_or_off(s: &str) -> Self {
        match s {
            "track" => ReplayGainMode::Track,
            "album" => ReplayGainMode::Album,
            "auto" => ReplayGainMode::Auto,
            _ => ReplayGainMode::Off,
        }
    }
}

/// The user's ReplayGain preferences.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ReplayGainConfig {
    /// Which gain to apply.
    pub mode: ReplayGainMode,
    /// Extra preamp (dB) added on top of a file's **tagged / measured** gain.
    pub preamp_with_rg_db: f64,
    /// Flat preamp (dB) used for files that have **no** ReplayGain value. Default
    /// −6 dB, matching foobar2000's "no-tag" behaviour so untagged tracks sit at a
    /// similar level to tagged ones.
    pub preamp_without_rg_db: f64,
    /// Cap the gain by the track/album **peak** so applying it cannot clip.
    pub prevent_clipping: bool,
}

impl Default for ReplayGainConfig {
    fn default() -> Self {
        Self {
            mode: ReplayGainMode::Off,
            preamp_with_rg_db: 0.0,
            preamp_without_rg_db: -6.0,
            prevent_clipping: true,
        }
    }
}

/// The ReplayGain values known for a track (from tags or a Lyra scan). All optional
/// because a file may carry none, only track, or both track and album values.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct TrackGain {
    /// Track gain in dB (positive = turn up, negative = turn down).
    pub track_gain_db: Option<f64>,
    /// Track peak, linear (1.0 = full scale).
    pub track_peak: Option<f64>,
    /// Album gain in dB.
    pub album_gain_db: Option<f64>,
    /// Album peak, linear.
    pub album_peak: Option<f64>,
}

/// How the resolved gain should be applied.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum GainSource {
    /// Unity — nothing to apply; the path stays bit-perfect.
    None,
    /// Realize the attenuation through the device endpoint volume (bit-perfect).
    DeviceVolume,
    /// Apply a digital gain in the 32-bit-float DSP stage (processed, dithered).
    Digital,
}

/// Which stored value the resolved gain came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum GainBasis {
    /// No gain applied (mode Off, or nothing to do).
    None,
    /// The per-track gain was used.
    Track,
    /// The per-album gain was used.
    Album,
    /// No stored value — the untagged flat preamp was used.
    Untagged,
}

/// The outcome of [`resolve`]: the gain to apply and how.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ResolvedGain {
    /// Total gain in dB (RG value + preamp, after clipping cap).
    pub gain_db: f64,
    /// The relevant peak (linear), if known — used by the clipping cap and the UI.
    pub peak: Option<f64>,
    /// How to apply [`Self::gain_db`].
    pub source: GainSource,
    /// Which stored value this came from.
    pub basis: GainBasis,
    /// `true` when the clipping cap reduced the gain below what was requested.
    pub clipping_prevented: bool,
}

impl ResolvedGain {
    /// Unity (no change). Bit-perfect.
    #[must_use]
    pub fn unity() -> Self {
        Self { gain_db: 0.0, peak: None, source: GainSource::None, basis: GainBasis::None, clipping_prevented: false }
    }

    /// The linear scalar for [`Self::gain_db`] (`10^(dB/20)`).
    #[must_use]
    pub fn linear(&self) -> f64 {
        10f64.powf(self.gain_db / 20.0)
    }

    /// The digital gain in dB the engine should apply: the full gain for
    /// [`GainSource::Digital`], else 0 dB (device-volume / none leave samples alone).
    #[must_use]
    pub fn digital_db(&self) -> f64 {
        match self.source {
            GainSource::Digital => self.gain_db,
            GainSource::None | GainSource::DeviceVolume => 0.0,
        }
    }
}

/// ReplayGain 2.0 track/album gain (dB) for a measured integrated loudness (LUFS).
#[must_use]
pub fn gain_from_loudness(integrated_lufs: f64) -> f64 {
    REFERENCE_LUFS - integrated_lufs
}

/// The gain cap (dB) that keeps `gain_linear * peak ≤ 1.0` for a known `peak`.
/// A peak at or below zero (silence) imposes no cap (`+∞`).
#[must_use]
pub fn clip_cap_db(peak: f64) -> f64 {
    if peak <= 0.0 {
        f64::INFINITY
    } else {
        -20.0 * peak.log10()
    }
}

/// Resolve the gain to apply for a track.
///
/// * `config` — the user's mode and preamps.
/// * `values` — the track's stored/tag RG values.
/// * `is_album_in_order` — whether the current queue is this track's whole album in
///   track order (only consulted for [`ReplayGainMode::Auto`]).
/// * `device_volume_available` — whether an endpoint-volume control exists on the
///   active output (so an attenuation can stay bit-perfect).
///
/// Returns a [`ResolvedGain`]; [`ReplayGainMode::Off`] always yields
/// [`ResolvedGain::unity`].
#[must_use]
pub fn resolve(
    config: &ReplayGainConfig,
    values: &TrackGain,
    is_album_in_order: bool,
    device_volume_available: bool,
) -> ResolvedGain {
    if config.mode == ReplayGainMode::Off {
        return ResolvedGain::unity();
    }

    // Decide which stored value to use.
    let use_album = match config.mode {
        ReplayGainMode::Album => true,
        ReplayGainMode::Auto => is_album_in_order && values.album_gain_db.is_some(),
        ReplayGainMode::Track | ReplayGainMode::Off => false,
    };

    let (rg_db, peak, basis) = if use_album {
        match values.album_gain_db {
            Some(g) => (Some(g), values.album_peak.or(values.track_peak), GainBasis::Album),
            // Album requested but absent: fall back to the track value.
            None => match values.track_gain_db {
                Some(g) => (Some(g), values.track_peak, GainBasis::Track),
                None => (None, values.track_peak, GainBasis::Untagged),
            },
        }
    } else {
        match values.track_gain_db {
            Some(g) => (Some(g), values.track_peak, GainBasis::Track),
            None => (None, values.track_peak, GainBasis::Untagged),
        }
    };

    // Base gain: tagged → RG value + the "with RG" preamp; untagged → the flat
    // "without RG" preamp alone.
    let mut gain_db = match rg_db {
        Some(g) => g + config.preamp_with_rg_db,
        None => config.preamp_without_rg_db,
    };

    // Clipping prevention: never let gain * peak exceed full scale.
    let mut clipping_prevented = false;
    if config.prevent_clipping {
        if let Some(p) = peak {
            let cap = clip_cap_db(p);
            if gain_db > cap {
                gain_db = cap;
                clipping_prevented = true;
            }
        }
    }

    // Choose the application path.
    let source = if gain_db.abs() < 1e-9 {
        GainSource::None
    } else if gain_db <= 0.0 && device_volume_available {
        // An attenuation with a volume control to realize it: keep samples
        // bit-perfect (design-004: prefer device volume whenever there is headroom).
        GainSource::DeviceVolume
    } else {
        GainSource::Digital
    };

    ResolvedGain { gain_db, peak, source, basis, clipping_prevented }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_is_always_unity() {
        let cfg = ReplayGainConfig { mode: ReplayGainMode::Off, ..Default::default() };
        let v = TrackGain { track_gain_db: Some(-6.0), track_peak: Some(0.9), ..Default::default() };
        let r = resolve(&cfg, &v, true, true);
        assert_eq!(r, ResolvedGain::unity());
        assert_eq!(r.source, GainSource::None);
    }

    #[test]
    fn rg2_reference_is_minus_18() {
        // A track measured at −12 LUFS needs −6 dB to reach −18 LUFS.
        assert!((gain_from_loudness(-12.0) + 6.0).abs() < 1e-9);
        assert!((gain_from_loudness(-23.0) - 5.0).abs() < 1e-9);
    }

    #[test]
    fn attenuation_prefers_device_volume_when_available() {
        let cfg = ReplayGainConfig { mode: ReplayGainMode::Track, ..Default::default() };
        let v = TrackGain { track_gain_db: Some(-6.0), track_peak: Some(0.5), ..Default::default() };
        let r = resolve(&cfg, &v, false, true);
        assert_eq!(r.basis, GainBasis::Track);
        assert!((r.gain_db + 6.0).abs() < 1e-9);
        assert_eq!(r.source, GainSource::DeviceVolume);
        assert_eq!(r.digital_db(), 0.0, "device volume leaves the engine's samples alone");
    }

    #[test]
    fn attenuation_without_device_volume_goes_digital() {
        let cfg = ReplayGainConfig { mode: ReplayGainMode::Track, ..Default::default() };
        let v = TrackGain { track_gain_db: Some(-6.0), track_peak: Some(0.5), ..Default::default() };
        let r = resolve(&cfg, &v, false, false);
        assert_eq!(r.source, GainSource::Digital);
        assert!((r.digital_db() + 6.0).abs() < 1e-9);
    }

    #[test]
    fn positive_gain_is_always_digital() {
        // A quiet track wants +4 dB: endpoint volume cannot boost above unity.
        let cfg = ReplayGainConfig { mode: ReplayGainMode::Track, prevent_clipping: false, ..Default::default() };
        let v = TrackGain { track_gain_db: Some(4.0), track_peak: Some(0.3), ..Default::default() };
        let r = resolve(&cfg, &v, false, true);
        assert_eq!(r.source, GainSource::Digital);
        assert!((r.gain_db - 4.0).abs() < 1e-9);
    }

    #[test]
    fn clipping_prevention_caps_the_gain() {
        // +4 dB on a peak of 0.9 would clip (0.9 * 1.585 = 1.43). The cap is
        // −20·log10(0.9) ≈ 0.915 dB.
        let cfg = ReplayGainConfig { mode: ReplayGainMode::Track, prevent_clipping: true, ..Default::default() };
        let v = TrackGain { track_gain_db: Some(4.0), track_peak: Some(0.9), ..Default::default() };
        let r = resolve(&cfg, &v, false, true);
        assert!(r.clipping_prevented);
        assert!((r.gain_db - 0.915).abs() < 0.01, "cap ≈ 0.915 dB, got {}", r.gain_db);
        // 0.9 * 10^(0.915/20) ≈ 1.0 — right at full scale, not over.
        assert!(r.linear() * 0.9 <= 1.0 + 1e-6);
    }

    #[test]
    fn auto_uses_album_only_for_an_ordered_album() {
        let cfg = ReplayGainConfig { mode: ReplayGainMode::Auto, ..Default::default() };
        let v = TrackGain {
            track_gain_db: Some(-5.0),
            track_peak: Some(0.8),
            album_gain_db: Some(-7.0),
            album_peak: Some(0.95),
        };
        // Ordered album → album gain.
        let a = resolve(&cfg, &v, true, false);
        assert_eq!(a.basis, GainBasis::Album);
        assert!((a.gain_db + 7.0).abs() < 1e-9);
        // Shuffled / not an album → track gain.
        let t = resolve(&cfg, &v, false, false);
        assert_eq!(t.basis, GainBasis::Track);
        assert!((t.gain_db + 5.0).abs() < 1e-9);
    }

    #[test]
    fn album_mode_falls_back_to_track_when_no_album_value() {
        let cfg = ReplayGainConfig { mode: ReplayGainMode::Album, ..Default::default() };
        let v = TrackGain { track_gain_db: Some(-5.0), track_peak: Some(0.8), ..Default::default() };
        let r = resolve(&cfg, &v, true, false);
        assert_eq!(r.basis, GainBasis::Track);
        assert!((r.gain_db + 5.0).abs() < 1e-9);
    }

    #[test]
    fn untagged_uses_flat_preamp() {
        let cfg = ReplayGainConfig { mode: ReplayGainMode::Track, ..Default::default() };
        let v = TrackGain::default(); // nothing known
        let r = resolve(&cfg, &v, false, true);
        assert_eq!(r.basis, GainBasis::Untagged);
        assert!((r.gain_db + 6.0).abs() < 1e-9, "default untagged preamp −6 dB");
        assert_eq!(r.source, GainSource::DeviceVolume);
    }

    #[test]
    fn preamp_with_rg_adds_on_top() {
        let cfg = ReplayGainConfig { mode: ReplayGainMode::Track, preamp_with_rg_db: 3.0, prevent_clipping: false, ..Default::default() };
        let v = TrackGain { track_gain_db: Some(-6.0), track_peak: Some(0.5), ..Default::default() };
        let r = resolve(&cfg, &v, false, true);
        assert!((r.gain_db + 3.0).abs() < 1e-9, "−6 + 3 = −3 dB");
    }
}
