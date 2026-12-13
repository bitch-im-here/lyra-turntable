//! Commands the UI/backend sends to the engine.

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
    /// Replace the play queue.
    SetQueue(Vec<TrackRef>),
    /// Replace the equalizer configuration. Applied live: the worker swaps its
    /// filter bank and (if a track is loaded) re-emits [`crate::EngineEvent::Format`]
    /// so the badge reflects the new bit-perfect / processed state at once.
    SetEq(EqConfig),
}
