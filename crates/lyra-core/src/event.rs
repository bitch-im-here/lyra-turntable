//! Events the engine emits to the UI/backend.

use crate::error::LyraError;
use crate::spec::StreamSpec;
use crate::track::TrackInfo;

/// Transport play state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PlayState {
    /// Nothing is loaded or playback is stopped at the start.
    Stopped,
    /// Audio is advancing.
    Playing,
    /// Loaded and positioned, but not advancing.
    Paused,
}

/// An asynchronous notification from the engine.
///
/// Delivered over a channel to the backend; it is `Clone` + `PartialEq` so it can
/// be fanned out and asserted on in tests. It never borrows audio data, so it has
/// no lifetime.
#[derive(Debug, Clone, PartialEq)]
pub enum EngineEvent {
    /// Transport state changed.
    State(PlayState),
    /// The engine opened (or re-opened) its output on a concrete endpoint. Carries the
    /// endpoint the audio ACTUALLY plays on (for `DeviceId::Default` this is the resolved
    /// default endpoint), so the UI can show the truth — "Playing on …" — and a device
    /// switch is provably on the chosen endpoint, not the one opened at start (ux-004 A1).
    DeviceOpened {
        /// WASAPI endpoint id actually opened.
        device_id: String,
        /// Friendly name of that endpoint.
        device_name: String,
    },
    /// Playback position advanced to `frame` (source frames from the start).
    Position {
        /// Current position in source frames.
        frame: u64,
    },
    /// A new track started; carries its resolved info.
    Track(TrackInfo),
    /// Current loop pass (`1..=total`) for the playing queue item.
    LoopPass {
        /// Zero-based source queue item index.
        index: usize,
        /// Current 1-based repetition pass.
        pass: u32,
        /// Total configured plays for this item.
        total: u32,
    },
    /// The source/device formats were negotiated.
    Format {
        /// The decoded source format.
        source: StreamSpec,
        /// The format handed to the device.
        device: StreamSpec,
        /// `true` when the device stream equals the source bit-for-bit
        /// (ADR-004); `false` once any processing is applied.
        bit_perfect: bool,
    },
    /// The output ring buffer ran dry while the engine intended to play; the counts
    /// are cumulative over the whole engine session (they are **not** reset when the
    /// device is re-opened for a spec change). This event fires only when `counted`
    /// rises, so sitting paused or stopped (where the idle exclusive stream clocks
    /// silence) never spams it — see ADR-017.
    Underrun {
        /// Cumulative underruns that happened while the engine was actively feeding
        /// the device (the honest "audible glitch" count). This is what the UI shows.
        counted: u64,
        /// Cumulative raw ring-empty events, including the ones suppressed because the
        /// engine was paused/stopped or inside a deliberate post-flush gap.
        /// `raw == counted + suppressed`.
        raw: u64,
        /// Cumulative raw underruns that were **not** counted (idle silence or a
        /// deliberate flush/prime gap).
        suppressed: u64,
    },
    /// Output level for the stereo VU meters, read non-destructively from the PCM
    /// produced for the device. `peak`/`rms` are linear 0.0..=1.0, [left, right]
    /// (mono duplicates into both; >2 channels uses the first two). Emitted only
    /// while actively producing audio (~20 Hz); the UI rests the needles otherwise.
    Meter {
        /// Per-channel peak magnitude this window, linear 0..=1 [L, R].
        peak: [f32; 2],
        /// Per-channel RMS this window, linear 0..=1 [L, R].
        rms: [f32; 2],
    },
    /// A recoverable or fatal error occurred.
    Error(LyraError),
}
