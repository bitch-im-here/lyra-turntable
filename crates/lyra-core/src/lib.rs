//! S01 — Lyra Engine shared contracts.
//!
//! `lyra-core` is the contract crate every other Lyra crate depends on. It holds
//! the audio sample/stream descriptions, the [`Decoder`] and [`OutputDevice`]
//! traits, the engine command/event vocabulary, the metadata types and the
//! shared [`LyraError`]. It is deliberately free of I/O and platform code so the
//! bit-perfect audio path stays easy to audit; `std` is used, but nothing here
//! opens a file, a socket or a device.
//!
//! Any change to a public item in this crate is a contract change: it requires an
//! ADR entry, a minor version bump, and a list of affected crates in the handoff
//! report (see `services/S01-contracts.md`).
//!
//! # Versioning
//! This is version 0.1 of the contract. See the module-level docs for the exact
//! meaning of each field.

#![warn(missing_docs)]
#![forbid(unsafe_code)]

mod command;
mod crossfeed;
mod decoder;
mod device;
mod eq;
mod error;
mod event;
mod replaygain;
mod signalpath;
mod spec;
mod tags;
mod track;

pub use command::EngineCommand;
pub use crossfeed::{
    CrossfeedConfig, CrossfeedPreset, CROSSFEED_MAX_CUT_HZ, CROSSFEED_MAX_FEED_DB,
    CROSSFEED_MIN_CUT_HZ, CROSSFEED_MIN_FEED_DB,
};
pub use decoder::Decoder;
pub use device::{DeviceCaps, OutputDevice, OutputMode};
pub use eq::{
    EqConfig, EqFilter, EqMode, FilterType, DEFAULT_GRAPHIC_Q, GRAPHIC_BANDS, GRAPHIC_FREQS,
    MAX_BAND_DB,
};
pub use error::{LyraError, Result};
pub use event::{EngineEvent, PlayState};
pub use replaygain::{
    clip_cap_db, gain_from_loudness, resolve as resolve_replaygain, GainBasis, GainSource,
    ReplayGainConfig, ReplayGainMode, ResolvedGain, TrackGain, MAX_BOOST_DB, REFERENCE_LUFS,
    SILENT_PEAK,
};
pub use signalpath::{SignalPath, SignalStage, StageQuality};
pub use spec::{DsdRate, DsdSpec, Frames, PcmSpec, SampleFormat, StreamSpec};
pub use tags::TagMap;
pub use track::{TrackInfo, TrackRef};
