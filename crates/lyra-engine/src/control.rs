//! The control thread: transport state machine, queue, and event emission.
//!
//! This thread is the single owner of the play queue and transport state, and the
//! single emitter of [`EngineEvent`]. It serialises two inputs with a
//! [`crossbeam_channel::select`]: [`ControlMsg`] from the [`crate::EngineHandle`]
//! and [`WorkerEvt`] from the decode worker. Because it only sends short messages
//! (never decodes or touches the device), commands are never blocked by I/O.

use std::path::Path;
use std::thread::JoinHandle;

use crossbeam_channel::{Receiver, Sender};
use lyra_core::{EngineCommand, EngineEvent, LyraError, PlayState, TrackRef};

use crate::worker::{WorkerCmd, WorkerEvt};

/// A message from the public handle to the control thread.
pub(crate) enum ControlMsg {
    /// A transport command from the backend.
    Cmd(EngineCommand),
    /// Tear everything down and join the worker.
    Shutdown,
}

/// Run the control loop until shutdown or a disconnected handle.
pub(crate) fn run(
    control_rx: Receiver<ControlMsg>,
    worker_rx: Receiver<WorkerEvt>,
    worker_tx: Sender<WorkerCmd>,
    event_tx: Sender<EngineEvent>,
    worker_join: JoinHandle<()>,
) {
    let mut control = Control {
        queue: Vec::new(),
        playlist_rows: Vec::new(),
        index: 0,
        state: PlayState::Stopped,
        pending_play: false,
        worker_tx,
        event_tx,
    };

    loop {
        crossbeam_channel::select! {
            recv(control_rx) -> msg => match msg {
                Ok(ControlMsg::Cmd(cmd)) => control.command(cmd),
                Ok(ControlMsg::Shutdown) | Err(_) => break,
            },
            recv(worker_rx) -> evt => match evt {
                Ok(evt) => control.worker_event(evt),
                // Worker gone unexpectedly: nothing more will play.
                Err(_) => control.set_state(PlayState::Stopped),
            },
        }
    }

    // Orderly shutdown: tell the worker to exit, then join it.
    control.worker_tx.send(WorkerCmd::Shutdown).ok();
    worker_join.join().ok();
}

/// Control-thread state.
struct Control {
    queue: Vec<lyra_core::TrackRef>,
    playlist_rows: Vec<usize>,
    index: usize,
    state: PlayState,
    /// `true` while an open is in flight that should transition to `Playing`.
    pending_play: bool,
    worker_tx: Sender<WorkerCmd>,
    event_tx: Sender<EngineEvent>,
}

impl Control {
    fn command(&mut self, cmd: EngineCommand) {
        match cmd {
            EngineCommand::UpdateQueue(queue) => {
                let (updated, rows) = expand_queue(queue);
                let current = self.queue.get(self.index);
                let index = current.and_then(|track| updated.iter().position(|item| item == track));
                self.queue = updated;
                self.playlist_rows = rows;
                self.index = index.unwrap_or(0);
                if index.is_none() {
                    self.command(EngineCommand::Stop);
                } else if self.pending_play || self.state != PlayState::Stopped {
                    self.arm_preload();
                }
            }
            EngineCommand::SetQueue(queue) => {
                (self.queue, self.playlist_rows) = expand_queue(queue);
                self.index = 0;
                if self.state != PlayState::Stopped {
                    self.worker_tx.send(WorkerCmd::Stop).ok();
                    self.pending_play = false;
                    self.set_state(PlayState::Stopped);
                }
            }
            EngineCommand::Play => match self.state {
                PlayState::Playing => {}
                PlayState::Paused => {
                    self.worker_tx.send(WorkerCmd::Resume).ok();
                    self.set_state(PlayState::Playing);
                }
                PlayState::Stopped => self.start_index(self.index),
            },
            EngineCommand::Pause => {
                if self.state == PlayState::Playing {
                    self.worker_tx.send(WorkerCmd::Pause).ok();
                    self.set_state(PlayState::Paused);
                }
            }
            EngineCommand::Stop => {
                self.worker_tx.send(WorkerCmd::Stop).ok();
                self.pending_play = false;
                self.set_state(PlayState::Stopped);
            }
            EngineCommand::Seek(frame) => {
                self.worker_tx.send(WorkerCmd::Seek(frame)).ok();
            }
            EngineCommand::SetEq(cfg) => {
                self.worker_tx.send(WorkerCmd::SetEq(cfg)).ok();
            }
            EngineCommand::SetCrossfeed(cfg) => {
                self.worker_tx.send(WorkerCmd::SetCrossfeed(cfg)).ok();
            }
            EngineCommand::SetGain(db) => {
                self.worker_tx.send(WorkerCmd::SetGain(db)).ok();
            }
            EngineCommand::Next => self.skip(1),
            EngineCommand::Prev => self.skip(-1),
            EngineCommand::PlayAtPlaylistRow(row) => {
                if let Some(&index) = self.playlist_rows.get(row) {
                    self.start_index(index);
                } else {
                    self.emit(EngineEvent::Error(LyraError::InvalidState(format!(
                        "Playlist row {row} out of range (playlist len {})",
                        self.playlist_rows.len()
                    ))));
                }
            }
            EngineCommand::PlayAt(i) => {
                if i < self.queue.len() {
                    self.start_index(i);
                } else {
                    self.emit(EngineEvent::Error(LyraError::InvalidState(format!(
                        "PlayAt({i}) out of range (queue len {})",
                        self.queue.len()
                    ))));
                }
            }
        }
    }

    fn worker_event(&mut self, evt: WorkerEvt) {
        match evt {
            WorkerEvt::Opened { info, source, device, bit_perfect } => {
                self.emit(EngineEvent::Track(info));
                self.emit(EngineEvent::Format { source, device, bit_perfect });
                if self.pending_play {
                    self.pending_play = false;
                    self.set_state(PlayState::Playing);
                }
            }
            WorkerEvt::Advanced { info, source, device, bit_perfect, spec_changed } => {
                // The worker crossed the gapless join to the pre-loaded next entry.
                if self.index + 1 < self.queue.len() {
                    self.index += 1;
                }
                self.emit(EngineEvent::Track(info));
                // A same-spec join keeps the device open, so Format is re-emitted
                // only when the device was actually re-opened for a new spec.
                if spec_changed {
                    self.emit(EngineEvent::Format { source, device, bit_perfect });
                }
                // Playback continues; arm the following entry for the next join.
                self.arm_preload();
            }
            WorkerEvt::OpenFailed(err) => {
                self.emit(EngineEvent::Error(err));
                self.on_track_failed();
            }
            WorkerEvt::Position(frame) => self.emit(EngineEvent::Position { frame }),
            WorkerEvt::TrackEnded => self.on_track_ended(),
            WorkerEvt::Underrun { counted, raw, suppressed } => {
                self.emit(EngineEvent::Underrun { counted, raw, suppressed });
            }
            WorkerEvt::DeviceLost => {
                // Hoai's decision (ux-005 #4 case 1): a device pulled mid-stream PAUSES,
                // keeping position, so plugging it back resumes from the same spot
                // (case 4) — it does NOT stop or raise a hard error (that would set the UI
                // to "stopped" and lose the resume point). The friendly, device-named
                // "… disconnected — playback paused." message comes from the hot-plug
                // watcher (src-tauri `devicewatch`); the dead output is torn down and
                // rebuilt on the next play / re-open.
                self.pending_play = false;
                self.set_state(PlayState::Paused);
            }
            WorkerEvt::FormatChanged { source, device, bit_perfect } => {
                // A live EQ change re-negotiated the honesty of the path; re-emit
                // Format so the badge flips green↔amber without a track change.
                self.emit(EngineEvent::Format { source, device, bit_perfect });
            }
            WorkerEvt::DeviceOpened { device_id, device_name } => {
                // A concrete endpoint was (re-)opened; tell the UI where audio plays (A1).
                self.emit(EngineEvent::DeviceOpened { device_id, device_name });
            }
            WorkerEvt::ReloadRequested => {
                // An EQ toggle changed DSD routing (DoP↔PCM), fixed at open. Reload the
                // current track so it re-routes. Only while playing — a paused/stopped
                // transport applies the new routing on its next start.
                if self.state == PlayState::Playing {
                    self.start_index(self.index);
                }
            }
            WorkerEvt::Meter { peak, rms } => self.emit(EngineEvent::Meter { peak, rms }),
            WorkerEvt::Error(err) => self.emit(EngineEvent::Error(err)),
        }
    }

    /// Load `index` and arrange to enter `Playing` once it opens.
    fn start_index(&mut self, index: usize) {
        if index >= self.queue.len() {
            self.worker_tx.send(WorkerCmd::Stop).ok();
            self.pending_play = false;
            self.set_state(PlayState::Stopped);
            return;
        }
        self.index = index;
        let track = self.queue[index].clone();
        self.worker_tx.send(WorkerCmd::Load(track)).ok();
        self.worker_tx.send(WorkerCmd::Resume).ok();
        // Arm the gapless pre-roll with the following entry now, before the worker
        // pumps, so even a very short track has its successor ready at the join.
        self.arm_preload();
        self.pending_play = true;
    }

    /// Arm the worker's gapless pre-roll with the entry after the current index,
    /// or `None` when the current track is the last in the queue.
    fn arm_preload(&mut self) {
        let next = self.queue.get(self.index + 1).cloned();
        self.worker_tx.send(WorkerCmd::PreloadNext(next)).ok();
    }

    /// Next/Prev movement within the queue.
    fn skip(&mut self, dir: isize) {
        if self.queue.is_empty() {
            return;
        }
        if dir < 0 && self.index == 0 {
            // Prev at the start restarts the first track.
            self.start_index(0);
            return;
        }
        let next = self.index as isize + dir;
        if next < 0 || next as usize >= self.queue.len() {
            self.worker_tx.send(WorkerCmd::Stop).ok();
            self.pending_play = false;
            self.set_state(PlayState::Stopped);
            return;
        }
        self.start_index(next as usize);
    }

    /// A track reached its end: advance, or stop at the end of the queue.
    fn on_track_ended(&mut self) {
        if self.index + 1 < self.queue.len() {
            self.start_index(self.index + 1);
        } else {
            self.worker_tx.send(WorkerCmd::Stop).ok();
            self.pending_play = false;
            self.set_state(PlayState::Stopped);
        }
    }

    /// A track failed to open: skip to the next, or stop if none remain.
    fn on_track_failed(&mut self) {
        if self.index + 1 < self.queue.len() {
            self.start_index(self.index + 1);
        } else {
            self.worker_tx.send(WorkerCmd::Stop).ok();
            self.pending_play = false;
            self.set_state(PlayState::Stopped);
        }
    }

    /// Emit a state change only when the state actually changes.
    fn set_state(&mut self, state: PlayState) {
        if self.state != state {
            self.state = state;
            self.emit(EngineEvent::State(state));
        }
    }

    fn emit(&self, event: EngineEvent) {
        self.event_tx.send(event).ok();
    }
}

/// Expand any whole-cue entry (`subtrack: None`, a `.cue` path) into one
/// [`TrackRef`] per virtual track, in sheet order.
///
/// This is the chosen convention for a bare `.cue` in the queue: "play all its
/// virtual tracks in order". A `.cue` already carrying a `subtrack` is kept as the
/// single virtual track it names; a non-cue entry is kept unchanged. A sheet that
/// cannot be parsed is left as-is (the worker then surfaces the open error). The
/// cue file is a small text read, not a decode, so it does not block on audio I/O.
fn expand_queue(refs: Vec<TrackRef>) -> (Vec<TrackRef>, Vec<usize>) {
    let mut out = Vec::with_capacity(refs.len());
    let mut rows = Vec::with_capacity(refs.len());
    for r in refs {
        rows.push(out.len());
        if r.subtrack.is_none() && is_cue_path(&r.path) {
            match lyra_library::parse_cue(Path::new(&r.path)) {
                Ok(sheet) => {
                    let count = sheet.tracks().count();
                    if count == 0 {
                        out.push(r);
                    } else {
                        for i in 0..count {
                            out.push(TrackRef { path: r.path.clone(), subtrack: Some(i as u32) });
                        }
                    }
                }
                Err(_) => out.push(r),
            }
        } else {
            out.push(r);
        }
    }
    (out, rows)
}

/// `.cue` (case-insensitive) path test.
fn is_cue_path(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("cue"))
        .unwrap_or(false)
}

#[cfg(test)]
mod device_loss_tests {
    //! ux-005 #4 case 1: a device pulled mid-stream PAUSES (keeping position), it does
    //! NOT stop or raise a hard error — so plugging it back can resume (case 4).
    use super::*;
    use crossbeam_channel::{unbounded, Receiver};

    fn mk() -> (Control, Receiver<EngineEvent>) {
        let (worker_tx, _worker_cmd_rx) = unbounded::<WorkerCmd>();
        let (event_tx, event_rx) = unbounded::<EngineEvent>();
        // Keep the worker-cmd receiver alive for the Control's lifetime by leaking it:
        // the test only inspects emitted EngineEvents, never the worker commands.
        std::mem::forget(_worker_cmd_rx);
        let control = Control {
            queue: Vec::new(),
            playlist_rows: Vec::new(),
            index: 0,
            state: PlayState::Stopped,
            pending_play: false,
            worker_tx,
            event_tx,
        };
        (control, event_rx)
    }

    #[test]
    fn playlist_row_after_an_imported_cue_plays_the_following_file() {
        let dir = std::env::temp_dir().join(format!("lyra-cue-rows-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("album.cue"), concat!(
            "FILE \"album.flac\" WAVE\n",
            "  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n",
            "  TRACK 02 AUDIO\n    INDEX 01 01:00:00\n",
        )).unwrap();
        let playlist = dir.join("mix.m3u");
        std::fs::write(&playlist, "album.cue\nsingle.flac\n").unwrap();
        let mut store = lyra_library::Playlists::open(Path::new(":memory:")).unwrap();
        let id = store.import_m3u(&playlist).unwrap();
        let rows = store.items(id).unwrap();
        let (mut control, _) = mk();
        control.command(EngineCommand::SetQueue(rows.clone()));
        assert_eq!(control.queue.len(), 3);
        control.command(EngineCommand::PlayAtPlaylistRow(1));
        assert_eq!(control.queue[control.index], rows[1]);
        control.command(EngineCommand::UpdateQueue(rows.clone()));
        control.command(EngineCommand::PlayAtPlaylistRow(0));
        assert_eq!(control.queue[control.index].subtrack, Some(0));
    }

    #[test]
    fn device_lost_pauses_keeping_position_without_error() {
        let (mut c, events) = mk();
        c.set_state(PlayState::Playing); // pretend we are mid-stream
        let _drain: Vec<_> = events.try_iter().collect();

        c.worker_event(WorkerEvt::DeviceLost);

        let got: Vec<_> = events.try_iter().collect();
        assert!(
            got.iter().any(|e| matches!(e, EngineEvent::State(PlayState::Paused))),
            "device loss must PAUSE: {got:?}"
        );
        assert!(
            !got.iter().any(|e| matches!(e, EngineEvent::Error(_))),
            "device loss must NOT raise a hard error (it would set the UI to stopped): {got:?}"
        );
        assert!(
            !got.iter().any(|e| matches!(e, EngineEvent::State(PlayState::Stopped))),
            "device loss must not STOP (would lose the resume point for case 4): {got:?}"
        );
        assert_eq!(c.state, PlayState::Paused);
        assert!(!c.pending_play);
    }
}
