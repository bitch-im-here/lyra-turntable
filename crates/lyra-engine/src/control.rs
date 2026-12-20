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
        loops: Vec::new(),
        sources: Vec::new(),
        raw_loops: Vec::new(),
        index: 0,
        pass: 1,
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
    /// Per-expanded-entry loop count (`>= 1`).
    loops: Vec<u32>,
    /// Maps each expanded entry index back to its original `SetQueue` index (for cue sheets).
    sources: Vec<usize>,
    /// Last configured per-raw-item loop counts from `SetQueueLoops` / `SetTrackLoop`.
    raw_loops: Vec<u32>,
    index: usize,
    /// Current 1-based playback pass on `self.index`.
    pass: u32,
    state: PlayState,
    /// `true` while an open is in flight that should transition to `Playing`.
    pending_play: bool,
    worker_tx: Sender<WorkerCmd>,
    event_tx: Sender<EngineEvent>,
}

impl Control {
    fn current_loops(&self) -> u32 {
        self.loops.get(self.index).copied().unwrap_or(1).max(1)
    }

    fn current_source_index(&self) -> usize {
        self.sources.get(self.index).copied().unwrap_or(self.index)
    }

    fn emit_loop_pass(&self, force: bool) {
        if !self.queue.is_empty() && self.index < self.queue.len() {
            let total = self.current_loops();
            if force || total > 1 || self.pass > 1 {
                self.emit(EngineEvent::LoopPass {
                    index: self.current_source_index(),
                    pass: self.pass,
                    total,
                });
            }
        }
    }

    fn sync_expanded_loops(&mut self) {
        self.loops = self
            .sources
            .iter()
            .map(|&src| self.raw_loops.get(src).copied().unwrap_or(1).clamp(1, 99))
            .collect();
    }

    fn command(&mut self, cmd: EngineCommand) {
        match cmd {
            EngineCommand::UpdateQueue(queue) => {
                let (updated, sources, rows) = expand_queue_with_sources(queue);
                let current = self.queue.get(self.index);
                let index = current.and_then(|track| updated.iter().position(|item| item == track));
                self.queue = updated;
                self.sources = sources;
                self.playlist_rows = rows;
                self.sync_expanded_loops();
                self.index = index.unwrap_or(0);
                if index.is_none() {
                    self.command(EngineCommand::Stop);
                } else if self.pending_play || self.state != PlayState::Stopped {
                    self.arm_preload();
                }
            }
            EngineCommand::SetQueue(queue) => {
                let (expanded, sources, rows) = expand_queue_with_sources(queue);
                self.queue = expanded;
                self.sources = sources;
                self.playlist_rows = rows;
                self.raw_loops.clear();
                self.loops = vec![1; self.queue.len()];
                self.index = 0;
                self.pass = 1;
                if self.state != PlayState::Stopped {
                    self.worker_tx.send(WorkerCmd::Stop).ok();
                    self.pending_play = false;
                    self.set_state(PlayState::Stopped);
                }
            }
            EngineCommand::SyncQueueOrder {
                queue,
                loops,
                current_index,
            } => {
                let old_sub_offset = if !self.sources.is_empty() && self.index < self.sources.len()
                {
                    let cur_src = self.sources[self.index];
                    let first = self
                        .sources
                        .iter()
                        .position(|&s| s == cur_src)
                        .unwrap_or(self.index);
                    self.index.saturating_sub(first)
                } else {
                    0
                };
                let (expanded, sources, rows) = expand_queue_with_sources(queue);
                self.queue = expanded;
                self.sources = sources;
                self.playlist_rows = rows;
                self.raw_loops = loops.into_iter().map(|n| n.clamp(1, 99)).collect();
                self.sync_expanded_loops();
                if let Some(raw_idx) = current_index {
                    if let Some(first_exp) = self.sources.iter().position(|&s| s == raw_idx) {
                        let candidate = first_exp + old_sub_offset;
                        self.index = if self.sources.get(candidate).copied() == Some(raw_idx) {
                            candidate
                        } else {
                            first_exp
                        };
                    }
                }
                if self.state != PlayState::Stopped {
                    self.arm_preload();
                    self.emit_loop_pass(false);
                }
            }
            EngineCommand::SetQueueLoops(loops) => {
                self.raw_loops = loops.into_iter().map(|n| n.clamp(1, 99)).collect();
                self.sync_expanded_loops();
                if self.state != PlayState::Stopped {
                    self.arm_preload();
                    self.emit_loop_pass(false);
                }
            }
            EngineCommand::SetTrackLoop { index, loops } => {
                let clamped = loops.clamp(1, 99);
                if self.raw_loops.len() <= index {
                    self.raw_loops.resize(index + 1, 1);
                }
                self.raw_loops[index] = clamped;
                self.sync_expanded_loops();
                if self.state != PlayState::Stopped && self.current_source_index() == index {
                    self.arm_preload();
                    self.emit_loop_pass(true);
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
            WorkerEvt::Opened {
                info,
                source,
                device,
                bit_perfect,
            } => {
                self.emit(EngineEvent::Track(info));
                self.emit(EngineEvent::Format {
                    source,
                    device,
                    bit_perfect,
                });
                if self.pending_play {
                    self.pending_play = false;
                    self.set_state(PlayState::Playing);
                }
                self.emit_loop_pass(false);
            }
            WorkerEvt::Advanced {
                info,
                source,
                device,
                bit_perfect,
                spec_changed,
            } => {
                // The worker crossed the gapless join to the pre-loaded next entry:
                // either another pass of the current track (loop) or the next track.
                let was_looping = self.current_loops() > 1 || self.pass > 1;
                if self.pass < self.current_loops() {
                    self.pass += 1;
                } else if self.index + 1 < self.queue.len() {
                    self.index += 1;
                    self.pass = 1;
                }
                self.emit(EngineEvent::Track(info));
                // A same-spec join keeps the device open, so Format is re-emitted
                // only when the device was actually re-opened for a new spec.
                if spec_changed {
                    self.emit(EngineEvent::Format {
                        source,
                        device,
                        bit_perfect,
                    });
                }
                self.emit_loop_pass(was_looping);
                // Playback continues; arm the following entry for the next join.
                self.arm_preload();
            }
            WorkerEvt::OpenFailed(err) => {
                self.emit(EngineEvent::Error(err));
                self.on_track_failed();
            }
            WorkerEvt::Position(frame) => self.emit(EngineEvent::Position { frame }),
            WorkerEvt::TrackEnded => self.on_track_ended(),
            WorkerEvt::Underrun {
                counted,
                raw,
                suppressed,
            } => {
                self.emit(EngineEvent::Underrun {
                    counted,
                    raw,
                    suppressed,
                });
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
            WorkerEvt::FormatChanged {
                source,
                device,
                bit_perfect,
            } => {
                // A live EQ change re-negotiated the honesty of the path; re-emit
                // Format so the badge flips green↔amber without a track change.
                self.emit(EngineEvent::Format {
                    source,
                    device,
                    bit_perfect,
                });
            }
            WorkerEvt::DeviceOpened {
                device_id,
                device_name,
            } => {
                // A concrete endpoint was (re-)opened; tell the UI where audio plays (A1).
                self.emit(EngineEvent::DeviceOpened {
                    device_id,
                    device_name,
                });
            }
            WorkerEvt::ReloadRequested => {
                // An EQ toggle changed DSD routing (DoP↔PCM), fixed at open. Reload the
                // current track so it re-routes while keeping the current loop pass.
                if self.state == PlayState::Playing {
                    self.reload_current();
                }
            }
            WorkerEvt::Meter { peak, rms } => self.emit(EngineEvent::Meter { peak, rms }),
            WorkerEvt::Error(err) => self.emit(EngineEvent::Error(err)),
        }
    }

    /// Load `index` on pass 1 and arrange to enter `Playing` once it opens.
    fn start_index(&mut self, index: usize) {
        if index >= self.queue.len() {
            self.worker_tx.send(WorkerCmd::Stop).ok();
            self.pending_play = false;
            self.set_state(PlayState::Stopped);
            return;
        }
        self.index = index;
        self.pass = 1;
        self.reload_current();
    }

    /// Load `self.index` keeping `self.pass` intact.
    fn reload_current(&mut self) {
        if self.index >= self.queue.len() {
            return;
        }
        let track = self.queue[self.index].clone();
        self.worker_tx.send(WorkerCmd::Load(track)).ok();
        self.worker_tx.send(WorkerCmd::Resume).ok();
        // Arm the gapless pre-roll with the following entry now, before the worker
        // pumps, so even a very short track has its successor ready at the join.
        self.arm_preload();
        self.pending_play = true;
    }

    /// Arm the worker's gapless pre-roll with the next loop pass of the current track,
    /// or the next entry in the queue, or `None` when the queue ends.
    fn arm_preload(&mut self) {
        let next = if self.pass < self.current_loops() {
            self.queue.get(self.index).cloned()
        } else {
            self.queue.get(self.index + 1).cloned()
        };
        self.worker_tx.send(WorkerCmd::PreloadNext(next)).ok();
    }

    /// Next/Prev movement, stepping through each loop pass (`1/N → … → N/N`)
    /// before moving to the next or previous track in the queue.
    fn skip(&mut self, dir: isize) {
        if self.queue.is_empty() {
            return;
        }
        if dir > 0 {
            if self.pass < self.current_loops() {
                self.pass += 1;
                self.reload_current();
                return;
            }
            let next = self.index + 1;
            if next >= self.queue.len() {
                self.worker_tx.send(WorkerCmd::Stop).ok();
                self.pending_play = false;
                self.set_state(PlayState::Stopped);
                return;
            }
            self.start_index(next);
            return;
        }
        if dir < 0 {
            if self.pass > 1 {
                self.pass = (self.pass - 1).min(self.current_loops()).max(1);
                self.reload_current();
                return;
            }
            if self.index == 0 {
                // Prev at the very first pass restarts the first track.
                self.start_index(0);
                return;
            }
            let prev = self.index - 1;
            self.index = prev;
            self.pass = self.loops.get(prev).copied().unwrap_or(1).max(1);
            self.reload_current();
        }
    }

    /// A track reached its end: replay if loops remain, else advance or stop.
    fn on_track_ended(&mut self) {
        if self.pass < self.current_loops() {
            self.pass += 1;
            self.reload_current();
        } else if self.index + 1 < self.queue.len() {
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
            applog::applog!(
                info,
                CRT_ENG,
                1,
                "state changed",
                P2("from", format!("{:?}", self.state)),
                P2("to", format!("{state:?}"))
            );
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
fn expand_queue_with_sources(refs: Vec<TrackRef>) -> (Vec<TrackRef>, Vec<usize>, Vec<usize>) {
    let mut out = Vec::with_capacity(refs.len());
    let mut sources = Vec::with_capacity(refs.len());
    let mut rows = Vec::with_capacity(refs.len());
    for (src_idx, r) in refs.into_iter().enumerate() {
        rows.push(out.len());
        if r.subtrack.is_none() && is_cue_path(&r.path) {
            match lyra_library::parse_cue(Path::new(&r.path)) {
                Ok(sheet) => {
                    let count = sheet.tracks().count();
                    if count == 0 {
                        out.push(r);
                        sources.push(src_idx);
                    } else {
                        for i in 0..count {
                            out.push(TrackRef {
                                path: r.path.clone(),
                                subtrack: Some(i as u32),
                            });
                            sources.push(src_idx);
                        }
                    }
                }
                Err(_) => {
                    out.push(r);
                    sources.push(src_idx);
                }
            }
        } else {
            out.push(r);
            sources.push(src_idx);
        }
    }
    (out, sources, rows)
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
            loops: Vec::new(),
            sources: Vec::new(),
            raw_loops: Vec::new(),
            index: 0,
            pass: 1,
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
        std::fs::write(
            dir.join("album.cue"),
            concat!(
                "FILE \"album.flac\" WAVE\n",
                "  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n",
                "  TRACK 02 AUDIO\n    INDEX 01 01:00:00\n",
            ),
        )
        .unwrap();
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
            got.iter()
                .any(|e| matches!(e, EngineEvent::State(PlayState::Paused))),
            "device loss must PAUSE: {got:?}"
        );
        assert!(
            !got.iter().any(|e| matches!(e, EngineEvent::Error(_))),
            "device loss must NOT raise a hard error (it would set the UI to stopped): {got:?}"
        );
        assert!(
            !got.iter()
                .any(|e| matches!(e, EngineEvent::State(PlayState::Stopped))),
            "device loss must not STOP (would lose the resume point for case 4): {got:?}"
        );
        assert_eq!(c.state, PlayState::Paused);
        assert!(!c.pending_play);
    }

    #[test]
    fn track_loops_repeat_exact_count_before_advancing() {
        use lyra_core::{PcmSpec, SampleFormat, StreamSpec, TrackInfo};
        let (worker_tx, worker_rx) = unbounded::<WorkerCmd>();
        let (event_tx, event_rx) = unbounded::<EngineEvent>();
        let mut c = Control {
            queue: Vec::new(),
            playlist_rows: Vec::new(),
            loops: Vec::new(),
            sources: Vec::new(),
            raw_loops: Vec::new(),
            index: 0,
            pass: 1,
            state: PlayState::Stopped,
            pending_play: false,
            worker_tx,
            event_tx,
        };
        let a = TrackRef::file("a.flac");
        let b = TrackRef::file("b.flac");
        c.command(EngineCommand::SetQueue(vec![a.clone(), b.clone()]));
        c.command(EngineCommand::SetQueueLoops(vec![3, 1]));
        c.command(EngineCommand::PlayAt(0));
        let _drain: Vec<_> = worker_rx.try_iter().collect();

        let dummy_info = |track: TrackRef| TrackInfo {
            track,
            title: None,
            artist: None,
            album: None,
            duration_frames: None,
            spec: StreamSpec::Pcm(PcmSpec {
                rate: 44_100,
                channels: 2,
                format: SampleFormat::S16,
                bits_valid: 16,
            }),
        };
        let pcm = StreamSpec::Pcm(PcmSpec {
            rate: 44_100,
            channels: 2,
            format: SampleFormat::S16,
            bits_valid: 16,
        });

        // Pass 1 -> 2 (self-loop, preloads `a` again)
        c.worker_event(WorkerEvt::Advanced {
            info: dummy_info(a.clone()),
            source: pcm,
            device: pcm,
            bit_perfect: true,
            spec_changed: false,
        });
        assert_eq!(c.index, 0);
        assert_eq!(c.pass, 2);

        // Pass 2 -> 3 (last pass on `a`, preloads `b` now)
        c.worker_event(WorkerEvt::Advanced {
            info: dummy_info(a.clone()),
            source: pcm,
            device: pcm,
            bit_perfect: true,
            spec_changed: false,
        });
        assert_eq!(c.index, 0);
        assert_eq!(c.pass, 3);
        let cmds: Vec<_> = worker_rx.try_iter().collect();
        assert!(matches!(cmds.last(), Some(WorkerCmd::PreloadNext(Some(t))) if t == &b));

        // Pass 3 -> advances to `b` on pass 1
        c.worker_event(WorkerEvt::Advanced {
            info: dummy_info(b.clone()),
            source: pcm,
            device: pcm,
            bit_perfect: true,
            spec_changed: false,
        });
        assert_eq!(c.index, 1);
        assert_eq!(c.pass, 1);

        let evs: Vec<_> = event_rx.try_iter().collect();
        assert!(evs.iter().any(|e| matches!(
            e,
            EngineEvent::LoopPass {
                index: 0,
                pass: 3,
                total: 3
            }
        )));
        assert!(evs.iter().any(|e| matches!(
            e,
            EngineEvent::LoopPass {
                index: 1,
                pass: 1,
                total: 1
            }
        )));
    }

    #[test]
    fn next_and_prev_step_through_every_loop_pass() {
        let (mut c, _events) = mk();
        let a = TrackRef::file("a.flac");
        let b = TrackRef::file("b.flac");
        c.command(EngineCommand::SetQueue(vec![a, b]));
        c.command(EngineCommand::SetQueueLoops(vec![2, 3]));
        c.command(EngineCommand::PlayAt(0));
        assert_eq!((c.index, c.pass), (0, 1));

        // Next steps pass 1/2 -> 2/2 on track A, then to 1/3 on track B, then 2/3, 3/3, then Stopped.
        c.command(EngineCommand::Next);
        assert_eq!((c.index, c.pass), (0, 2));
        c.command(EngineCommand::Next);
        assert_eq!((c.index, c.pass), (1, 1));
        c.command(EngineCommand::Next);
        assert_eq!((c.index, c.pass), (1, 2));
        c.command(EngineCommand::Next);
        assert_eq!((c.index, c.pass), (1, 3));

        // Prev steps backward through every pass: (1, 3) -> (1, 2) -> (1, 1) -> (0, 2) -> (0, 1) -> (0, 1)
        c.command(EngineCommand::Prev);
        assert_eq!((c.index, c.pass), (1, 2));
        c.command(EngineCommand::Prev);
        assert_eq!((c.index, c.pass), (1, 1));
        c.command(EngineCommand::Prev);
        assert_eq!((c.index, c.pass), (0, 2));
        c.command(EngineCommand::Prev);
        assert_eq!((c.index, c.pass), (0, 1));
        c.command(EngineCommand::Prev);
        assert_eq!((c.index, c.pass), (0, 1));
    }

    #[test]
    fn sync_queue_order_keeps_playback_running_and_remaps_index() {
        let (mut c, events) = mk();
        let a = TrackRef::file("a.flac");
        let b = TrackRef::file("b.flac");
        let d = TrackRef::file("d.flac");
        c.command(EngineCommand::SetQueue(vec![
            a.clone(),
            b.clone(),
            d.clone(),
        ]));
        c.command(EngineCommand::SetQueueLoops(vec![1, 3, 1]));
        c.command(EngineCommand::PlayAt(1)); // Playing b (loop 3)
        c.state = PlayState::Playing;
        c.pending_play = false;
        let _drain: Vec<_> = events.try_iter().collect();

        // Reorder to [d, a, b] -> b moves from index 1 to index 2 without stopping audio
        c.command(EngineCommand::SyncQueueOrder {
            queue: vec![d, a, b],
            loops: vec![1, 1, 3],
            current_index: Some(2),
        });
        assert_eq!(c.index, 2);
        assert_eq!(c.pass, 1);
        assert_eq!(c.loops, [1, 1, 3]);
        assert_ne!(c.state, PlayState::Stopped);
        let evs: Vec<_> = events.try_iter().collect();
        assert!(!evs
            .iter()
            .any(|e| matches!(e, EngineEvent::State(PlayState::Stopped))));
        assert!(evs.iter().any(|e| matches!(
            e,
            EngineEvent::LoopPass {
                index: 2,
                pass: 1,
                total: 3
            }
        )));
    }
}
