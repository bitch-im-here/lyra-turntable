//! Commands the UI/backend sends to the engine.

use crate::crossfeed::CrossfeedConfig;
use crate::eq::EqConfig;
use crate::track::TrackRef;

/// A control message handed to the engine.
///
/// Mirrors the transport controls in the TypeScript `PlayerBackend`. Frame and
/// index arguments are interpreted by the engine (S05).
///
/// `Eq` is intentionally not derived: [`EngineCommand::SetEq`] carries `f64` gains,
/// which have no total equality. `PartialEq` is kept for test assertions.
#[derive(Debug, Clone, PartialEq)]
pub enum EngineCommand {
    /// Start or resume playback.
    Play,
    /// Pause, keeping position.
    Pause,
    /// Stop and reset position.
    Stop,
    /// Seek to a source frame.
    Seek(u64),
    /// Advance to the next queued track.
    Next,
    /// Go back to the previous queued track.
    Prev,
    /// Play the queue entry at this zero-based index.
    PlayAt(usize),
    /// Play the first track represented by this row in the playlist.
    PlayAtPlaylistRow(usize),
    /// Replace the play queue.
    SetQueue(Vec<TrackRef>),
    /// Edit the live queue without restarting a track that is still present.
    UpdateQueue(Vec<TrackRef>),
    /// Replace the play queue order and loop counts in-place without stopping
    /// active playback, updating the current queue index to `current_index`.
    SyncQueueOrder {
        /// Ordered track references.
        queue: Vec<TrackRef>,
        /// Parallel loop counts (`1..=99`).
        loops: Vec<u32>,
        /// New 0-based playlist index of the currently loaded track, if any.
        current_index: Option<usize>,
    },
    /// Set per-item loop counts (`>= 1`) parallel to the active queue.
    SetQueueLoops(Vec<u32>),
    /// Update the loop count (`>= 1`) for one playlist item index live.
    SetTrackLoop {
        /// Zero-based playlist/queue item index.
        index: usize,
        /// Total play count before advancing (`>= 1`).
        loops: u32,
    },
    /// Replace the equalizer configuration. Applied live: the worker swaps its
    /// filter bank and (if a track is loaded) re-emits [`crate::EngineEvent::Format`]
    /// so the badge reflects the new bit-perfect / processed state at once.
    SetEq(EqConfig),
    /// Replace the crossfeed configuration (ADR-020). Applied live, like `SetEq`:
    /// the worker rebuilds its DSP stage and re-emits the format / signal-path so the
    /// badge flips green↔amber at once.
    SetCrossfeed(CrossfeedConfig),
    /// Set the **digital** ReplayGain gain in dB applied in the DSP stage (ADR-021).
    /// `0.0` means no digital gain (unity / device-volume path, which the app
    /// realizes through the endpoint volume so the samples stay bit-perfect). A
    /// non-zero value marks the path processed. Applied live.
    SetGain(f64),
}
