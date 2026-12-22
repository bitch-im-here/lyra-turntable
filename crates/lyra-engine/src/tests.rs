//! In-crate transport/queue/clock/gapless tests driven by fake decoders and a fake
//! sink.
//!
//! No real audio is rendered and no device is opened (the sound rule): the engine's
//! transport is exercised against an in-memory [`PatternDecoder`]/[`MockSource`] and
//! [`MockSink`] injected through [`Engine::with_factories`]. The sink consumes
//! instantly, so `frames_played` tracks pushed frames and a finite decoder reaches
//! end-of-track deterministically; an "endless" decoder keeps a track playing for
//! navigation and seek tests. A recording sink captures the exact device bytes so
//! the gapless join can be proven byte-for-byte without hardware.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crossbeam_channel::{Receiver, RecvTimeoutError};
use lyra_core::{
    Decoder, EngineCommand, EngineEvent, LyraError, PcmSpec, PlayState, Result, SampleFormat,
    StreamSpec, TagMap, TrackInfo, TrackRef,
};

use crate::engine::Engine;
use crate::handle::EngineHandle;
use crate::sink::AudioSink;
use crate::source::{Delivery, Opened, Resolved, Source};

const SPEC: PcmSpec = PcmSpec {
    rate: 48_000,
    channels: 2,
    bits_valid: 16,
    format: SampleFormat::S16,
};
const SPEC_96: PcmSpec = PcmSpec {
    rate: 96_000,
    channels: 2,
    bits_valid: 16,
    format: SampleFormat::S16,
};
const TEST_PREROLL: Duration = Duration::from_secs(5);

// --- Fakes -----------------------------------------------------------------

/// A decoder whose every byte of frame `f` equals `f & 0xFF`, so a concatenation of
/// carved ranges can be checked byte-for-byte and a seek is content-deterministic.
struct PatternDecoder {
    spec: StreamSpec,
    total: Option<u64>,
    pos: u64,
    chunk: u64,
    tags: TagMap,
}

impl PatternDecoder {
    fn new(spec: PcmSpec, total: Option<u64>, pos: u64) -> Self {
        let mut tags = TagMap::new();
        tags.insert("TITLE", "Mock Title");
        tags.insert("ARTIST", "Mock Artist");
        Self {
            spec: StreamSpec::Pcm(spec),
            total,
            pos,
            chunk: 4096,
            tags,
        }
    }
}

impl Decoder for PatternDecoder {
    fn spec(&self) -> StreamSpec {
        self.spec
    }
    fn total_frames(&self) -> Option<u64> {
        self.total
    }
    fn seek(&mut self, frame: u64) -> Result<u64> {
        if let Some(total) = self.total {
            if frame > total {
                return Err(LyraError::SeekOutOfRange(frame));
            }
        }
        self.pos = frame;
        Ok(frame)
    }
    fn read(&mut self, out: &mut Vec<u8>) -> Result<usize> {
        let n = match self.total {
            Some(total) => {
                if self.pos >= total {
                    return Ok(0);
                }
                self.chunk.min(total - self.pos)
            }
            None => self.chunk,
        };
        let bpf = match self.spec {
            StreamSpec::Pcm(p) => p.bytes_per_frame(),
            StreamSpec::Dsd(_) => 1,
        };
        for f in self.pos..self.pos + n {
            let byte = (f & 0xFF) as u8;
            for _ in 0..bpf {
                out.push(byte);
            }
        }
        self.pos += n;
        Ok(n as usize)
    }
    fn tags(&self) -> &TagMap {
        &self.tags
    }
}

/// The expected pattern bytes for frames `[start, end)` at `spec`.
fn pattern_bytes(spec: PcmSpec, start: u64, end: u64) -> Vec<u8> {
    let bpf = spec.bytes_per_frame();
    let mut out = Vec::with_capacity(((end - start) as usize) * bpf);
    for f in start..end {
        let byte = (f & 0xFF) as u8;
        for _ in 0..bpf {
            out.push(byte);
        }
    }
    out
}

/// How a single [`TrackRef`] resolves in the fake source.
#[derive(Clone)]
struct TrackSpec {
    image_key: String,
    image_total: Option<u64>,
    virtual_start: u64,
    virtual_end: Option<u64>,
    spec: PcmSpec,
}

/// A fake [`Source`] over a table of [`TrackSpec`]s keyed by [`TrackRef`], counting
/// decoder opens so the "reuse one decoder across adjacent virtual tracks" property
/// can be asserted.
struct MockSource {
    table: HashMap<TrackRef, TrackSpec>,
    default_total: Option<u64>,
    opens: Arc<AtomicUsize>,
}

impl MockSource {
    fn spec_for(&self, track: &TrackRef) -> TrackSpec {
        self.table.get(track).cloned().unwrap_or(TrackSpec {
            image_key: track.path.clone(),
            image_total: self.default_total,
            virtual_start: 0,
            virtual_end: self.default_total,
            spec: SPEC,
        })
    }
}

impl Source for MockSource {
    fn resolve(&mut self, track: &TrackRef) -> Result<Resolved> {
        let ts = self.spec_for(track);
        let source_spec = StreamSpec::Pcm(ts.spec);
        let info = TrackInfo {
            track: track.clone(),
            title: Some("Mock Title".into()),
            artist: Some("Mock Artist".into()),
            album: None,
            duration_frames: ts.virtual_end.map(|e| e - ts.virtual_start),
            spec: source_spec,
        };
        Ok(Resolved {
            image_key: ts.image_key,
            virtual_start: ts.virtual_start,
            virtual_end: ts.virtual_end,
            source_spec,
            device_spec: source_spec,
            processed: false,
            info,
        })
    }

    fn open(&mut self, track: &TrackRef, resolved: &Resolved) -> Result<Opened> {
        self.opens.fetch_add(1, Ordering::Relaxed);
        let spec = match resolved.source_spec {
            StreamSpec::Pcm(p) => p,
            StreamSpec::Dsd(_) => SPEC,
        };
        // The decoder spans the whole image (so reuse across virtual tracks reads
        // past the first track's end); it begins at the virtual start.
        let image_total = self.spec_for(track).image_total;
        let decoder = Box::new(PatternDecoder::new(
            spec,
            image_total,
            resolved.virtual_start,
        ));
        Ok(Opened {
            decoder,
            delivery: Delivery::Pcm,
            produced_pcm: Some(spec),
        })
    }
}

/// Depth of the fake device ring, in frames.
const MOCK_RING_FRAMES: u64 = 16_384;

/// A fake device that models a bounded ring drained at the sample rate: `push`
/// applies back-pressure when the ring is full and `frames_played` advances with
/// wall-clock time (never past what was pushed). This keeps a track playing long
/// enough to seek, and exercises the worker's real back-pressure path. Optionally
/// records the exact device bytes for the gapless byte-equality proof.
struct MockSink {
    spec: StreamSpec,
    bpf: usize,
    rate: u64,
    start: Instant,
    pushed: Arc<AtomicU64>,
    recorder: Option<Arc<Mutex<Vec<u8>>>>,
}

impl MockSink {
    fn played_now(&self) -> u64 {
        let by_time = (self.start.elapsed().as_secs_f64() * self.rate as f64) as u64;
        by_time.min(self.pushed.load(Ordering::Relaxed))
    }
}

impl AudioSink for MockSink {
    fn negotiated(&self) -> StreamSpec {
        self.spec
    }
    fn is_bit_perfect(&self) -> bool {
        true
    }
    fn push(&mut self, bytes: &[u8]) -> usize {
        let played = self.played_now();
        let pushed = self.pushed.load(Ordering::Relaxed);
        let in_ring = pushed.saturating_sub(played);
        let space = MOCK_RING_FRAMES.saturating_sub(in_ring);
        let offered = (bytes.len() / self.bpf) as u64;
        let accept = offered.min(space);
        let accept_bytes = accept as usize * self.bpf;
        if let Some(rec) = &self.recorder {
            rec.lock()
                .unwrap()
                .extend_from_slice(&bytes[..accept_bytes]);
        }
        self.pushed.fetch_add(accept, Ordering::Relaxed);
        accept_bytes
    }
    fn flush(&mut self) {
        // Model the ring emptying: collapse `pushed` onto what has already played
        // so nothing stale remains buffered. `frames_played` (wall-clock capped by
        // `pushed`) does not rewind.
        let played = self.played_now();
        self.pushed.store(played, Ordering::Relaxed);
    }
    fn frames_played(&self) -> u64 {
        self.played_now()
    }
    fn underruns(&self) -> u64 {
        0
    }
    fn device_lost(&self) -> bool {
        false
    }
}

/// Capacity of the test-controlled ring, in frames.
const RING_CAP_FRAMES: u64 = 16_384;

/// A device ring under explicit test control: pushed bytes sit buffered until the
/// test [`consume`](RingState::consume)s them (moving them into the played record),
/// and [`flush`](RingState::flush) drops whatever is still buffered *without*
/// advancing `frames_played`. This models the real device/ring boundary that the
/// offline sink cannot, so a seek's stale pre-seek tail is observable — the B1
/// regression.
struct RingState {
    bpf: usize,
    /// Pushed-but-unconsumed device bytes, FIFO (the ring contents).
    buffer: Mutex<Vec<u8>>,
    /// Bytes the device has "consumed" (played), in order.
    played: Mutex<Vec<u8>>,
    /// Frames consumed so far (== `frames_played`).
    played_frames: AtomicU64,
}

impl RingState {
    fn new(bpf: usize) -> Self {
        Self {
            bpf,
            buffer: Mutex::new(Vec::new()),
            played: Mutex::new(Vec::new()),
            played_frames: AtomicU64::new(0),
        }
    }
    fn buffered_frames(&self) -> u64 {
        (self.buffer.lock().unwrap().len() / self.bpf) as u64
    }
    /// Push up to the ring's free space; return bytes accepted (back-pressure).
    fn push(&self, bytes: &[u8]) -> usize {
        let mut buf = self.buffer.lock().unwrap();
        let in_ring = (buf.len() / self.bpf) as u64;
        let space = RING_CAP_FRAMES.saturating_sub(in_ring);
        let offered = (bytes.len() / self.bpf) as u64;
        let accept = offered.min(space) as usize * self.bpf;
        buf.extend_from_slice(&bytes[..accept]);
        accept
    }
    /// Move up to `frames` from the front of the ring into the played record.
    fn consume(&self, frames: u64) {
        let mut buf = self.buffer.lock().unwrap();
        let avail = (buf.len() / self.bpf) as u64;
        let take = frames.min(avail) as usize * self.bpf;
        let drained: Vec<u8> = buf.drain(..take).collect();
        drop(buf);
        self.played.lock().unwrap().extend_from_slice(&drained);
        self.played_frames
            .fetch_add((take / self.bpf) as u64, Ordering::Relaxed);
    }
    /// Drop the buffered tail; `frames_played` is unchanged (the B1 contract:
    /// discarded bytes were never played, so they were never counted).
    fn flush(&self) {
        self.buffer.lock().unwrap().clear();
    }
    fn played_record(&self) -> Vec<u8> {
        self.played.lock().unwrap().clone()
    }
}

/// An [`AudioSink`] over a shared [`RingState`], counting `flush` calls so a test
/// can assert seek/stop/set-queue flush and pause does not.
struct RingSink {
    spec: StreamSpec,
    state: Arc<RingState>,
    flush_count: Arc<AtomicUsize>,
}

impl AudioSink for RingSink {
    fn negotiated(&self) -> StreamSpec {
        self.spec
    }
    fn is_bit_perfect(&self) -> bool {
        true
    }
    fn push(&mut self, bytes: &[u8]) -> usize {
        self.state.push(bytes)
    }
    fn flush(&mut self) {
        self.flush_count.fetch_add(1, Ordering::Relaxed);
        self.state.flush();
    }
    fn frames_played(&self) -> u64 {
        self.state.played_frames.load(Ordering::Relaxed)
    }
    fn underruns(&self) -> u64 {
        0
    }
    fn device_lost(&self) -> bool {
        false
    }
}

/// Build an engine over a single-track endless [`MockSource`] and a test-controlled
/// [`RingSink`], returning the shared ring state and flush counter.
fn ring_engine() -> (
    Arc<RingState>,
    Arc<AtomicUsize>,
    EngineHandle,
    Receiver<EngineEvent>,
) {
    let opens = Arc::new(AtomicUsize::new(0));
    let source: Box<dyn Source> = Box::new(MockSource {
        table: HashMap::new(),
        default_total: None,
        opens,
    });

    let state = Arc::new(RingState::new(SPEC.bytes_per_frame()));
    let flush_count = Arc::new(AtomicUsize::new(0));
    let state_c = state.clone();
    let flush_c = flush_count.clone();
    let sink = Box::new(move |spec: &StreamSpec| -> Result<Box<dyn AudioSink>> {
        Ok(Box::new(RingSink {
            spec: *spec,
            state: state_c.clone(),
            flush_count: flush_c.clone(),
        }))
    });

    let (engine, rx) = Engine::with_factories(source, sink, TEST_PREROLL);
    (state, flush_count, engine, rx)
}

/// Spin until `cond` holds or the timeout elapses; returns the final value.
fn wait_until(timeout: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if cond() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    cond()
}

/// Builder for an engine over fakes, capturing the open counts and recorded bytes.
struct Harness {
    opens: Arc<AtomicUsize>,
    sink_opens: Arc<AtomicUsize>,
    recorder: Arc<Mutex<Vec<u8>>>,
}

impl Harness {
    fn build(
        table: HashMap<TrackRef, TrackSpec>,
        default_total: Option<u64>,
        record: bool,
    ) -> (Self, EngineHandle, Receiver<EngineEvent>) {
        let opens = Arc::new(AtomicUsize::new(0));
        let sink_opens = Arc::new(AtomicUsize::new(0));
        let recorder = Arc::new(Mutex::new(Vec::new()));

        let source: Box<dyn Source> = Box::new(MockSource {
            table,
            default_total,
            opens: opens.clone(),
        });

        let sink_opens_c = sink_opens.clone();
        let recorder_c = recorder.clone();
        let sink = Box::new(move |spec: &StreamSpec| -> Result<Box<dyn AudioSink>> {
            sink_opens_c.fetch_add(1, Ordering::Relaxed);
            let (bpf, rate) = match spec {
                StreamSpec::Pcm(p) => (p.bytes_per_frame(), u64::from(p.rate)),
                StreamSpec::Dsd(_) => (1, 1),
            };
            Ok(Box::new(MockSink {
                spec: *spec,
                bpf,
                rate,
                start: Instant::now(),
                pushed: Arc::new(AtomicU64::new(0)),
                recorder: if record {
                    Some(recorder_c.clone())
                } else {
                    None
                },
            }))
        });

        let (engine, rx) = Engine::with_factories(source, sink, TEST_PREROLL);
        (
            Self {
                opens,
                sink_opens,
                recorder,
            },
            engine,
            rx,
        )
    }
}

/// Build an engine whose every track decodes `total` frames (`None` = endless).
fn fake_engine(total: Option<u64>) -> (EngineHandle, Receiver<EngineEvent>) {
    let (_h, engine, rx) = Harness::build(HashMap::new(), total, false);
    (engine, rx)
}

fn tref(path: &str, sub: Option<u32>) -> TrackRef {
    TrackRef {
        path: path.into(),
        subtrack: sub,
    }
}

fn queue(paths: &[&str]) -> EngineCommand {
    EngineCommand::SetQueue(paths.iter().map(|p| TrackRef::file(*p)).collect())
}

/// Drain events until `stop` returns true or the timeout elapses.
fn collect_until(
    rx: &Receiver<EngineEvent>,
    timeout: Duration,
    stop: impl Fn(&EngineEvent) -> bool,
) -> Vec<EngineEvent> {
    let deadline = Instant::now() + timeout;
    let mut out = Vec::new();
    loop {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        match rx.recv_timeout((deadline - now).min(Duration::from_millis(100))) {
            Ok(ev) => {
                let done = stop(&ev);
                out.push(ev);
                if done {
                    break;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    out
}

/// Events with the position reports filtered out (they vary with timing).
fn without_positions(events: &[EngineEvent]) -> Vec<&EngineEvent> {
    events
        .iter()
        .filter(|e| !matches!(e, EngineEvent::Position { .. }))
        .collect()
}

fn states(events: &[EngineEvent]) -> Vec<PlayState> {
    events
        .iter()
        .filter_map(|e| match e {
            EngineEvent::State(s) => Some(*s),
            _ => None,
        })
        .collect()
}

fn track_paths(events: &[EngineEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(|e| match e {
            EngineEvent::Track(info) => Some(info.track.path.clone()),
            _ => None,
        })
        .collect()
}

// --- Transport tests -------------------------------------------------------

#[test]
fn play_single_track_runs_to_stopped() {
    let (engine, rx) = fake_engine(Some(4096));
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);

    let events = collect_until(&rx, Duration::from_secs(2), |e| {
        matches!(e, EngineEvent::State(PlayState::Stopped))
    });

    let seq = without_positions(&events);
    assert!(matches!(seq[0], EngineEvent::Track(_)), "first: {seq:?}");
    assert!(
        matches!(seq[1], EngineEvent::Format { .. }),
        "second: {seq:?}"
    );
    assert!(
        matches!(seq[2], EngineEvent::State(PlayState::Playing)),
        "third: {seq:?}"
    );
    assert_eq!(
        states(&events),
        vec![PlayState::Playing, PlayState::Stopped]
    );
    assert_eq!(track_paths(&events), vec!["a.flac"]);
    assert!(
        events
            .iter()
            .any(|e| matches!(e, EngineEvent::Position { frame } if *frame == 4096)),
        "expected a final position of 4096: {events:?}"
    );

    engine.shutdown();
}

#[test]
fn format_event_reports_bit_perfect_pcm() {
    let (engine, rx) = fake_engine(None);
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);

    let events = collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::Format { .. })
    });
    let format = events.iter().find_map(|e| match e {
        EngineEvent::Format {
            source,
            device,
            bit_perfect,
        } => Some((*source, *device, *bit_perfect)),
        _ => None,
    });
    let (source, device, bit_perfect) = format.expect("a Format event");
    assert_eq!(source, StreamSpec::Pcm(SPEC));
    assert_eq!(device, StreamSpec::Pcm(SPEC));
    assert!(
        bit_perfect,
        "exclusive PCM with no processing is bit-perfect"
    );

    engine.shutdown();
}

#[test]
fn pause_keeps_loaded_then_resumes() {
    let (engine, rx) = fake_engine(None);
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });

    engine.send(EngineCommand::Pause);
    let paused = collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Paused))
    });
    assert!(paused
        .iter()
        .any(|e| matches!(e, EngineEvent::State(PlayState::Paused))));

    engine.send(EngineCommand::Play);
    let resumed = collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });
    assert!(resumed
        .iter()
        .any(|e| matches!(e, EngineEvent::State(PlayState::Playing))));

    engine.shutdown();
}

#[test]
fn editing_paused_queue_keeps_track_and_changes_next() {
    let (engine, rx) = fake_engine(None);
    engine.send(queue(&["a", "b", "c"]));
    engine.send(EngineCommand::Play);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });
    engine.send(EngineCommand::Pause);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Paused))
    });
    engine.send(EngineCommand::UpdateQueue(vec![
        TrackRef::file("d"),
        TrackRef::file("a"),
        TrackRef::file("c"),
    ]));
    engine.send(EngineCommand::Play);
    let resumed = collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });
    assert!(track_paths(&resumed).is_empty());
    assert!(!resumed
        .iter()
        .any(|e| matches!(e, EngineEvent::State(PlayState::Stopped))));
    engine.send(EngineCommand::Next);
    let next = collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::Track(_))
    });
    assert_eq!(track_paths(&next), vec!["c"]);
    engine.send(EngineCommand::UpdateQueue(Vec::new()));
    let end = collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Stopped))
    });
    assert!(end
        .iter()
        .any(|e| matches!(e, EngineEvent::State(PlayState::Stopped))));
    engine.shutdown();
}

#[test]
fn queue_navigation_moves_and_stops_at_end() {
    let (engine, rx) = fake_engine(None);
    engine.send(queue(&["a.flac", "b.flac", "c.flac"]));
    engine.send(EngineCommand::PlayAt(1));

    let to_b = collect_until(
        &rx,
        Duration::from_secs(1),
        |e| matches!(e, EngineEvent::Track(info) if info.track.path == "b.flac"),
    );
    assert_eq!(track_paths(&to_b), vec!["b.flac"]);

    engine.send(EngineCommand::Next);
    let to_c = collect_until(
        &rx,
        Duration::from_secs(1),
        |e| matches!(e, EngineEvent::Track(info) if info.track.path == "c.flac"),
    );
    assert_eq!(
        track_paths(&to_c).last().map(String::as_str),
        Some("c.flac")
    );

    engine.send(EngineCommand::Next); // past the end
    let stopped = collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Stopped))
    });
    assert!(stopped
        .iter()
        .any(|e| matches!(e, EngineEvent::State(PlayState::Stopped))));

    engine.shutdown();
}

#[test]
fn prev_restarts_first_track() {
    let (engine, rx) = fake_engine(None);
    engine.send(queue(&["a.flac", "b.flac"]));
    engine.send(EngineCommand::Play);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });

    engine.send(EngineCommand::Prev);
    let reload = collect_until(
        &rx,
        Duration::from_secs(1),
        |e| matches!(e, EngineEvent::Track(info) if info.track.path == "a.flac"),
    );
    assert!(reload
        .iter()
        .any(|e| matches!(e, EngineEvent::Track(info) if info.track.path == "a.flac")));

    engine.shutdown();
}

#[test]
fn natural_end_of_queue_reaches_stopped() {
    let (engine, rx) = fake_engine(Some(4096));
    engine.send(queue(&["a.flac", "b.flac"]));
    engine.send(EngineCommand::Play);

    let events = collect_until(&rx, Duration::from_secs(3), |e| {
        matches!(e, EngineEvent::State(PlayState::Stopped))
    });

    assert_eq!(track_paths(&events), vec!["a.flac", "b.flac"]);
    // One Playing at the start, one Stopped at the very end — no churn between.
    assert_eq!(
        states(&events),
        vec![PlayState::Playing, PlayState::Stopped]
    );

    engine.shutdown();
}

#[test]
fn seek_reports_target_frame() {
    let (engine, rx) = fake_engine(None);
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });

    engine.send(EngineCommand::Seek(500_000));
    let seeked = collect_until(
        &rx,
        Duration::from_secs(1),
        |e| matches!(e, EngineEvent::Position { frame } if *frame == 500_000),
    );
    assert!(
        seeked
            .iter()
            .any(|e| matches!(e, EngineEvent::Position { frame } if *frame == 500_000)),
        "expected a position at the seek target: {seeked:?}"
    );

    engine.shutdown();
}

#[test]
fn set_queue_while_playing_stops() {
    let (engine, rx) = fake_engine(None);
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });

    engine.send(queue(&["x.flac", "y.flac"]));
    let stopped = collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Stopped))
    });
    assert!(stopped
        .iter()
        .any(|e| matches!(e, EngineEvent::State(PlayState::Stopped))));

    engine.shutdown();
}

#[test]
fn play_at_out_of_range_errors_without_panic() {
    let (engine, rx) = fake_engine(None);
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::PlayAt(9));

    let events = collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::Error(_))
    });
    assert!(events.iter().any(|e| matches!(e, EngineEvent::Error(_))));

    engine.shutdown();
}

#[test]
fn command_storm_does_not_deadlock_or_panic() {
    let (engine, rx) = fake_engine(None);
    engine.send(queue(&["a.flac", "b.flac", "c.flac"]));

    let mut lcg: u64 = 0x1234_5678;
    for _ in 0..200 {
        lcg = lcg
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let cmd = match (lcg >> 33) % 8 {
            0 => EngineCommand::Play,
            1 => EngineCommand::Pause,
            2 => EngineCommand::Stop,
            3 => EngineCommand::Next,
            4 => EngineCommand::Prev,
            5 => EngineCommand::Seek((lcg >> 10) % 1_000_000),
            6 => EngineCommand::PlayAt(((lcg >> 5) % 4) as usize),
            _ => queue(&["a.flac", "b.flac", "c.flac"]),
        };
        engine.send(cmd);
    }

    engine.send(EngineCommand::Stop);
    let _ = collect_until(&rx, Duration::from_millis(500), |_| false);
    engine.shutdown();
}

// --- Gapless / cue / seek-window tests -------------------------------------

/// A 5-track queue of same-spec tracks: the recorded device bytes equal the
/// byte-for-byte concatenation of each track's frames — no gap, no duplication at
/// any join (P3.3).
#[test]
fn gapless_same_spec_join_is_byte_exact() {
    let lens: [u64; 5] = [3000, 5000, 2048, 4096, 1500];
    let paths = ["t1", "t2", "t3", "t4", "t5"];
    let mut table = HashMap::new();
    let mut expected = Vec::new();
    for (p, &len) in paths.iter().zip(lens.iter()) {
        table.insert(
            tref(p, None),
            TrackSpec {
                image_key: (*p).into(),
                image_total: Some(len),
                virtual_start: 0,
                virtual_end: Some(len),
                spec: SPEC,
            },
        );
        expected.extend_from_slice(&pattern_bytes(SPEC, 0, len));
    }

    let (h, engine, rx) = Harness::build(table, None, true);
    engine.send(EngineCommand::SetQueue(
        paths.iter().map(|p| tref(p, None)).collect(),
    ));
    engine.send(EngineCommand::Play);

    let events = collect_until(&rx, Duration::from_secs(5), |e| {
        matches!(e, EngineEvent::State(PlayState::Stopped))
    });
    assert_eq!(track_paths(&events), paths, "each track announced in order");

    let recorded = h.recorder.lock().unwrap().clone();
    assert_eq!(
        recorded.len(),
        expected.len(),
        "recorded byte count must equal the concatenation (no gap/dup)"
    );
    assert!(
        recorded == expected,
        "recorded device bytes must equal the unsplit concatenation"
    );
    // The device opened exactly once — all five tracks shared one ring.
    assert_eq!(
        h.sink_opens.load(Ordering::Relaxed),
        1,
        "same spec reuses one device"
    );

    engine.shutdown();
}

/// A spec change between tracks drains the ring, re-opens the device, and emits a
/// new Format (P3.3).
#[test]
fn spec_change_drains_and_reopens_device() {
    let mut table = HashMap::new();
    table.insert(
        tref("a", None),
        TrackSpec {
            image_key: "a".into(),
            image_total: Some(2000),
            virtual_start: 0,
            virtual_end: Some(2000),
            spec: SPEC,
        },
    );
    table.insert(
        tref("b", None),
        TrackSpec {
            image_key: "b".into(),
            image_total: Some(2000),
            virtual_start: 0,
            virtual_end: Some(2000),
            spec: SPEC_96,
        },
    );

    let (h, engine, rx) = Harness::build(table, None, false);
    engine.send(EngineCommand::SetQueue(vec![
        tref("a", None),
        tref("b", None),
    ]));
    engine.send(EngineCommand::Play);

    let events = collect_until(&rx, Duration::from_secs(5), |e| {
        matches!(e, EngineEvent::State(PlayState::Stopped))
    });

    // Two Format events: 48 kHz then 96 kHz; the device re-opened for the change.
    let formats: Vec<StreamSpec> = events
        .iter()
        .filter_map(|e| match e {
            EngineEvent::Format { device, .. } => Some(*device),
            _ => None,
        })
        .collect();
    assert_eq!(
        formats,
        vec![StreamSpec::Pcm(SPEC), StreamSpec::Pcm(SPEC_96)],
        "{events:?}"
    );
    assert_eq!(
        h.sink_opens.load(Ordering::Relaxed),
        2,
        "spec change re-opens the device"
    );
    assert_eq!(track_paths(&events), vec!["a", "b"]);

    engine.shutdown();
}

/// Adjacent virtual tracks of one cue image play gaplessly on a single decoder (no
/// re-open), and the recorded bytes equal the whole image (P3.4).
#[test]
fn cue_adjacent_virtual_tracks_reuse_one_decoder() {
    let image_total = 7000u64;
    let boundary = 3000u64;
    let mut table = HashMap::new();
    table.insert(
        tref("album.cue", Some(0)),
        TrackSpec {
            image_key: "img".into(),
            image_total: Some(image_total),
            virtual_start: 0,
            virtual_end: Some(boundary),
            spec: SPEC,
        },
    );
    table.insert(
        tref("album.cue", Some(1)),
        TrackSpec {
            image_key: "img".into(),
            image_total: Some(image_total),
            virtual_start: boundary,
            virtual_end: Some(image_total),
            spec: SPEC,
        },
    );

    let (h, engine, rx) = Harness::build(table, None, true);
    engine.send(EngineCommand::SetQueue(vec![
        tref("album.cue", Some(0)),
        tref("album.cue", Some(1)),
    ]));
    engine.send(EngineCommand::Play);

    let events = collect_until(&rx, Duration::from_secs(5), |e| {
        matches!(e, EngineEvent::State(PlayState::Stopped))
    });

    let recorded = h.recorder.lock().unwrap().clone();
    let whole = pattern_bytes(SPEC, 0, image_total);
    assert_eq!(
        recorded.len(),
        whole.len(),
        "cue playback length == whole image"
    );
    assert!(
        recorded == whole,
        "cue-image playback must equal the unsplit whole image"
    );
    // Only one decoder was opened for the whole image; the second virtual track
    // reused it across the join.
    assert_eq!(
        h.opens.load(Ordering::Relaxed),
        1,
        "adjacent virtual tracks reuse one decoder"
    );
    assert_eq!(
        h.sink_opens.load(Ordering::Relaxed),
        1,
        "one device for the whole image"
    );
    assert_eq!(
        track_paths(&events).len(),
        2,
        "both virtual tracks announced"
    );

    engine.shutdown();
}

/// A seek inside a virtual track clamps to the window and reports a position
/// relative to the virtual-track start (P3.4).
#[test]
fn seek_within_virtual_track_clamps_and_reports_relative() {
    // A long window (6.25 s at 48 kHz) so playback does not end before the seeks;
    // the track is carved out of an endless image.
    let vstart = 2_000u64;
    let vend = 302_000u64; // virtual length 300_000
    let mut table = HashMap::new();
    table.insert(
        tref("album.cue", Some(0)),
        TrackSpec {
            image_key: "img".into(),
            image_total: None,
            virtual_start: vstart,
            virtual_end: Some(vend),
            spec: SPEC,
        },
    );

    let (_h, engine, rx) = Harness::build(table, None, false);
    engine.send(EngineCommand::SetQueue(vec![tref("album.cue", Some(0))]));
    engine.send(EngineCommand::Play);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });

    // A seek inside the window reports the relative frame.
    engine.send(EngineCommand::Seek(1_000));
    let within = collect_until(
        &rx,
        Duration::from_secs(1),
        |e| matches!(e, EngineEvent::Position { frame } if *frame == 1_000),
    );
    assert!(
        within
            .iter()
            .any(|e| matches!(e, EngineEvent::Position { frame } if *frame == 1_000)),
        "seek inside the window reports the relative frame: {within:?}"
    );

    // A seek past the end clamps to length-1 (299_999), still relative.
    engine.send(EngineCommand::Seek(400_000));
    let clamped = collect_until(
        &rx,
        Duration::from_secs(1),
        |e| matches!(e, EngineEvent::Position { frame } if *frame == 299_999),
    );
    assert!(
        clamped
            .iter()
            .any(|e| matches!(e, EngineEvent::Position { frame } if *frame == 299_999)),
        "seek past the end clamps to the last frame of the window: {clamped:?}"
    );

    engine.shutdown();
}

// --- B1: flush the pre-seek/pre-stop tail -----------------------------------

/// B1 regression: a seek drops the pre-seek tail still buffered in the device ring
/// and the post-seek audio follows with no stale prefix. With a ring that only
/// plays bytes when the test consumes them, the pre-seek tail is observable; before
/// the worker flushed the sink on seek this tail would play before the landed
/// audio (invisible to the offline sink, audible on a real device).
#[test]
fn seek_flushes_pre_seek_tail_from_ring() {
    let bpf = SPEC.bytes_per_frame();
    let (state, flush_count, engine, rx) = ring_engine();
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });

    // The worker fills the ring (nothing consumed yet); consume the first 1000
    // frames so they count as played. The rest of the ring is the pre-seek tail.
    assert!(
        wait_until(Duration::from_secs(1), || state.buffered_frames() >= 1000),
        "worker should fill the ring"
    );
    state.consume(1000);
    assert!(
        wait_until(Duration::from_secs(1), || state.buffered_frames() > 0),
        "a pre-seek tail must be buffered for this test to mean anything"
    );

    // Seek well past the buffered tail.
    engine.send(EngineCommand::Seek(500_000));
    collect_until(
        &rx,
        Duration::from_secs(1),
        |e| matches!(e, EngineEvent::Position { frame } if *frame == 500_000),
    );

    // The seek flushed the ring (pre-seek tail dropped, never played).
    assert!(
        flush_count.load(Ordering::Relaxed) >= 1,
        "seek must flush the sink"
    );

    // The worker refills from the seek target; consume and check the played stream
    // jumps from the 1000 pre-seek frames straight to frame 500_000 — none of the
    // dropped tail (which began at frame 1000) is in between.
    assert!(
        wait_until(Duration::from_secs(1), || state.buffered_frames() >= 1000),
        "worker should refill from the seek target"
    );
    state.consume(1000);
    let played = state.played_record();
    assert_eq!(
        &played[..1000 * bpf],
        &pattern_bytes(SPEC, 0, 1000)[..],
        "the first 1000 played frames are the pre-seek region"
    );
    let post = &played[1000 * bpf..];
    assert!(!post.is_empty(), "post-seek bytes were consumed");
    assert_eq!(
        post[0],
        (500_000u64 & 0xFF) as u8,
        "post-seek bytes follow with no stale pre-seek tail (B1)"
    );
    // The dropped tail began at frame 1000, whose pattern byte differs — prove it
    // is absent at the join.
    assert_ne!(
        post[0],
        (1000u64 & 0xFF) as u8,
        "the stale tail (frame 1000) must not play"
    );

    engine.shutdown();
}

/// B1: Stop and SetQueue-while-playing flush the ring (device stays open), but
/// Pause does not — pause keeps the buffered audio so resume is seamless.
#[test]
fn stop_and_set_queue_flush_but_pause_does_not() {
    let (state, flush_count, engine, rx) = ring_engine();
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });
    assert!(
        wait_until(Duration::from_secs(1), || state.buffered_frames() > 0),
        "worker should buffer audio"
    );

    // Pause must NOT flush (resume stays seamless).
    engine.send(EngineCommand::Pause);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Paused))
    });
    assert_eq!(
        flush_count.load(Ordering::Relaxed),
        0,
        "pause must not flush"
    );

    // Resume, then Stop must flush (device stays open).
    engine.send(EngineCommand::Play);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });
    engine.send(EngineCommand::Stop);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Stopped))
    });
    // The worker handles Stop asynchronously (control emits Stopped first), so
    // wait for the flush to land on the worker thread.
    assert!(
        wait_until(Duration::from_secs(1), || flush_count
            .load(Ordering::Relaxed)
            >= 1),
        "stop must flush the ring"
    );
    let after_stop = flush_count.load(Ordering::Relaxed);

    // Play again, then SetQueue while playing must flush (it routes through Stop).
    engine.send(EngineCommand::Play);
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });
    assert!(
        wait_until(Duration::from_secs(1), || state.buffered_frames() > 0),
        "worker should buffer audio again"
    );
    engine.send(queue(&["x.flac", "y.flac"]));
    collect_until(&rx, Duration::from_secs(1), |e| {
        matches!(e, EngineEvent::State(PlayState::Stopped))
    });
    assert!(
        wait_until(Duration::from_secs(1), || flush_count
            .load(Ordering::Relaxed)
            > after_stop),
        "set-queue while playing must flush"
    );

    engine.shutdown();
}

// --- DSD→PCM feed rate (P8): the ring must never starve ----------------------

/// The device format the DSD→PCM path produces: 176.4 kHz, 24-bit, stereo.
const DSD_PCM_SPEC: PcmSpec = PcmSpec {
    rate: 176_400,
    channels: 2,
    bits_valid: 24,
    format: SampleFormat::S24,
};

/// Output frames one decode read yields. Deliberately small to model the DSD→PCM
/// decimation: a DSD read feeds the FIR, which emits 16× fewer PCM frames, so one
/// "chunk" is tens of frames, not thousands. The *old* pump produced at most 8 such
/// chunks per 5 ms wake (`8 * 64` = 512 frames), fewer than the ~882 frames a
/// 176.4 kHz device drains per tick, so the ring starved periodically — the bug this
/// test pins. The fill-to-cushion pump matches the device's drain rate regardless of
/// per-read output size.
///
/// The decode/convert *cost* is modelled as negligible on purpose: the engine bug is
/// the feed-rate policy (how much the pump queues per wake), not converter CPU
/// throughput. The real FIR's throughput is a separate, release-measured concern
/// owned by `lyra-dsd` (and would make a debug unit test machine-dependent), so this
/// test exercises the pump policy with a cheap delivery that emits the same small
/// per-read output the decimation produces.
const CHUNK_FRAMES: u64 = 64;

/// An endless reader that emits `CHUNK_FRAMES` device-ready PCM frames per `read`,
/// modelling the small per-read output of the DSD→PCM decimation.
struct SmallChunkDecoder {
    spec: PcmSpec,
    tags: TagMap,
}

impl Decoder for SmallChunkDecoder {
    fn spec(&self) -> StreamSpec {
        StreamSpec::Pcm(self.spec)
    }
    fn total_frames(&self) -> Option<u64> {
        None // endless, so the real-time drain always has more to consume
    }
    fn seek(&mut self, frame: u64) -> Result<u64> {
        Ok(frame)
    }
    fn read(&mut self, out: &mut Vec<u8>) -> Result<usize> {
        let bytes = CHUNK_FRAMES as usize * self.spec.bytes_per_frame();
        out.resize(out.len() + bytes, 0);
        Ok(CHUNK_FRAMES as usize)
    }
    fn tags(&self) -> &TagMap {
        &self.tags
    }
}

/// A fake [`Source`] for a single processed (DSD→PCM-style) track whose decoder
/// yields the small per-read output the decimation produces.
struct SmallChunkSource;

impl Source for SmallChunkSource {
    fn resolve(&mut self, track: &TrackRef) -> Result<Resolved> {
        let source_spec = StreamSpec::Pcm(DSD_PCM_SPEC);
        let info = TrackInfo {
            track: track.clone(),
            title: None,
            artist: None,
            album: None,
            duration_frames: None,
            spec: source_spec,
        };
        Ok(Resolved {
            image_key: track.path.clone(),
            virtual_start: 0,
            virtual_end: None,
            source_spec,
            device_spec: source_spec,
            processed: true, // the DSD→PCM path is not device-bit-perfect (ADR-004)
            info,
        })
    }

    fn open(&mut self, _track: &TrackRef, _resolved: &Resolved) -> Result<Opened> {
        let decoder = Box::new(SmallChunkDecoder {
            spec: DSD_PCM_SPEC,
            tags: TagMap::new(),
        });
        Ok(Opened {
            decoder,
            delivery: Delivery::Pcm,
            produced_pcm: Some(DSD_PCM_SPEC),
        })
    }
}

/// Startup grace: underruns before this are the unavoidable prefill transient owned
/// by `lyra_output`'s device prefill, not the steady feed-rate property under test.
const RT_GRACE: Duration = Duration::from_millis(200);
/// Ring depth, matching `lyra_output`'s ~2 s decode-side ring.
const RT_RING_SECS: u64 = 2;

/// A sink that models a real device: a bounded ring drained at the sample rate by
/// wall clock, with back-pressure on `push`, that **counts an underrun** each time a
/// drain finds the ring empty (the device wanted more frames than were pushed) after
/// the startup grace. This is the real-time-equivalent drain the P8 soak gate cares
/// about; the existing `MockSink` never counts underruns.
struct RtDrainSink {
    spec: StreamSpec,
    bpf: usize,
    rate: u64,
    ring_frames: u64,
    start: Instant,
    pushed: Arc<AtomicU64>,
    underruns: Arc<AtomicU64>,
    starved: Arc<AtomicBool>,
}

impl RtDrainSink {
    /// Frames the device has tried to consume by now (real-time clock).
    fn wanted(&self) -> u64 {
        (self.start.elapsed().as_secs_f64() * self.rate as f64) as u64
    }
    /// Frames actually played (== wanted, capped by what has been pushed), counting a
    /// fresh underrun episode whenever the device out-runs the pushed audio.
    fn played_now(&self) -> u64 {
        let wanted = self.wanted();
        let pushed = self.pushed.load(Ordering::Relaxed);
        if self.start.elapsed() > RT_GRACE {
            if wanted > pushed {
                if !self.starved.swap(true, Ordering::Relaxed) {
                    self.underruns.fetch_add(1, Ordering::Relaxed);
                }
            } else {
                self.starved.store(false, Ordering::Relaxed);
            }
        }
        wanted.min(pushed)
    }
}

impl AudioSink for RtDrainSink {
    fn negotiated(&self) -> StreamSpec {
        self.spec
    }
    fn is_bit_perfect(&self) -> bool {
        false // DSD→PCM is a processed path
    }
    fn push(&mut self, bytes: &[u8]) -> usize {
        let played = self.played_now();
        let pushed = self.pushed.load(Ordering::Relaxed);
        let in_ring = pushed.saturating_sub(played);
        let space = self.ring_frames.saturating_sub(in_ring);
        let offered = (bytes.len() / self.bpf) as u64;
        let accept = offered.min(space);
        self.pushed.fetch_add(accept, Ordering::Relaxed);
        accept as usize * self.bpf
    }
    fn flush(&mut self) {
        self.pushed.store(self.played_now(), Ordering::Relaxed);
    }
    fn frames_played(&self) -> u64 {
        self.played_now()
    }
    fn underruns(&self) -> u64 {
        self.underruns.load(Ordering::Relaxed)
    }
    fn device_lost(&self) -> bool {
        false
    }
}

/// P8 regression: the DSD→PCM feed keeps the ring above empty at a real-time drain.
///
/// A processed 176.4 kHz track whose decoder emits only 64 frames per read (the
/// small output the 16× DSD→PCM decimation produces) is fed to a sink draining at the
/// sample rate. The previous fixed 8-chunk-per-tick pump produced ~512 frames per
/// 5 ms wake — fewer than the ~882 the device drains — and the ring starved. The
/// fill-to-cushion pump tops the ring up to a frame-depth target each wake, so the
/// feed keeps pace and no underrun is counted after the startup grace. (Before the
/// fix this counts non-zero underruns and fails.)
#[test]
fn dsd_to_pcm_feed_never_starves_the_ring() {
    let source: Box<dyn Source> = Box::new(SmallChunkSource);

    let underruns = Arc::new(AtomicU64::new(0));
    let underruns_c = underruns.clone();
    let sink = Box::new(move |spec: &StreamSpec| -> Result<Box<dyn AudioSink>> {
        let (bpf, rate) = match spec {
            StreamSpec::Pcm(p) => (p.bytes_per_frame(), u64::from(p.rate)),
            StreamSpec::Dsd(_) => return Err(LyraError::Device("DSD sink unsupported".into())),
        };
        Ok(Box::new(RtDrainSink {
            spec: *spec,
            bpf,
            rate,
            ring_frames: rate * RT_RING_SECS,
            start: Instant::now(),
            pushed: Arc::new(AtomicU64::new(0)),
            underruns: underruns_c.clone(),
            starved: Arc::new(AtomicBool::new(false)),
        }))
    });

    let (engine, rx) = Engine::with_factories(source, sink, TEST_PREROLL);
    engine.send(queue(&["beethoven.dff"]));
    engine.send(EngineCommand::Play);

    // Play well past the startup grace at real time, draining events meanwhile.
    collect_until(&rx, Duration::from_millis(900), |_| false);

    assert_eq!(
        underruns.load(Ordering::Relaxed),
        0,
        "DSD→PCM feed must keep the ring fed at real-time drain (0 underruns)"
    );

    engine.shutdown();
}

// --- P8 startup: open primes the ring before the device's first drain --------

/// A sink that never drains (`frames_played` stays 0), so a test can observe how
/// many frames the worker has queued *ahead of the device*. It accepts every pushed
/// byte and records the cumulative frame count — modelling the window between the
/// device opening (the feeder has prefilled its one silence buffer and started) and
/// its very first drain of real audio.
struct PrimeProbeSink {
    spec: StreamSpec,
    bpf: usize,
    pushed: Arc<AtomicU64>,
}

impl AudioSink for PrimeProbeSink {
    fn negotiated(&self) -> StreamSpec {
        self.spec
    }
    fn is_bit_perfect(&self) -> bool {
        false // DSD→PCM is a processed path
    }
    fn push(&mut self, bytes: &[u8]) -> usize {
        let whole = (bytes.len() / self.bpf) * self.bpf;
        self.pushed
            .fetch_add((whole / self.bpf) as u64, Ordering::Relaxed);
        whole
    }
    fn flush(&mut self) {}
    fn frames_played(&self) -> u64 {
        0 // the device has not begun draining real audio yet
    }
    fn underruns(&self) -> u64 {
        0
    }
    fn device_lost(&self) -> bool {
        false
    }
}

/// P8 startup regression: opening a processed DSD→PCM track primes the ring up to the
/// cushion **synchronously on `Load`**, before the device's first drain and without
/// waiting for the separate `Resume`.
///
/// `lyra_output`'s feeder prefills only one device buffer of silence and then starts
/// draining the ring the instant the device opens — inside `sink_factory`, before the
/// worker can push a frame. On the DSD→PCM path the first fill is the one expensive
/// pass (a whole-chunk FIR before any output frames exist); deferring it to a later
/// pump tick let that silence run out under CPU contention, giving exactly one startup
/// underrun on hardware. This drives the worker directly with `Load` **alone** (no
/// `Resume`) against a sink that has not begun draining (`frames_played` == 0), so the
/// only thing that can fill the ring is the synchronous prime inside `load`: the ring
/// must already hold at least the cushion.
///
/// Before the fix, the first fill waited for `Resume` plus a pump tick, so with `Load`
/// alone the ring stayed empty and this timed out; after the fix `Load` fills it at
/// once.
#[test]
fn open_primes_ring_to_cushion_before_first_drain() {
    use crate::worker::{self, WorkerCmd, WorkerEvt};

    let pushed = Arc::new(AtomicU64::new(0));
    let pushed_c = pushed.clone();
    let sink: crate::sink::SinkFactory = Box::new(move |spec: &StreamSpec| {
        let bpf = match spec {
            StreamSpec::Pcm(p) => p.bytes_per_frame(),
            StreamSpec::Dsd(_) => return Err(LyraError::Device("DSD sink unsupported".into())),
        };
        Ok(Box::new(PrimeProbeSink {
            spec: *spec,
            bpf,
            pushed: pushed_c.clone(),
        }) as Box<dyn AudioSink>)
    });
    let source: Box<dyn Source> = Box::new(SmallChunkSource);

    let (wevt_tx, _wevt_rx) = crossbeam_channel::unbounded::<WorkerEvt>();
    let (wcmd_tx, wcmd_rx) = crossbeam_channel::unbounded::<WorkerCmd>();
    let join = std::thread::Builder::new()
        .name("prime-probe-worker".into())
        .spawn(move || {
            worker::run(
                wevt_tx,
                wcmd_rx,
                sink,
                source,
                TEST_PREROLL,
                crate::dsp::DspConfig::default(),
            )
        })
        .unwrap();

    // Load only — deliberately no Resume — so the sole thing that can fill the ring
    // is the synchronous prime inside `load`, not the per-wake pump (gated on play).
    wcmd_tx
        .send(WorkerCmd::Load(tref("beethoven.dff", None)))
        .unwrap();

    // Cushion = FILL_TARGET (250 ms) worth of frames at the 176.4 kHz device rate.
    let cushion_frames = DSD_PCM_SPEC.rate as u64 * 250 / 1000;
    let primed = wait_until(Duration::from_secs(2), || {
        pushed.load(Ordering::Relaxed) >= cushion_frames
    });
    let got = pushed.load(Ordering::Relaxed);

    wcmd_tx.send(WorkerCmd::Shutdown).unwrap();
    join.join().unwrap();

    assert!(
        primed,
        "Load must prime the ring to the cushion ({cushion_frames} frames) before the \
         first device drain, independent of Resume; only {got} frames were queued"
    );
}

// --- P8 startup/seek: the prime must reach the cushion against a DRAINING device ---

/// A sink that models a real device draining *while the worker fills it*: each `push`
/// queues the pushed frames **and** lets the device immediately consume up to
/// `drain_per_push` of whatever is now queued, so `frames_played` advances as the ring
/// fills. This is the race the open-time prime and the post-seek re-prime must beat.
///
/// Unlike `PrimeProbeSink` (which never drains, so even a prime that stops after merely
/// *producing* a cushion looks "full"), this exposes the under-fill the real device hit
/// (P8): a produced-count prime leaves `pushed - played` — the frames actually queued
/// ahead of the device — below the cushion, because the device ate some while it filled.
///
/// `push` accepts every byte (unbounded ring) so there is no back-pressure backlog;
/// `drain_per_push` is kept below the per-read output so the fill still outruns the
/// drain and a cushion-targeting prime converges.
struct DrainOnPushSink {
    spec: StreamSpec,
    bpf: usize,
    drain_per_push: u64,
    pushed: Arc<AtomicU64>,
    played: Arc<AtomicU64>,
    /// Count of `flush` calls, so a test can prove how many flush+reprime cycles a
    /// batch of navigation commands triggered (coalescing drives it to one).
    flushes: Arc<AtomicU64>,
}

impl AudioSink for DrainOnPushSink {
    fn negotiated(&self) -> StreamSpec {
        self.spec
    }
    fn is_bit_perfect(&self) -> bool {
        false // DSD→PCM is a processed path
    }
    fn push(&mut self, bytes: &[u8]) -> usize {
        let frames = (bytes.len() / self.bpf) as u64;
        let pushed = self.pushed.fetch_add(frames, Ordering::Relaxed) + frames;
        // The device consumes up to `drain_per_push` of whatever is now queued.
        let queued = pushed.saturating_sub(self.played.load(Ordering::Relaxed));
        self.played
            .fetch_add(self.drain_per_push.min(queued), Ordering::Relaxed);
        frames as usize * self.bpf
    }
    fn flush(&mut self) {
        self.flushes.fetch_add(1, Ordering::Relaxed);
        // The ring empties; nothing stale remains. `frames_played` does not rewind.
        self.pushed
            .store(self.played.load(Ordering::Relaxed), Ordering::Relaxed);
    }
    fn frames_played(&self) -> u64 {
        self.played.load(Ordering::Relaxed)
    }
    fn underruns(&self) -> u64 {
        0
    }
    fn device_lost(&self) -> bool {
        false
    }
}

/// Frames the device drains per `push` in the draining-prime tests. Below
/// `CHUNK_FRAMES` (64) so the fill outruns the drain and a cushion-targeting prime
/// converges, yet large enough that a produced-count prime visibly under-fills.
const DRAIN_PER_PUSH: u64 = 32;

/// Spawn a bare worker over [`SmallChunkSource`] and a [`DrainOnPushSink`], returning
/// the command sender, the join handle, and the shared pushed/played counters.
// A flat tuple of test handles reads more clearly here than a one-off named struct.
#[allow(clippy::type_complexity)]
fn draining_prime_worker() -> (
    crossbeam_channel::Sender<crate::worker::WorkerCmd>,
    std::thread::JoinHandle<()>,
    Arc<AtomicU64>,
    Arc<AtomicU64>,
    Arc<AtomicU64>,
) {
    use crate::worker::{self, WorkerEvt};

    let pushed = Arc::new(AtomicU64::new(0));
    let played = Arc::new(AtomicU64::new(0));
    let flushes = Arc::new(AtomicU64::new(0));
    let pushed_c = pushed.clone();
    let played_c = played.clone();
    let flushes_c = flushes.clone();
    let sink: crate::sink::SinkFactory = Box::new(move |spec: &StreamSpec| {
        let bpf = match spec {
            StreamSpec::Pcm(p) => p.bytes_per_frame(),
            StreamSpec::Dsd(_) => return Err(LyraError::Device("DSD sink unsupported".into())),
        };
        Ok(Box::new(DrainOnPushSink {
            spec: *spec,
            bpf,
            drain_per_push: DRAIN_PER_PUSH,
            pushed: pushed_c.clone(),
            played: played_c.clone(),
            flushes: flushes_c.clone(),
        }) as Box<dyn AudioSink>)
    });
    let source: Box<dyn Source> = Box::new(SmallChunkSource);

    let (wevt_tx, _wevt_rx) = crossbeam_channel::unbounded::<WorkerEvt>();
    let (wcmd_tx, wcmd_rx) = crossbeam_channel::unbounded();
    let join = std::thread::Builder::new()
        .name("draining-prime-worker".into())
        .spawn(move || {
            worker::run(
                wevt_tx,
                wcmd_rx,
                sink,
                source,
                TEST_PREROLL,
                crate::dsp::DspConfig::default(),
            )
        })
        .unwrap();
    (wcmd_tx, join, pushed, played, flushes)
}

/// The cushion (frames) the prime must hold ahead of the device at the DSD→PCM rate.
fn dsd_cushion_frames() -> u64 {
    DSD_PCM_SPEC.rate as u64 * 250 / 1000
}

/// P8 startup regression (draining device): opening a processed DSD→PCM track must
/// prime the ring so it holds a **full cushion ahead of a device that is already
/// draining**, not merely produce a cushion's worth of frames.
///
/// `Load` then `Shutdown` are sent back-to-back, so the worker drains the `Shutdown`
/// via `try_recv` the instant `load` (prime included) returns and exits BEFORE any
/// pump tick: the ring state read afterwards is the prime's result alone. The old
/// produced-count prime (`produced >= target`) stops after emitting one cushion of
/// frames, by which point the device has eaten part of it, leaving `pushed - played`
/// below the cushion — this assertion fails on that code and passes once the prime
/// loops on `buffered_ahead`.
#[test]
fn open_primes_ring_to_cushion_against_a_draining_device() {
    use crate::worker::WorkerCmd;

    let (wcmd_tx, join, pushed, played, _flushes) = draining_prime_worker();
    wcmd_tx
        .send(WorkerCmd::Load(tref("beethoven.dff", None)))
        .unwrap();
    wcmd_tx.send(WorkerCmd::Shutdown).unwrap();
    join.join().unwrap();

    let cushion = dsd_cushion_frames();
    let buffered = pushed
        .load(Ordering::Relaxed)
        .saturating_sub(played.load(Ordering::Relaxed));
    assert!(
        buffered >= cushion,
        "open must prime the ring to a full cushion AHEAD OF a draining device \
         ({cushion} frames); only {buffered} were queued ahead — a produced-count prime \
         under-fills because the device drains while it fills"
    );
}

/// P8 seek regression (draining device): a seek while playing flushes the pre-seek
/// tail (B1) and must then re-prime the emptied ring to the cushion, so the running
/// device does not drain into the post-flush gap (the soak's per-seek underruns).
///
/// After the ring is primed and playing, `Seek` then `Shutdown` are sent back-to-back:
/// the worker handles the seek (flush + re-prime) and exits via `try_recv(Shutdown)`
/// BEFORE the next pump, so the ring state read afterwards is the seek re-prime's
/// result alone. Without the re-prime the flush leaves `pushed == played` (buffered 0),
/// so this assertion fails; with it the ring again holds a cushion.
#[test]
fn seek_reprimes_ring_to_cushion_against_a_draining_device() {
    use crate::worker::WorkerCmd;

    let (wcmd_tx, join, pushed, played, _flushes) = draining_prime_worker();
    wcmd_tx
        .send(WorkerCmd::Load(tref("beethoven.dff", None)))
        .unwrap();
    wcmd_tx.send(WorkerCmd::Resume).unwrap();

    let cushion = dsd_cushion_frames();
    let buffered = || {
        pushed
            .load(Ordering::Relaxed)
            .saturating_sub(played.load(Ordering::Relaxed))
    };
    assert!(
        wait_until(Duration::from_secs(2), || buffered() >= cushion),
        "the open prime should fill the ring before the seek"
    );

    wcmd_tx.send(WorkerCmd::Seek(1_000_000)).unwrap();
    wcmd_tx.send(WorkerCmd::Shutdown).unwrap();
    join.join().unwrap();

    let after = buffered();
    assert!(
        after >= cushion,
        "a seek while playing must re-prime the flushed ring to the cushion \
         ({cushion} frames); only {after} were queued ahead after the seek — the device \
         would drain into the empty ring the flush left (P8 per-seek underruns)"
    );
}

// --- P8 coalescing: back-to-back reloads flush + re-prime the ring once -------

/// Coalescing logic (fix #1): a batch that arrived within one wake collapses to the
/// user's last action, so redundant navigation never re-primes the ring twice.
/// Driven directly against the pure [`coalesce`] so the reduction is proven without
/// any thread-timing dependence.
#[test]
fn coalesce_keeps_only_the_latest_navigation() {
    use crate::worker::{coalesce, WorkerCmd};

    let loads = |batch: Vec<WorkerCmd>| -> Vec<String> {
        coalesce(batch)
            .into_iter()
            .filter_map(|c| match c {
                WorkerCmd::Load(t) => Some(t.path),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    let seeks = |batch: Vec<WorkerCmd>| -> Vec<u64> {
        coalesce(batch)
            .into_iter()
            .filter_map(|c| match c {
                WorkerCmd::Seek(f) => Some(f),
                _ => None,
            })
            .collect::<Vec<_>>()
    };

    // Two PlayAt sequences (Load + Resume + PreloadNext) in one wake: only the last
    // Load survives, so the worker flushes + re-primes once.
    assert_eq!(
        loads(vec![
            WorkerCmd::Load(tref("a", None)),
            WorkerCmd::Resume,
            WorkerCmd::PreloadNext(Some(tref("na", None))),
            WorkerCmd::Load(tref("b", None)),
            WorkerCmd::Resume,
            WorkerCmd::PreloadNext(Some(tref("nb", None))),
        ]),
        vec!["b"],
        "only the latest reload survives a double-PlayAt"
    );

    // A Seek before the superseding Load is dropped (its landed position is moot).
    assert_eq!(
        coalesce(vec![
            WorkerCmd::Load(tref("a", None)),
            WorkerCmd::Seek(123),
            WorkerCmd::Load(tref("b", None)),
        ])
        .len(),
        1,
        "a Load + pre-Load Seek collapse to the final Load alone"
    );
    assert_eq!(
        loads(vec![
            WorkerCmd::Load(tref("a", None)),
            WorkerCmd::Seek(123),
            WorkerCmd::Load(tref("b", None)),
        ]),
        vec!["b"]
    );

    // A Seek that follows the surviving Load is kept — it targets that track.
    assert_eq!(
        coalesce(vec![WorkerCmd::Load(tref("a", None)), WorkerCmd::Seek(42)]).len(),
        2,
        "Load then in-track Seek both survive"
    );
    assert_eq!(
        loads(vec![WorkerCmd::Load(tref("a", None)), WorkerCmd::Seek(42)]),
        vec!["a"]
    );
    assert_eq!(
        seeks(vec![WorkerCmd::Load(tref("a", None)), WorkerCmd::Seek(42)]),
        vec![42]
    );

    // Among several Seeks, only the last lands.
    assert_eq!(
        seeks(vec![
            WorkerCmd::Seek(1),
            WorkerCmd::Seek(2),
            WorkerCmd::Seek(3)
        ]),
        vec![3],
        "redundant seeks collapse to the latest target"
    );

    // Stop/Load supersession both ways; Stop is never silently lost when it is the
    // final stream-determining command.
    assert!(
        matches!(
            coalesce(vec![WorkerCmd::Load(tref("a", None)), WorkerCmd::Stop]).as_slice(),
            [WorkerCmd::Stop]
        ),
        "a trailing Stop wins over an earlier Load"
    );
    assert!(
        matches!(
            coalesce(vec![WorkerCmd::Stop, WorkerCmd::Load(tref("a", None))]).as_slice(),
            [WorkerCmd::Load(_)]
        ),
        "a trailing Load re-establishes the stream over an earlier Stop"
    );

    // Pause and Shutdown keep their semantics (never dropped).
    let out = coalesce(vec![
        WorkerCmd::Load(tref("a", None)),
        WorkerCmd::Pause,
        WorkerCmd::Shutdown,
    ]);
    assert!(
        out.iter().any(|c| matches!(c, WorkerCmd::Pause)),
        "Pause preserved"
    );
    assert!(
        out.iter().any(|c| matches!(c, WorkerCmd::Shutdown)),
        "Shutdown preserved"
    );
}

/// P8 coalescing regression (draining device): two back-to-back reloads that land in
/// one wake must flush + re-prime the ring **once**, and leave it holding a full
/// cushion — not flush+reprime twice (which doubles the empty-ring window the soak's
/// per-transition underruns come from).
///
/// The first `Load` opens the device (a fresh open does not flush). The second and
/// third `Load`s (the soak's double-PlayAt) are sent with `Shutdown` so the ring
/// state read after the join is the coalesced reprime's result. Before coalescing the
/// worker handled each reload in turn — two flushes; after it, the flush count is at
/// most one and the ring is full. (The pure `coalesce` test above pins the exact
/// reduction; this pins the end-to-end flush+prime behaviour against a draining sink.)
#[test]
fn coalesced_reloads_flush_and_reprime_once() {
    use crate::worker::WorkerCmd;

    let (wcmd_tx, join, pushed, played, flushes) = draining_prime_worker();
    let cushion = dsd_cushion_frames();
    let buffered = || {
        pushed
            .load(Ordering::Relaxed)
            .saturating_sub(played.load(Ordering::Relaxed))
    };

    // Open + prime on the first track (fresh device → no flush yet).
    wcmd_tx.send(WorkerCmd::Load(tref("a.dff", None))).unwrap();
    wcmd_tx.send(WorkerCmd::Resume).unwrap();
    assert!(
        wait_until(Duration::from_secs(2), || buffered() >= cushion),
        "the open prime should fill the ring before the reloads"
    );
    assert_eq!(
        flushes.load(Ordering::Relaxed),
        0,
        "a fresh-device open does not flush"
    );

    // Two reloads within one wake, then Shutdown: coalescing applies only the last.
    // DETERMINISTIC (no sleeps / timing): park the worker on a two-phase barrier, enqueue
    // both reloads + Shutdown while it is held (so they cannot split across wakes), then
    // release — the worker drains [b, c, Shutdown] in ONE wake and coalesces b+c to a
    // single flush. Before the barrier this test was timing-racy (FIX-LOG 2026-12-15).
    let parked = std::sync::Arc::new(std::sync::Barrier::new(2));
    let release = std::sync::Arc::new(std::sync::Barrier::new(2));
    wcmd_tx
        .send(WorkerCmd::Sync(parked.clone(), release.clone()))
        .unwrap();
    parked.wait(); // the worker has drained the Sync batch and is now held in `handle`
    wcmd_tx.send(WorkerCmd::Load(tref("b.dff", None))).unwrap();
    wcmd_tx.send(WorkerCmd::Load(tref("c.dff", None))).unwrap();
    wcmd_tx.send(WorkerCmd::Shutdown).unwrap();
    release.wait(); // release: the worker drains all three in one wake
    join.join().unwrap();

    let flush_count = flushes.load(Ordering::Relaxed);
    assert!(
        flush_count <= 1,
        "two coalesced reloads must flush + re-prime at most once (got {flush_count}); \
         before coalescing each reload flushed, giving two"
    );
    let after = buffered();
    assert!(
        after >= cushion,
        "the single coalesced reprime must refill the ring to a full cushion \
         ({cushion} frames); only {after} were queued ahead"
    );
}

// --- P8 end-of-track: a seek past EOF advances in one clean reprime ------------

/// P8 end-of-track regression (fix #2): a seek past the true end of a non-final track
/// clamps to its last frame, hits EOS, and must advance to the next track in a
/// **single** flush + reprime — not leave the ring near-empty re-priming repeatedly
/// or ping-pong EOS/advance.
///
/// Two finite same-spec tracks feed a draining sink; the next track is pre-armed. A
/// `Seek` far past track 1's end (the soak seeks ~4e6 frames into ~1.15e6-frame
/// tracks), then `Shutdown`, lets the worker drain settle. The worker must emit one
/// `Advanced` to track 2, flush exactly once (the seek), and leave the ring holding a
/// full cushion of the next track's audio.
#[test]
fn seek_past_eof_advances_to_next_track_in_one_reprime() {
    use crate::worker::{self, WorkerCmd, WorkerEvt};

    let len = 30_000u64; // > the 48 kHz cushion (12 000), so the open prime fills from t1
    let mut table = HashMap::new();
    table.insert(
        tref("t1", None),
        TrackSpec {
            image_key: "t1".into(),
            image_total: Some(len),
            virtual_start: 0,
            virtual_end: Some(len),
            spec: SPEC,
        },
    );
    table.insert(
        tref("t2", None),
        TrackSpec {
            image_key: "t2".into(),
            image_total: Some(len),
            virtual_start: 0,
            virtual_end: Some(len),
            spec: SPEC,
        },
    );
    let opens = Arc::new(AtomicUsize::new(0));
    let source: Box<dyn Source> = Box::new(MockSource {
        table,
        default_total: None,
        opens,
    });

    let pushed = Arc::new(AtomicU64::new(0));
    let played = Arc::new(AtomicU64::new(0));
    let flushes = Arc::new(AtomicU64::new(0));
    let pushed_c = pushed.clone();
    let played_c = played.clone();
    let flushes_c = flushes.clone();
    let sink: crate::sink::SinkFactory = Box::new(move |spec: &StreamSpec| {
        let bpf = match spec {
            StreamSpec::Pcm(p) => p.bytes_per_frame(),
            StreamSpec::Dsd(_) => return Err(LyraError::Device("DSD sink unsupported".into())),
        };
        Ok(Box::new(DrainOnPushSink {
            spec: *spec,
            bpf,
            drain_per_push: DRAIN_PER_PUSH,
            pushed: pushed_c.clone(),
            played: played_c.clone(),
            flushes: flushes_c.clone(),
        }) as Box<dyn AudioSink>)
    });

    let (wevt_tx, wevt_rx) = crossbeam_channel::unbounded::<WorkerEvt>();
    let (wcmd_tx, wcmd_rx) = crossbeam_channel::unbounded();
    let join = std::thread::Builder::new()
        .name("eof-seek-worker".into())
        .spawn(move || {
            worker::run(
                wevt_tx,
                wcmd_rx,
                sink,
                source,
                TEST_PREROLL,
                crate::dsp::DspConfig::default(),
            )
        })
        .unwrap();

    let cushion = SPEC.rate as u64 * 250 / 1000;
    let buffered = || {
        pushed
            .load(Ordering::Relaxed)
            .saturating_sub(played.load(Ordering::Relaxed))
    };

    wcmd_tx.send(WorkerCmd::Load(tref("t1", None))).unwrap();
    wcmd_tx
        .send(WorkerCmd::PreloadNext(Some(tref("t2", None))))
        .unwrap();
    wcmd_tx.send(WorkerCmd::Resume).unwrap();
    assert!(
        wait_until(Duration::from_secs(2), || buffered() >= cushion),
        "the open prime should fill the ring from track 1 before the seek"
    );
    let flush_before = flushes.load(Ordering::Relaxed);

    // Seek far past track 1's end, then Shutdown: one clean flush + reprime that
    // advances onto track 2.
    wcmd_tx.send(WorkerCmd::Seek(10_000_000)).unwrap();
    wcmd_tx.send(WorkerCmd::Shutdown).unwrap();
    join.join().unwrap();

    let advanced: Vec<String> = wevt_rx
        .try_iter()
        .filter_map(|e| match e {
            WorkerEvt::Advanced {
                info, spec_changed, ..
            } => {
                assert!(
                    !spec_changed,
                    "same-spec advance must not re-open the device"
                );
                Some(info.track.path)
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        advanced,
        vec!["t2".to_string()],
        "a seek past EOF advances once, cleanly, to the next track"
    );

    let flush_delta = flushes.load(Ordering::Relaxed) - flush_before;
    assert_eq!(
        flush_delta, 1,
        "the end-of-track transition flushes exactly once (single-shot)"
    );

    let after = buffered();
    assert!(
        after >= cushion,
        "after advancing the ring holds a full cushion of track 2 ({cushion} frames), \
         not a near-empty stub ({after}) that would re-prime repeatedly"
    );
}

// --- ADR-017: active-gated underrun counting + session accounting ----------

/// Shared, test-controlled underrun/active state for [`StatSink`]. The test stores
/// the counters a real feeder would publish and reads back the `active` flag the
/// worker drives, so the engine-side accounting (count-rise gating, cumulative
/// session totals, play/pause active tracking) can be proven without hardware.
#[derive(Default)]
struct StatCtl {
    active: AtomicBool,
    primed: AtomicBool,
    counted: AtomicU64,
    raw: AtomicU64,
    suppressed: AtomicU64,
}

/// An [`AudioSink`] whose counters are driven by the test and which records the
/// `set_active`/`mark_primed` calls the worker makes.
struct StatSink {
    spec: StreamSpec,
    bpf: usize,
    pushed: Arc<AtomicU64>,
    ctl: Arc<StatCtl>,
}

impl AudioSink for StatSink {
    fn negotiated(&self) -> StreamSpec {
        self.spec
    }
    fn is_bit_perfect(&self) -> bool {
        true
    }
    fn push(&mut self, bytes: &[u8]) -> usize {
        let frames = (bytes.len() / self.bpf) as u64;
        self.pushed.fetch_add(frames, Ordering::Relaxed);
        frames as usize * self.bpf
    }
    fn flush(&mut self) {}
    fn frames_played(&self) -> u64 {
        // Consume instantly (offline-style), so the prime/pump stay bounded.
        self.pushed.load(Ordering::Relaxed)
    }
    fn underruns(&self) -> u64 {
        self.ctl.counted.load(Ordering::Relaxed)
    }
    fn underruns_raw(&self) -> u64 {
        self.ctl.raw.load(Ordering::Relaxed)
    }
    fn underruns_suppressed(&self) -> u64 {
        self.ctl.suppressed.load(Ordering::Relaxed)
    }
    fn device_lost(&self) -> bool {
        false
    }
    fn set_active(&self, active: bool) {
        self.ctl.active.store(active, Ordering::Relaxed);
    }
    fn mark_primed(&self) {
        self.ctl.primed.store(true, Ordering::Relaxed);
    }
}

/// Spawn a bare worker over an endless [`MockSource`] and a [`StatSink`], returning
/// the command sender, the worker-event receiver, the join handle and the shared
/// control state.
fn stat_worker() -> (
    crossbeam_channel::Sender<crate::worker::WorkerCmd>,
    Receiver<crate::worker::WorkerEvt>,
    std::thread::JoinHandle<()>,
    Arc<StatCtl>,
) {
    use crate::worker::{self, WorkerEvt};

    let ctl = Arc::new(StatCtl::default());
    let ctl_c = ctl.clone();
    let sink: crate::sink::SinkFactory = Box::new(move |spec: &StreamSpec| {
        let bpf = match spec {
            StreamSpec::Pcm(p) => p.bytes_per_frame(),
            StreamSpec::Dsd(_) => return Err(LyraError::Device("DSD sink unsupported".into())),
        };
        Ok(Box::new(StatSink {
            spec: *spec,
            bpf,
            pushed: Arc::new(AtomicU64::new(0)),
            ctl: ctl_c.clone(),
        }) as Box<dyn AudioSink>)
    });
    let source: Box<dyn Source> = Box::new(MockSource {
        table: HashMap::new(),
        default_total: None,
        opens: Arc::new(AtomicUsize::new(0)),
    });

    let (wevt_tx, wevt_rx) = crossbeam_channel::unbounded::<WorkerEvt>();
    let (wcmd_tx, wcmd_rx) = crossbeam_channel::unbounded();
    let join = std::thread::Builder::new()
        .name("stat-worker".into())
        .spawn(move || {
            worker::run(
                wevt_tx,
                wcmd_rx,
                sink,
                source,
                TEST_PREROLL,
                crate::dsp::DspConfig::default(),
            )
        })
        .unwrap();
    (wcmd_tx, wevt_rx, join, ctl)
}

/// The worker fires `Underrun` only when the **counted** total rises (Part 1): idle
/// silence that bumps only `raw`/`suppressed` must not reach the UI, and the event
/// carries the cumulative counted / raw / suppressed totals.
#[test]
fn underrun_event_fires_only_on_counted_rise() {
    use crate::worker::WorkerCmd;

    let (wcmd_tx, wevt_rx, join, ctl) = stat_worker();
    wcmd_tx.send(WorkerCmd::Load(tref("t1", None))).unwrap();
    wcmd_tx.send(WorkerCmd::Resume).unwrap();
    // Let the load settle (counters baselined at 0) before driving them, so the delta
    // the worker sees is exactly what this test stores.
    assert!(wait_until(Duration::from_secs(1), || ctl
        .active
        .load(Ordering::Relaxed)));

    // Counted rises (raw = counted + suppressed): one Underrun event with the totals.
    ctl.suppressed.store(3, Ordering::Relaxed);
    ctl.raw.store(5, Ordering::Relaxed);
    ctl.counted.store(2, Ordering::Relaxed);

    let ev = wait_for_underrun(&wevt_rx, Duration::from_secs(2));
    assert_eq!(
        ev,
        Some((2, 5, 3)),
        "the event carries cumulative counted/raw/suppressed"
    );

    // Now only raw/suppressed climb (idle silence while the counted total is flat):
    // no further Underrun event.
    ctl.suppressed.store(40, Ordering::Relaxed);
    ctl.raw.store(42, Ordering::Relaxed);
    let none = wait_for_underrun(&wevt_rx, Duration::from_millis(200));
    assert_eq!(
        none, None,
        "idle silence (raw only) must not emit an Underrun event"
    );

    wcmd_tx.send(WorkerCmd::Shutdown).unwrap();
    join.join().unwrap();
}

/// The worker publishes "active" true only while playing with a decoder loaded, and
/// false on pause and stop (Part 1), so the feeder stops counting the idle exclusive
/// stream.
#[test]
fn active_flag_follows_play_pause_stop() {
    use crate::worker::WorkerCmd;

    let (wcmd_tx, _wevt_rx, join, ctl) = stat_worker();

    wcmd_tx.send(WorkerCmd::Load(tref("t1", None))).unwrap();
    wcmd_tx.send(WorkerCmd::Resume).unwrap();
    assert!(
        wait_until(Duration::from_secs(1), || ctl
            .active
            .load(Ordering::Relaxed)),
        "playing with a decoder loaded -> active"
    );

    wcmd_tx.send(WorkerCmd::Pause).unwrap();
    assert!(
        wait_until(Duration::from_secs(1), || !ctl
            .active
            .load(Ordering::Relaxed)),
        "paused -> inactive (idle silence is not counted)"
    );

    wcmd_tx.send(WorkerCmd::Resume).unwrap();
    assert!(
        wait_until(Duration::from_secs(1), || ctl
            .active
            .load(Ordering::Relaxed)),
        "resumed -> active again"
    );

    wcmd_tx.send(WorkerCmd::Stop).unwrap();
    assert!(
        wait_until(Duration::from_secs(1), || !ctl
            .active
            .load(Ordering::Relaxed)),
        "stopped (decoder dropped) -> inactive"
    );

    // The worker also released the pre-Start prime gate for the fresh open.
    assert!(
        ctl.primed.load(Ordering::Relaxed),
        "the worker marks the ring primed after load"
    );

    wcmd_tx.send(WorkerCmd::Shutdown).unwrap();
    join.join().unwrap();
}

/// Drain worker events for `timeout`, returning the first `Underrun` payload seen
/// (cumulative counted/raw/suppressed), or `None` if none arrived.
fn wait_for_underrun(
    rx: &Receiver<crate::worker::WorkerEvt>,
    timeout: Duration,
) -> Option<(u64, u64, u64)> {
    use crate::worker::WorkerEvt;
    let deadline = Instant::now() + timeout;
    loop {
        let now = Instant::now();
        if now >= deadline {
            return None;
        }
        match rx.recv_timeout((deadline - now).min(Duration::from_millis(50))) {
            Ok(WorkerEvt::Underrun {
                counted,
                raw,
                suppressed,
            }) => {
                return Some((counted, raw, suppressed));
            }
            Ok(_) => {}
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return None,
        }
    }
}

// --- ADR-018: equalizer stage -------------------------------------------------

/// A sink that accepts every pushed byte instantly (unbounded, instant drain) and
/// records the exact device bytes, so a worker plays a finite track to completion
/// deterministically and the full device output can be byte-compared.
struct RecordingSink {
    spec: StreamSpec,
    bpf: usize,
    played: Arc<AtomicU64>,
    rec: Arc<Mutex<Vec<u8>>>,
    bit_perfect: bool,
}

impl AudioSink for RecordingSink {
    fn negotiated(&self) -> StreamSpec {
        self.spec
    }
    fn is_bit_perfect(&self) -> bool {
        self.bit_perfect
    }
    fn push(&mut self, bytes: &[u8]) -> usize {
        let whole = (bytes.len() / self.bpf) * self.bpf;
        self.rec.lock().unwrap().extend_from_slice(&bytes[..whole]);
        self.played
            .fetch_add((whole / self.bpf) as u64, Ordering::Relaxed);
        whole
    }
    fn flush(&mut self) {}
    fn frames_played(&self) -> u64 {
        self.played.load(Ordering::Relaxed)
    }
    fn underruns(&self) -> u64 {
        0
    }
    fn device_lost(&self) -> bool {
        false
    }
}

/// Run a worker over a finite [`MockSource`] (SPEC, 16/48) with the given EQ config,
/// playing one track to its end; return the `Opened.bit_perfect` flag and the full
/// recorded device byte stream.
fn eq_run_once(eq: lyra_core::EqConfig, total: u64) -> (bool, Vec<u8>) {
    dsp_run_once(
        crate::dsp::DspConfig {
            eq,
            ..Default::default()
        },
        total,
    )
}

/// Run a worker over a finite [`MockSource`] (SPEC, 16/48) with the given DSP config,
/// playing one track to its end; return the `Opened.bit_perfect` flag and the full
/// recorded device byte stream.
fn dsp_run_once(dsp: crate::dsp::DspConfig, total: u64) -> (bool, Vec<u8>) {
    use crate::worker::{self, WorkerCmd, WorkerEvt};

    let recorder = Arc::new(Mutex::new(Vec::new()));
    let played = Arc::new(AtomicU64::new(0));
    let rec_c = recorder.clone();
    let played_c = played.clone();
    let sink: crate::sink::SinkFactory = Box::new(move |spec: &StreamSpec| {
        let bpf = match spec {
            StreamSpec::Pcm(p) => p.bytes_per_frame(),
            StreamSpec::Dsd(_) => 1,
        };
        Ok(Box::new(RecordingSink {
            spec: *spec,
            bpf,
            played: played_c.clone(),
            rec: rec_c.clone(),
            bit_perfect: true,
        }) as Box<dyn AudioSink>)
    });
    let opens = Arc::new(AtomicUsize::new(0));
    let source: Box<dyn Source> = Box::new(MockSource {
        table: HashMap::new(),
        default_total: Some(total),
        opens,
    });

    let (wevt_tx, wevt_rx) = crossbeam_channel::unbounded::<WorkerEvt>();
    let (wcmd_tx, wcmd_rx) = crossbeam_channel::unbounded();
    let join = std::thread::Builder::new()
        .name("eq-worker".into())
        .spawn(move || worker::run(wevt_tx, wcmd_rx, sink, source, TEST_PREROLL, dsp))
        .unwrap();

    wcmd_tx.send(WorkerCmd::Load(tref("a.flac", None))).unwrap();
    wcmd_tx.send(WorkerCmd::Resume).unwrap();

    let mut bit_perfect = true;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match wevt_rx.recv_timeout(Duration::from_millis(200)) {
            Ok(WorkerEvt::Opened {
                bit_perfect: bp, ..
            }) => bit_perfect = bp,
            Ok(WorkerEvt::TrackEnded) => break,
            Ok(_) => {}
            Err(_) if Instant::now() > deadline => break,
            Err(_) => {}
        }
    }
    wcmd_tx.send(WorkerCmd::Shutdown).unwrap();
    join.join().unwrap();
    let bytes = recorder.lock().unwrap().clone();
    (bit_perfect, bytes)
}

/// A sink that records every `set_paused` call and (like `RecordingSink`) drains
/// instantly, so a worker test can prove Pause/Resume are wired to the sink and the
/// position is kept across a pause (ux-006 #1c).
struct PauseSink {
    spec: StreamSpec,
    bpf: usize,
    played: Arc<AtomicU64>,
    pauses: Arc<Mutex<Vec<bool>>>,
}

impl AudioSink for PauseSink {
    fn negotiated(&self) -> StreamSpec {
        self.spec
    }
    fn is_bit_perfect(&self) -> bool {
        true
    }
    fn push(&mut self, bytes: &[u8]) -> usize {
        let whole = (bytes.len() / self.bpf) * self.bpf;
        self.played
            .fetch_add((whole / self.bpf) as u64, Ordering::Relaxed);
        whole
    }
    fn flush(&mut self) {}
    fn frames_played(&self) -> u64 {
        self.played.load(Ordering::Relaxed)
    }
    fn underruns(&self) -> u64 {
        0
    }
    fn device_lost(&self) -> bool {
        false
    }
    fn set_paused(&self, paused: bool) {
        self.pauses.lock().unwrap().push(paused);
    }
}

/// ux-006 #1c — Pause/Resume are wired through to the sink's `set_paused` (which, on
/// the real WASAPI sink, Stops/Starts the device so pause takes effect in a few ms, not
/// after the ~2 s ring drains), and the shown position (`frames_played`) is never
/// rewound by a pause — resume continues from where it stopped.
#[test]
fn pause_resume_signals_sink_and_keeps_position() {
    use crate::worker::{self, WorkerCmd, WorkerEvt};

    let pauses = Arc::new(Mutex::new(Vec::<bool>::new()));
    let played = Arc::new(AtomicU64::new(0));
    let pauses_c = pauses.clone();
    let played_c = played.clone();
    let sink: crate::sink::SinkFactory = Box::new(move |spec: &StreamSpec| {
        let bpf = match spec {
            StreamSpec::Pcm(p) => p.bytes_per_frame(),
            StreamSpec::Dsd(_) => 1,
        };
        Ok(Box::new(PauseSink {
            spec: *spec,
            bpf,
            played: played_c.clone(),
            pauses: pauses_c.clone(),
        }) as Box<dyn AudioSink>)
    });
    let opens = Arc::new(AtomicUsize::new(0));
    let source: Box<dyn Source> = Box::new(MockSource {
        table: HashMap::new(),
        default_total: Some(10_000_000),
        opens,
    });

    let (wevt_tx, wevt_rx) = crossbeam_channel::unbounded::<WorkerEvt>();
    let (wcmd_tx, wcmd_rx) = crossbeam_channel::unbounded();
    let join = std::thread::Builder::new()
        .name("pause-worker".into())
        .spawn(move || {
            worker::run(
                wevt_tx,
                wcmd_rx,
                sink,
                source,
                TEST_PREROLL,
                crate::dsp::DspConfig::default(),
            )
        })
        .unwrap();

    wcmd_tx.send(WorkerCmd::Load(tref("a.flac", None))).unwrap();
    wcmd_tx.send(WorkerCmd::Resume).unwrap();
    std::thread::sleep(Duration::from_millis(80));
    let before = played.load(Ordering::Relaxed);
    wcmd_tx.send(WorkerCmd::Pause).unwrap();
    std::thread::sleep(Duration::from_millis(80));
    let at_pause = played.load(Ordering::Relaxed);
    wcmd_tx.send(WorkerCmd::Resume).unwrap();
    std::thread::sleep(Duration::from_millis(80));
    let after = played.load(Ordering::Relaxed);
    wcmd_tx.send(WorkerCmd::Shutdown).unwrap();
    join.join().unwrap();
    while wevt_rx.try_recv().is_ok() {}

    let seq = pauses.lock().unwrap().clone();
    assert!(
        seq.contains(&true),
        "Pause must signal set_paused(true): {seq:?}"
    );
    let first_true = seq.iter().position(|&p| p).expect("a true in the sequence");
    assert!(
        seq[first_true..].iter().any(|&p| !p),
        "Resume must signal set_paused(false) after a pause: {seq:?}"
    );
    assert!(
        before > 0,
        "the track must have been playing before the pause"
    );
    // Position is monotonic and NOT rewound by the pause (resume continues).
    assert!(
        at_pause >= before,
        "frames_played rewound on pause ({before} → {at_pause})"
    );
    assert!(
        after >= at_pause,
        "resume did not continue from the paused position ({at_pause} → {after})"
    );
    // While paused the worker stops feeding, so position barely moves vs after resume.
    assert!(
        after > at_pause,
        "resume must advance the position again ({at_pause} → {after})"
    );
}

/// Decode an interleaved S16 LE byte stream into i16 samples.
fn s16_samples(bytes: &[u8]) -> Vec<i16> {
    bytes
        .chunks(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]))
        .collect()
}

/// EQ off: the device output is byte-for-byte identical to the source (bit-perfect).
#[test]
fn eq_off_is_byte_identical() {
    const TOTAL: u64 = 20_000;
    let (bit_perfect, bytes) = eq_run_once(lyra_core::EqConfig::default(), TOTAL);
    assert!(bit_perfect, "EQ off must stay bit-perfect");
    assert_eq!(
        bytes,
        pattern_bytes(SPEC, 0, TOTAL),
        "EQ off must be byte-identical"
    );
}

/// EQ on (flat): processed (not bit-perfect), but differs from the source only at
/// dither level — the null test on the full engine path.
#[test]
fn eq_on_flat_differs_only_at_dither_level() {
    const TOTAL: u64 = 20_000;
    let flat_on = lyra_core::EqConfig {
        enabled: true,
        ..Default::default()
    };
    let (bit_perfect, bytes) = eq_run_once(flat_on, TOTAL);
    assert!(!bit_perfect, "EQ on must report processed");
    let got = s16_samples(&bytes);
    let want = s16_samples(&pattern_bytes(SPEC, 0, TOTAL));
    assert_eq!(got.len(), want.len());
    let max = got
        .iter()
        .zip(&want)
        .map(|(a, b)| (i32::from(*a) - i32::from(*b)).abs())
        .max()
        .unwrap();
    assert!(max <= 2, "flat EQ changed samples by {max} LSB (> dither)");
}

/// EQ on with a real boost: processed, and the samples are altered well beyond
/// dither level (a genuine filter effect).
#[test]
fn eq_on_boost_alters_samples() {
    const TOTAL: u64 = 20_000;
    let mut gains = [0.0; lyra_core::GRAPHIC_BANDS];
    gains[8] = 10.0; // 8 kHz boost acts on the sawtooth's harmonics
    let on = lyra_core::EqConfig {
        enabled: true,
        graphic_gains_db: gains,
        auto_headroom: false,
        ..Default::default()
    };
    let (bit_perfect, bytes) = eq_run_once(on, TOTAL);
    assert!(!bit_perfect, "EQ on must report processed");
    let got = s16_samples(&bytes);
    let want = s16_samples(&pattern_bytes(SPEC, 0, TOTAL));
    let max = got
        .iter()
        .zip(&want)
        .map(|(a, b)| (i32::from(*a) - i32::from(*b)).abs())
        .max()
        .unwrap();
    assert!(
        max > 50,
        "a 10 dB boost should alter samples well beyond dither, got {max}"
    );
}

/// Crossfeed off: the device output is byte-for-byte identical to the source
/// (bit-perfect), exactly like EQ off.
#[test]
fn crossfeed_off_is_byte_identical() {
    const TOTAL: u64 = 20_000;
    let dsp = crate::dsp::DspConfig {
        crossfeed: lyra_core::CrossfeedConfig::default(), // disabled
        ..Default::default()
    };
    let (bit_perfect, bytes) = dsp_run_once(dsp, TOTAL);
    assert!(bit_perfect, "crossfeed off must stay bit-perfect");
    assert_eq!(
        bytes,
        pattern_bytes(SPEC, 0, TOTAL),
        "crossfeed off must be byte-identical"
    );
}

/// Crossfeed on: processed (not bit-perfect), and the samples are altered (the
/// pattern is not centred, so the cross-channel blend changes it beyond dither).
#[test]
fn crossfeed_on_is_processed_and_alters_samples() {
    const TOTAL: u64 = 20_000;
    let dsp = crate::dsp::DspConfig {
        crossfeed: lyra_core::CrossfeedConfig {
            enabled: true,
            preset: lyra_core::CrossfeedPreset::Strong,
            ..Default::default()
        },
        ..Default::default()
    };
    let (bit_perfect, bytes) = dsp_run_once(dsp, TOTAL);
    assert!(!bit_perfect, "crossfeed on must report processed");
    assert_ne!(
        bytes,
        pattern_bytes(SPEC, 0, TOTAL),
        "crossfeed must alter the samples"
    );
}

/// Digital ReplayGain gain off (0 dB): byte-identical and bit-perfect.
#[test]
fn gain_zero_is_byte_identical() {
    const TOTAL: u64 = 20_000;
    let (bit_perfect, bytes) = dsp_run_once(
        crate::dsp::DspConfig {
            gain_db: 0.0,
            ..Default::default()
        },
        TOTAL,
    );
    assert!(bit_perfect, "0 dB gain stays bit-perfect");
    assert_eq!(bytes, pattern_bytes(SPEC, 0, TOTAL));
}

/// Digital ReplayGain gain on: processed, and a −6 dB gain roughly halves the
/// sample magnitudes.
#[test]
fn digital_gain_attenuates_and_is_processed() {
    const TOTAL: u64 = 20_000;
    let (bit_perfect, bytes) = dsp_run_once(
        crate::dsp::DspConfig {
            gain_db: -6.0206,
            ..Default::default()
        },
        TOTAL,
    );
    assert!(
        !bit_perfect,
        "a non-zero digital gain marks the path processed"
    );
    let got = s16_samples(&bytes);
    let want = s16_samples(&pattern_bytes(SPEC, 0, TOTAL));
    // Compare peak magnitudes: the gained peak should be ~half the original.
    let peak_got = got.iter().map(|s| (*s as i32).abs()).max().unwrap_or(0);
    let peak_want = want.iter().map(|s| (*s as i32).abs()).max().unwrap_or(0);
    assert!(peak_want > 0);
    let ratio = peak_got as f64 / peak_want as f64;
    assert!(
        (ratio - 0.5).abs() < 0.05,
        "−6 dB should roughly halve the peak, ratio {ratio}"
    );
}

/// A live `SetCrossfeed` toggle re-emits Format with the new bit-perfect state (badge
/// flips green↔amber), with no track reload — same contract as `SetEq`.
#[test]
fn set_crossfeed_live_emits_format_changed() {
    use crate::worker::{self, WorkerCmd, WorkerEvt};

    let played = Arc::new(AtomicU64::new(0));
    let played_c = played.clone();
    let sink: crate::sink::SinkFactory = Box::new(move |spec: &StreamSpec| {
        let bpf = match spec {
            StreamSpec::Pcm(p) => p.bytes_per_frame(),
            StreamSpec::Dsd(_) => 1,
        };
        Ok(Box::new(RecordingSink {
            spec: *spec,
            bpf,
            played: played_c.clone(),
            rec: Arc::new(Mutex::new(Vec::new())),
            bit_perfect: true,
        }) as Box<dyn AudioSink>)
    });
    let opens = Arc::new(AtomicUsize::new(0));
    let source: Box<dyn Source> = Box::new(MockSource {
        table: HashMap::new(),
        default_total: None,
        opens,
    });

    let (wevt_tx, wevt_rx) = crossbeam_channel::unbounded::<WorkerEvt>();
    let (wcmd_tx, wcmd_rx) = crossbeam_channel::unbounded();
    let join = std::thread::Builder::new()
        .name("cf-live-worker".into())
        .spawn(move || {
            worker::run(
                wevt_tx,
                wcmd_rx,
                sink,
                source,
                TEST_PREROLL,
                crate::dsp::DspConfig::default(),
            )
        })
        .unwrap();

    wcmd_tx.send(WorkerCmd::Load(tref("a.flac", None))).unwrap();
    wcmd_tx.send(WorkerCmd::Resume).unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            matches!(
                wevt_rx.recv_timeout(Duration::from_millis(50)),
                Ok(WorkerEvt::Opened {
                    bit_perfect: true,
                    ..
                })
            )
        }),
        "expected initial bit-perfect Opened"
    );

    let on = lyra_core::CrossfeedConfig {
        enabled: true,
        ..Default::default()
    };
    wcmd_tx.send(WorkerCmd::SetCrossfeed(on)).unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            matches!(
                wevt_rx.recv_timeout(Duration::from_millis(50)),
                Ok(WorkerEvt::FormatChanged {
                    bit_perfect: false,
                    ..
                })
            )
        }),
        "enabling crossfeed must re-emit Format as processed"
    );

    wcmd_tx
        .send(WorkerCmd::SetCrossfeed(
            lyra_core::CrossfeedConfig::default(),
        ))
        .unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            matches!(
                wevt_rx.recv_timeout(Duration::from_millis(50)),
                Ok(WorkerEvt::FormatChanged {
                    bit_perfect: true,
                    ..
                })
            )
        }),
        "disabling crossfeed must re-emit Format as bit-perfect"
    );

    wcmd_tx.send(WorkerCmd::Shutdown).unwrap();
    join.join().unwrap();
}

/// A live `SetEq` toggle on a loaded PCM track re-emits Format with the new
/// bit-perfect state, with no track reload — the badge flips green↔amber live.
#[test]
fn set_eq_live_emits_format_changed() {
    use crate::worker::{self, WorkerCmd, WorkerEvt};

    let played = Arc::new(AtomicU64::new(0));
    let played_c = played.clone();
    let sink: crate::sink::SinkFactory = Box::new(move |spec: &StreamSpec| {
        let bpf = match spec {
            StreamSpec::Pcm(p) => p.bytes_per_frame(),
            StreamSpec::Dsd(_) => 1,
        };
        Ok(Box::new(RecordingSink {
            spec: *spec,
            bpf,
            played: played_c.clone(),
            rec: Arc::new(Mutex::new(Vec::new())),
            bit_perfect: true,
        }) as Box<dyn AudioSink>)
    });
    let opens = Arc::new(AtomicUsize::new(0));
    // Endless source so the track stays loaded while we toggle EQ.
    let source: Box<dyn Source> = Box::new(MockSource {
        table: HashMap::new(),
        default_total: None,
        opens,
    });

    let (wevt_tx, wevt_rx) = crossbeam_channel::unbounded::<WorkerEvt>();
    let (wcmd_tx, wcmd_rx) = crossbeam_channel::unbounded();
    let join = std::thread::Builder::new()
        .name("eq-live-worker".into())
        .spawn(move || {
            worker::run(
                wevt_tx,
                wcmd_rx,
                sink,
                source,
                TEST_PREROLL,
                crate::dsp::DspConfig::default(),
            )
        })
        .unwrap();

    wcmd_tx.send(WorkerCmd::Load(tref("a.flac", None))).unwrap();
    wcmd_tx.send(WorkerCmd::Resume).unwrap();
    // Wait for the initial Opened (bit-perfect true).
    assert!(
        wait_until(Duration::from_secs(3), || {
            matches!(
                wevt_rx.recv_timeout(Duration::from_millis(50)),
                Ok(WorkerEvt::Opened {
                    bit_perfect: true,
                    ..
                })
            )
        }),
        "expected initial bit-perfect Opened"
    );

    // Enable EQ → expect FormatChanged with bit_perfect = false.
    let on = lyra_core::EqConfig {
        enabled: true,
        ..Default::default()
    };
    wcmd_tx.send(WorkerCmd::SetEq(on)).unwrap();
    let saw_processed = wait_until(Duration::from_secs(3), || {
        matches!(
            wevt_rx.recv_timeout(Duration::from_millis(50)),
            Ok(WorkerEvt::FormatChanged {
                bit_perfect: false,
                ..
            })
        )
    });
    assert!(
        saw_processed,
        "enabling EQ must re-emit Format as processed"
    );

    // Disable EQ → expect FormatChanged with bit_perfect = true again.
    wcmd_tx
        .send(WorkerCmd::SetEq(lyra_core::EqConfig::default()))
        .unwrap();
    let saw_bitperfect = wait_until(Duration::from_secs(3), || {
        matches!(
            wevt_rx.recv_timeout(Duration::from_millis(50)),
            Ok(WorkerEvt::FormatChanged {
                bit_perfect: true,
                ..
            })
        )
    });
    assert!(
        saw_bitperfect,
        "disabling EQ must re-emit Format as bit-perfect"
    );

    wcmd_tx.send(WorkerCmd::Shutdown).unwrap();
    join.join().unwrap();
}

// --- VU metering ----------------------------------------------------------

/// Build an interleaved S16 stereo buffer where every left sample is `l` and every
/// right sample is `r`, `frames` long.
fn s16_stereo_const(l: i16, r: i16, frames: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(frames * 4);
    for _ in 0..frames {
        out.extend_from_slice(&l.to_le_bytes());
        out.extend_from_slice(&r.to_le_bytes());
    }
    out
}

/// A full-scale constant per channel: peak and RMS both ≈ the channel's magnitude.
/// Left at negative full scale (exactly 1.0), right at half scale (0.5).
#[test]
fn meter_full_scale_peak_and_rms() {
    use crate::worker::meter_accumulate;
    let spec = PcmSpec {
        rate: 48_000,
        channels: 2,
        bits_valid: 16,
        format: SampleFormat::S16,
    };
    let buf = s16_stereo_const(i16::MIN, -16_384, 200); // L = -1.0, R = -0.5
    let mut peak = [0.0f32; 2];
    let mut sumsq = [0.0f64; 2];
    let frames = meter_accumulate(&buf, spec, &mut peak, &mut sumsq);
    assert_eq!(frames, 200);
    assert!((peak[0] - 1.0).abs() < 0.01, "L peak {} ~ 1.0", peak[0]);
    assert!((peak[1] - 0.5).abs() < 0.01, "R peak {} ~ 0.5", peak[1]);
    let rms = [
        (sumsq[0] / frames as f64).sqrt(),
        (sumsq[1] / frames as f64).sqrt(),
    ];
    assert!((rms[0] - 1.0).abs() < 0.01, "L rms {} ~ 1.0", rms[0]);
    assert!((rms[1] - 0.5).abs() < 0.01, "R rms {} ~ 0.5", rms[1]);
}

/// Silence meters to exactly zero peak and RMS on both channels.
#[test]
fn meter_silence_is_zero() {
    use crate::worker::meter_accumulate;
    let spec = PcmSpec {
        rate: 48_000,
        channels: 2,
        bits_valid: 16,
        format: SampleFormat::S16,
    };
    let buf = s16_stereo_const(0, 0, 128);
    let mut peak = [0.0f32; 2];
    let mut sumsq = [0.0f64; 2];
    let frames = meter_accumulate(&buf, spec, &mut peak, &mut sumsq);
    assert_eq!(frames, 128);
    assert_eq!(peak, [0.0, 0.0]);
    assert_eq!(sumsq, [0.0, 0.0]);
}

/// Mono fans its single channel into both meter lanes.
#[test]
fn meter_mono_duplicates_into_both_lanes() {
    use crate::worker::meter_accumulate;
    let spec = PcmSpec {
        rate: 44_100,
        channels: 1,
        bits_valid: 16,
        format: SampleFormat::S16,
    };
    let mut buf = Vec::new();
    for _ in 0..64 {
        buf.extend_from_slice(&i16::MIN.to_le_bytes()); // -1.0
    }
    let mut peak = [0.0f32; 2];
    let mut sumsq = [0.0f64; 2];
    let frames = meter_accumulate(&buf, spec, &mut peak, &mut sumsq);
    assert_eq!(frames, 64);
    assert!(
        (peak[0] - 1.0).abs() < 0.01 && (peak[1] - 1.0).abs() < 0.01,
        "mono → both lanes"
    );
    assert!(
        (sumsq[0] - sumsq[1]).abs() < 1e-9,
        "both lanes equal for mono"
    );
}

#[test]
fn looped_queue_next_plays_all_passes_of_next_track() {
    let mut table = HashMap::new();
    table.insert(
        tref("t1", None),
        TrackSpec {
            image_key: "t1".into(),
            image_total: Some(120_000),
            virtual_start: 0,
            virtual_end: Some(120_000),
            spec: SPEC,
        },
    );
    table.insert(
        tref("t2", None),
        TrackSpec {
            image_key: "t2".into(),
            image_total: Some(6_000),
            virtual_start: 0,
            virtual_end: Some(6_000),
            spec: SPEC,
        },
    );
    let (_h, engine, rx) = Harness::build(table, None, true);
    engine.send(EngineCommand::SetQueue(vec![
        tref("t1", None),
        tref("t2", None),
    ]));
    engine.send(EngineCommand::SetQueueLoops(vec![2, 2]));
    engine.send(EngineCommand::PlayAt(0));

    let started_t1 = collect_until(&rx, Duration::from_secs(2), |e| {
        matches!(e, EngineEvent::State(PlayState::Playing))
    });
    assert!(
        started_t1
            .iter()
            .any(|e| matches!(e, EngineEvent::Track(info) if info.track.path == "t1")),
        "started_t1={started_t1:?}"
    );

    // 1st Next steps to pass 2/2 of t1; 2nd Next advances to t2 (1/2 -> 2/2).
    engine.send(EngineCommand::Next);
    let t1_pass2 = collect_until(&rx, Duration::from_secs(2), |e| {
        matches!(
            e,
            EngineEvent::LoopPass {
                index: 0,
                pass: 2,
                total: 2
            }
        )
    });
    assert!(t1_pass2.iter().any(|e| matches!(
        e,
        EngineEvent::LoopPass {
            index: 0,
            pass: 2,
            total: 2
        }
    )));

    engine.send(EngineCommand::Next);

    let events = collect_until(&rx, Duration::from_secs(4), |e| {
        matches!(e, EngineEvent::State(PlayState::Stopped))
    });
    let t2_tracks: Vec<_> = events
        .iter()
        .filter(|e| matches!(e, EngineEvent::Track(info) if info.track.path == "t2"))
        .collect();
    let t2_passes: Vec<_> = events
        .iter()
        .filter_map(|e| match e {
            EngineEvent::LoopPass {
                index: 1,
                pass,
                total,
            } => Some((*pass, *total)),
            _ => None,
        })
        .collect();
    assert!(
        !events.iter().any(|e| matches!(e, EngineEvent::Error(_))),
        "no error events: {events:?}"
    );
    assert_eq!(
        t2_passes,
        vec![(1, 2), (2, 2)],
        "expected both passes of t2, tracks={t2_tracks:?}, events={events:?}"
    );
    engine.shutdown();
}

mod more;
