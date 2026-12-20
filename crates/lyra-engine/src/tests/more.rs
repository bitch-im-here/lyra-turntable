//! Fault-injection and queue/loop tests for the control and worker threads, plus
//! end-to-end runs of the **real** decoder-backed source into the offline file sink.
//!
//! Everything is in-memory or a private temp file: no audio device is opened. The
//! real source gets its device capabilities injected so it never probes hardware.

use std::path::{Path, PathBuf};

use lyra_core::{CrossfeedConfig, DsdRate, DsdSpec, EqConfig};

use super::*;
use crate::sink::offline_sink_factory;

// --- fakes -------------------------------------------------------------------------

/// A decoder wrapper that fails `seek` and/or `read` on demand.
struct FaultDecoder {
    inner: Box<dyn Decoder>,
    fail_seek: bool,
    fail_read: bool,
}

impl Decoder for FaultDecoder {
    fn spec(&self) -> StreamSpec {
        self.inner.spec()
    }
    fn total_frames(&self) -> Option<u64> {
        self.inner.total_frames()
    }
    fn seek(&mut self, frame: u64) -> Result<u64> {
        if self.fail_seek {
            return Err(LyraError::Decode("seek boom".into()));
        }
        self.inner.seek(frame)
    }
    fn read(&mut self, out: &mut Vec<u8>) -> Result<usize> {
        if self.fail_read {
            return Err(LyraError::Decode("read boom".into()));
        }
        self.inner.read(out)
    }
    fn tags(&self) -> &TagMap {
        self.inner.tags()
    }
}

/// A [`MockSource`] that fails on paths containing `bad-resolve` / `bad-open`, hands
/// out faulty decoders for `bad-seek` / `bad-read`, and counts `invalidate_caps`.
struct FaultSource {
    inner: MockSource,
    invalidations: Arc<AtomicUsize>,
}

impl Source for FaultSource {
    fn resolve(&mut self, track: &TrackRef) -> Result<Resolved> {
        if track.path.contains("bad-resolve") {
            return Err(LyraError::Decode(format!("resolve failed: {}", track.path)));
        }
        self.inner.resolve(track)
    }
    fn open(&mut self, track: &TrackRef, resolved: &Resolved) -> Result<Opened> {
        if track.path.contains("bad-open") {
            return Err(LyraError::Decode(format!("open failed: {}", track.path)));
        }
        let mut opened = self.inner.open(track, resolved)?;
        let fail_seek = track.path.contains("bad-seek");
        let fail_read = track.path.contains("bad-read");
        if fail_seek || fail_read {
            opened.decoder = Box::new(FaultDecoder { inner: opened.decoder, fail_seek, fail_read });
        }
        Ok(opened)
    }
    fn invalidate_caps(&mut self) {
        self.invalidations.fetch_add(1, Ordering::Relaxed);
    }
}

/// A sink that consumes instantly, reports a named endpoint and a test-driven
/// "device lost" flag.
struct ProbeSink {
    spec: StreamSpec,
    bpf: usize,
    played: u64,
    lost: Arc<AtomicBool>,
}

impl AudioSink for ProbeSink {
    fn negotiated(&self) -> StreamSpec {
        self.spec
    }
    fn is_bit_perfect(&self) -> bool {
        true
    }
    fn open_device_id(&self) -> &str {
        "endpoint-1"
    }
    fn open_device_name(&self) -> &str {
        "Test Speakers"
    }
    fn push(&mut self, bytes: &[u8]) -> usize {
        let whole = (bytes.len() / self.bpf) * self.bpf;
        self.played += (whole / self.bpf) as u64;
        whole
    }
    fn flush(&mut self) {}
    fn frames_played(&self) -> u64 {
        self.played
    }
    fn underruns(&self) -> u64 {
        0
    }
    fn device_lost(&self) -> bool {
        self.lost.load(Ordering::Relaxed)
    }
}

fn probe_sink_factory(lost: Arc<AtomicBool>) -> crate::sink::SinkFactory {
    Box::new(move |spec: &StreamSpec| {
        let bpf = match spec {
            StreamSpec::Pcm(p) => p.bytes_per_frame(),
            StreamSpec::Dsd(_) => 1,
        };
        Ok(Box::new(ProbeSink { spec: *spec, bpf, played: 0, lost: lost.clone() }) as Box<dyn AudioSink>)
    })
}

/// An engine over a [`FaultSource`] (every track `total` frames) and the given sink.
fn fault_engine(
    total: Option<u64>,
    table: HashMap<TrackRef, TrackSpec>,
    sink: crate::sink::SinkFactory,
) -> (EngineHandle, Receiver<EngineEvent>, Arc<AtomicUsize>) {
    let invalidations = Arc::new(AtomicUsize::new(0));
    let source = Box::new(FaultSource {
        inner: MockSource { table, default_total: total, opens: Arc::new(AtomicUsize::new(0)) },
        invalidations: invalidations.clone(),
    });
    let (engine, rx) = Engine::with_factories(source, sink, TEST_PREROLL);
    (engine, rx, invalidations)
}

/// Consume events until `pred` matches (returning it) or the timeout elapses.
fn wait_event(
    rx: &Receiver<EngineEvent>,
    timeout: Duration,
    pred: impl Fn(&EngineEvent) -> bool,
) -> Option<EngineEvent> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(ev) if pred(&ev) => return Some(ev),
            Ok(_) | Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return None,
        }
    }
    None
}

const T: Duration = Duration::from_secs(5);

fn lost_flag() -> Arc<AtomicBool> {
    Arc::new(AtomicBool::new(false))
}

fn error_text(ev: &EngineEvent) -> String {
    match ev {
        EngineEvent::Error(e) => e.to_string(),
        other => panic!("not an error: {other:?}"),
    }
}

fn is_error(e: &EngineEvent) -> bool {
    matches!(e, EngineEvent::Error(_))
}

fn is_state(s: PlayState) -> impl Fn(&EngineEvent) -> bool {
    move |e| matches!(e, EngineEvent::State(x) if *x == s)
}

// --- open / decode failures -----------------------------------------------------------

#[test]
fn failed_open_reports_error_then_skips_to_the_next_track() {
    let (engine, rx, _) = fault_engine(Some(2048), HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(queue(&["bad-open.flac", "good.flac"]));
    engine.send(EngineCommand::Play);
    let events = collect_until(&rx, T, is_state(PlayState::Stopped));
    let errors: Vec<String> = events.iter().filter(|e| is_error(e)).map(error_text).collect();
    assert_eq!(errors.len(), 1, "{events:?}");
    assert!(errors[0].contains("open failed: bad-open.flac"), "{errors:?}");
    assert_eq!(track_paths(&events), vec!["good.flac"], "the failed track is skipped");
    engine.shutdown();
}

#[test]
fn failed_resolve_of_the_only_track_reports_error_and_engine_stays_usable() {
    let (engine, rx, _) = fault_engine(Some(2048), HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(queue(&["bad-resolve.flac"]));
    engine.send(EngineCommand::Play);
    let ev = wait_event(&rx, T, is_error).expect("error event");
    assert!(error_text(&ev).contains("resolve failed"), "{ev:?}");

    engine.send(queue(&["ok.flac"]));
    engine.send(EngineCommand::Play);
    assert!(wait_event(&rx, T, is_track("ok.flac", None)).is_some());
    engine.shutdown();
}

#[test]
fn sink_open_failure_is_reported_as_the_device_error() {
    let sink: crate::sink::SinkFactory = Box::new(|_| Err(LyraError::Device("no endpoint".into())));
    let (engine, rx, _) = fault_engine(Some(2048), HashMap::new(), sink);
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);
    let ev = wait_event(&rx, T, is_error).expect("error event");
    assert!(matches!(&ev, EngineEvent::Error(LyraError::Device(m)) if m == "no endpoint"), "{ev:?}");
    assert!(
        !collect_until(&rx, Duration::from_millis(300), |_| false)
            .iter()
            .any(|e| matches!(e, EngineEvent::Track(_))),
        "no Track event for a track that never opened"
    );
    engine.shutdown();
}

/// A sink whose negotiated format is raw DSD, which the PCM path must refuse.
struct DsdSink;

impl AudioSink for DsdSink {
    fn negotiated(&self) -> StreamSpec {
        StreamSpec::Dsd(DsdSpec { rate: DsdRate::Dsd64, channels: 2, msb_first: true })
    }
    fn is_bit_perfect(&self) -> bool {
        true
    }
    fn push(&mut self, bytes: &[u8]) -> usize {
        bytes.len()
    }
    fn flush(&mut self) {}
    fn frames_played(&self) -> u64 {
        0
    }
    fn underruns(&self) -> u64 {
        0
    }
    fn device_lost(&self) -> bool {
        false
    }
}

#[test]
fn device_that_negotiates_a_dsd_stream_is_rejected() {
    let sink: crate::sink::SinkFactory = Box::new(|_| Ok(Box::new(DsdSink) as Box<dyn AudioSink>));
    let (engine, rx, _) = fault_engine(Some(2048), HashMap::new(), sink);
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);
    let ev = wait_event(&rx, T, is_error).expect("error event");
    assert!(error_text(&ev).contains("negotiated a DSD stream"), "{ev:?}");
    engine.shutdown();
}

#[test]
fn reopening_the_device_for_a_new_spec_can_fail() {
    let mut table = HashMap::new();
    table.insert(
        tref("b.flac", None),
        TrackSpec { image_key: "b".into(), image_total: Some(2048), virtual_start: 0, virtual_end: Some(2048), spec: SPEC_96 },
    );
    let opens = Arc::new(AtomicUsize::new(0));
    let opens_c = opens.clone();
    let sink: crate::sink::SinkFactory = Box::new(move |spec: &StreamSpec| {
        if opens_c.fetch_add(1, Ordering::Relaxed) >= 1 {
            return Err(LyraError::Device("no 96k".into()));
        }
        let bpf = match spec {
            StreamSpec::Pcm(p) => p.bytes_per_frame(),
            StreamSpec::Dsd(_) => 1,
        };
        Ok(Box::new(ProbeSink { spec: *spec, bpf, played: 0, lost: lost_flag() }) as Box<dyn AudioSink>)
    });
    let (engine, rx, _) = fault_engine(Some(2048), table, sink);
    engine.send(queue(&["a.flac", "b.flac"]));
    engine.send(EngineCommand::Play);
    let ev = wait_event(&rx, T, is_error).expect("re-open error");
    assert!(matches!(&ev, EngineEvent::Error(LyraError::Device(m)) if m == "no 96k"), "{ev:?}");
    assert!(opens.load(Ordering::Relaxed) >= 2);
    engine.shutdown();
}

#[test]
fn preloading_a_bad_next_track_reports_the_error() {
    for bad in ["bad-resolve.flac", "bad-open.flac"] {
        let (engine, rx, _) = fault_engine(Some(2048), HashMap::new(), probe_sink_factory(lost_flag()));
        engine.send(queue(&["a.flac", bad]));
        engine.send(EngineCommand::Play);
        let ev = wait_event(&rx, T, is_error).expect("preload error");
        assert!(error_text(&ev).contains(bad), "{bad}: {ev:?}");
        engine.shutdown();
    }
}

#[test]
fn decoder_read_error_is_reported() {
    let (engine, rx, _) = fault_engine(None, HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(queue(&["bad-read.flac"]));
    engine.send(EngineCommand::Play);
    let ev = wait_event(&rx, T, is_error).expect("read error");
    assert!(error_text(&ev).contains("read boom"), "{ev:?}");
    engine.shutdown();
}

#[test]
fn seek_error_is_reported() {
    let (engine, rx, _) = fault_engine(None, HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(queue(&["bad-seek.flac"]));
    engine.send(EngineCommand::Play);
    assert!(wait_event(&rx, T, is_state(PlayState::Playing)).is_some());
    engine.send(EngineCommand::Seek(1000));
    let ev = wait_event(&rx, T, is_error).expect("seek error");
    assert!(error_text(&ev).contains("seek boom"), "{ev:?}");
    engine.shutdown();
}

// --- device events -------------------------------------------------------------------------

#[test]
fn opening_a_named_endpoint_emits_device_opened() {
    let (engine, rx, _) = fault_engine(None, HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);
    let ev = wait_event(&rx, T, |e| matches!(e, EngineEvent::DeviceOpened { .. })).expect("DeviceOpened");
    assert!(
        matches!(&ev, EngineEvent::DeviceOpened { device_id, device_name }
            if device_id == "endpoint-1" && device_name == "Test Speakers"),
        "{ev:?}"
    );
    engine.shutdown();
}

#[test]
fn losing_the_device_pauses_playback_and_drops_cached_caps() {
    let lost = lost_flag();
    let (engine, rx, invalidations) = fault_engine(None, HashMap::new(), probe_sink_factory(lost.clone()));
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);
    assert!(wait_event(&rx, T, is_state(PlayState::Playing)).is_some());
    lost.store(true, Ordering::Relaxed);
    assert!(
        wait_event(&rx, T, is_state(PlayState::Paused)).is_some(),
        "a pulled device pauses (keeps position), it does not stop"
    );
    assert!(wait_until(T, || invalidations.load(Ordering::Relaxed) == 1));
    engine.shutdown();
    assert_eq!(invalidations.load(Ordering::Relaxed), 1, "device loss is reported once");
}

// --- live DSP commands ------------------------------------------------------------------------

#[test]
fn live_gain_eq_and_crossfeed_commands_flip_the_bit_perfect_badge() {
    let (engine, rx, _) = fault_engine(None, HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::Play);
    let fmt = |want: bool| {
        move |e: &EngineEvent| matches!(e, EngineEvent::Format { bit_perfect, .. } if *bit_perfect == want)
    };
    assert!(wait_event(&rx, T, fmt(true)).is_some(), "starts bit-perfect");

    engine.send(EngineCommand::SetGain(-6.0));
    assert!(wait_event(&rx, T, fmt(false)).is_some(), "digital gain => processed");
    engine.send(EngineCommand::SetGain(0.0));
    assert!(wait_event(&rx, T, fmt(true)).is_some(), "gain 0 => bit-perfect again");

    engine.send(EngineCommand::SetEq(EqConfig { enabled: true, ..EqConfig::default() }));
    assert!(wait_event(&rx, T, fmt(false)).is_some(), "EQ on => processed");
    engine.send(EngineCommand::SetEq(EqConfig::default()));
    assert!(wait_event(&rx, T, fmt(true)).is_some(), "EQ off => bit-perfect");

    engine.send(EngineCommand::SetCrossfeed(CrossfeedConfig { enabled: true, ..Default::default() }));
    assert!(wait_event(&rx, T, fmt(false)).is_some(), "crossfeed on => processed");
    engine.send(EngineCommand::SetCrossfeed(CrossfeedConfig::default()));
    assert!(wait_event(&rx, T, fmt(true)).is_some(), "crossfeed off => bit-perfect");
    engine.shutdown();
}

// --- queue, loops and playlist rows ----------------------------------------------------------

/// A 3-track cue sheet (its image does not exist: only the track count matters here).
fn write_cue(name: &str) -> (PathBuf, String) {
    let path = std::env::temp_dir().join(format!("lyra-engine-ctl-{}-{name}.cue", std::process::id()));
    let text = "FILE \"missing.wav\" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 01 00:01:00\n  TRACK 03 AUDIO\n    INDEX 01 00:02:00\n";
    std::fs::write(&path, text).unwrap();
    let s = path.to_string_lossy().into_owned();
    (path, s)
}

fn is_track(path: &str, sub: Option<u32>) -> impl Fn(&EngineEvent) -> bool {
    let path = path.to_string();
    move |e| matches!(e, EngineEvent::Track(i) if i.track.path == path && i.track.subtrack == sub)
}

fn loop_pass(index: usize, pass: u32, total: u32) -> impl Fn(&EngineEvent) -> bool {
    move |e| {
        matches!(e, EngineEvent::LoopPass { index: i, pass: p, total: t }
            if *i == index && *p == pass && *t == total)
    }
}

#[test]
fn playlist_rows_map_to_expanded_cue_entries_and_out_of_range_is_an_error() {
    let (cue_path, cue) = write_cue("rows");
    let (engine, rx, _) = fault_engine(None, HashMap::new(), probe_sink_factory(lost_flag()));
    // Row 0 is the cue (3 virtual tracks), row 1 a plain file => queue index 3.
    engine.send(EngineCommand::SetQueue(vec![TrackRef::file(cue.clone()), TrackRef::file("y.flac")]));
    engine.send(EngineCommand::PlayAtPlaylistRow(1));
    assert!(wait_event(&rx, T, is_track("y.flac", None)).is_some());
    engine.send(EngineCommand::PlayAtPlaylistRow(0));
    assert!(wait_event(&rx, T, is_track(&cue, Some(0))).is_some(), "row 0 starts at its first virtual track");

    engine.send(EngineCommand::PlayAtPlaylistRow(5));
    let ev = wait_event(&rx, T, is_error).expect("range error");
    assert!(
        matches!(&ev, EngineEvent::Error(LyraError::InvalidState(m))
            if m == "Playlist row 5 out of range (playlist len 2)"),
        "{ev:?}"
    );
    engine.shutdown();
    let _ = std::fs::remove_file(cue_path);
}

#[test]
fn sync_queue_order_keeps_the_position_inside_an_expanded_cue() {
    let (cue_path, cue) = write_cue("sync");
    let (engine, rx, _) = fault_engine(None, HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(EngineCommand::SetQueue(vec![TrackRef::file(cue.clone()), TrackRef::file("y.flac")]));
    engine.send(EngineCommand::PlayAt(1)); // cue virtual track 1
    assert!(wait_event(&rx, T, is_track(&cue, Some(1))).is_some());

    // The cue moves behind y.flac; the current row (source index 1) stays on its
    // second virtual track, so Next must reach the third.
    engine.send(EngineCommand::SyncQueueOrder {
        queue: vec![TrackRef::file("y.flac"), TrackRef::file(cue.clone())],
        loops: vec![1, 1],
        current_index: Some(1),
    });
    engine.send(EngineCommand::Next);
    assert!(wait_event(&rx, T, is_track(&cue, Some(2))).is_some());
    engine.shutdown();
    let _ = std::fs::remove_file(cue_path);
}

#[test]
fn sync_queue_order_falls_back_to_the_first_expanded_entry_when_the_offset_no_longer_fits() {
    let (cue_path, cue) = write_cue("syncfb");
    let (engine, rx, _) = fault_engine(None, HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(EngineCommand::SetQueue(vec![TrackRef::file(cue.clone()), TrackRef::file("y.flac")]));
    engine.send(EngineCommand::PlayAt(2)); // third virtual track: offset 2 inside source 0
    assert!(wait_event(&rx, T, is_track(&cue, Some(2))).is_some());

    // Both sources are now single tracks; source 1 (z) is at expanded index 1, and
    // 1 + offset(2) does not exist, so the index must fall back to 1.
    engine.send(EngineCommand::SyncQueueOrder {
        queue: vec![TrackRef::file("y.flac"), TrackRef::file("z.flac")],
        loops: vec![1, 1],
        current_index: Some(1),
    });
    engine.send(EngineCommand::Prev);
    assert!(wait_event(&rx, T, is_track("y.flac", None)).is_some(), "Prev from z lands on y");
    engine.shutdown();
    let _ = std::fs::remove_file(cue_path);
}

#[test]
fn loop_commands_report_clamped_totals_and_prev_walks_back_through_passes() {
    let (engine, rx, _) = fault_engine(None, HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(queue(&["a.flac", "b.flac", "c.flac", "d.flac"]));
    engine.send(EngineCommand::SetQueueLoops(vec![0, 2, 2, 1]));
    engine.send(EngineCommand::Play);
    assert!(wait_event(&rx, T, is_track("a.flac", None)).is_some());

    // Loops of 500 clamp to 99; the event is forced even though the pass is 1.
    engine.send(EngineCommand::SetTrackLoop { index: 0, loops: 500 });
    assert!(wait_event(&rx, T, loop_pass(0, 1, 99)).is_some());
    engine.send(EngineCommand::SetTrackLoop { index: 0, loops: 1 });
    // Setting a loop for a row past the table grows it without disturbing playback.
    engine.send(EngineCommand::SetTrackLoop { index: 5, loops: 3 });

    engine.send(EngineCommand::PlayAt(1));
    assert!(wait_event(&rx, T, loop_pass(1, 1, 2)).is_some());
    engine.send(EngineCommand::Next);
    assert!(wait_event(&rx, T, loop_pass(1, 2, 2)).is_some(), "Next steps through pass 2/2");
    engine.send(EngineCommand::Prev);
    assert!(wait_event(&rx, T, loop_pass(1, 1, 2)).is_some(), "Prev steps back to pass 1/2");
    engine.send(EngineCommand::Prev);
    assert!(wait_event(&rx, T, is_track("a.flac", None)).is_some(), "Prev at pass 1 leaves the track");
    engine.shutdown();
}

#[test]
fn prev_from_a_later_track_enters_the_previous_track_on_its_last_pass() {
    let (engine, rx, _) = fault_engine(None, HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(queue(&["a.flac", "b.flac"]));
    engine.send(EngineCommand::SetQueueLoops(vec![3, 1]));
    engine.send(EngineCommand::PlayAt(1));
    assert!(wait_event(&rx, T, is_track("b.flac", None)).is_some());
    engine.send(EngineCommand::Prev);
    assert!(wait_event(&rx, T, loop_pass(0, 3, 3)).is_some(), "previous track starts at its last pass");
    engine.shutdown();
}

#[test]
fn update_queue_follows_the_playing_track_or_stops_when_it_is_gone() {
    let (engine, rx, _) = fault_engine(None, HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(queue(&["a.flac", "b.flac"]));
    engine.send(EngineCommand::Play);
    assert!(wait_event(&rx, T, is_track("a.flac", None)).is_some());

    // "a" moves to index 1: Next must now reach "c", the entry after it.
    engine.send(EngineCommand::UpdateQueue(vec![
        TrackRef::file("x.flac"),
        TrackRef::file("a.flac"),
        TrackRef::file("c.flac"),
    ]));
    engine.send(EngineCommand::Next);
    assert!(wait_event(&rx, T, is_track("c.flac", None)).is_some());

    // The playing track is removed: playback stops.
    engine.send(EngineCommand::UpdateQueue(vec![TrackRef::file("x.flac")]));
    assert!(wait_event(&rx, T, is_state(PlayState::Stopped)).is_some());
    engine.shutdown();
}

#[test]
fn a_looped_track_replays_each_pass_when_it_ends_naturally() {
    let (engine, rx, _) = fault_engine(Some(2048), HashMap::new(), probe_sink_factory(lost_flag()));
    engine.send(queue(&["a.flac"]));
    engine.send(EngineCommand::SetQueueLoops(vec![3]));
    engine.send(EngineCommand::Play);
    let events = collect_until(&rx, T, is_state(PlayState::Stopped));
    let passes: Vec<u32> = events
        .iter()
        .filter_map(|e| match e {
            EngineEvent::LoopPass { index: 0, pass, total: 3 } => Some(*pass),
            _ => None,
        })
        .collect();
    assert_eq!(passes, vec![1, 2, 3], "{events:?}");
    engine.shutdown();
}

// --- real source -> offline file sink, end to end ------------------------------------------------

fn tmp(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("lyra-engine-e2e-{}-{name}", std::process::id()))
}

/// 16-bit stereo 44.1 kHz WAV, frame `f` = `f as i16` in both channels.
fn ramp_wav_bytes(frames: u32) -> Vec<u8> {
    let data_len = frames * 4;
    let mut v = Vec::new();
    v.extend_from_slice(b"RIFF");
    v.extend_from_slice(&(36 + data_len).to_le_bytes());
    v.extend_from_slice(b"WAVEfmt ");
    v.extend_from_slice(&16u32.to_le_bytes());
    v.extend_from_slice(&1u16.to_le_bytes());
    v.extend_from_slice(&2u16.to_le_bytes());
    v.extend_from_slice(&44_100u32.to_le_bytes());
    v.extend_from_slice(&(44_100u32 * 4).to_le_bytes());
    v.extend_from_slice(&4u16.to_le_bytes());
    v.extend_from_slice(&16u16.to_le_bytes());
    v.extend_from_slice(b"data");
    v.extend_from_slice(&data_len.to_le_bytes());
    for f in 0..frames {
        let s = (f as i16).to_le_bytes();
        v.extend_from_slice(&s);
        v.extend_from_slice(&s);
    }
    v
}

fn real_engine(offline: &Path, dop: bool, dsp: bool) -> (EngineHandle, Receiver<EngineEvent>) {
    let source = crate::source::tests::injected_source(dop, dsp);
    Engine::with_factories(source, offline_sink_factory(offline.to_path_buf()).unwrap(), TEST_PREROLL)
}

#[test]
fn real_pcm_file_reaches_the_offline_sink_byte_for_byte() {
    let wav = tmp("pcm.wav");
    let out = tmp("pcm.bin");
    std::fs::write(&wav, ramp_wav_bytes(3000)).unwrap();
    let (engine, rx) = real_engine(&out, false, false);
    engine.send(EngineCommand::SetQueue(vec![TrackRef::file(wav.to_string_lossy())]));
    engine.send(EngineCommand::Play);
    let events = collect_until(&rx, T, is_state(PlayState::Stopped));
    engine.shutdown();

    assert!(events.iter().any(|e| matches!(e, EngineEvent::Format { bit_perfect: true, .. })), "{events:?}");
    assert!(events.iter().any(|e| matches!(e, EngineEvent::Position { frame: 3000 })), "{events:?}");
    let expect: Vec<u8> = ramp_wav_bytes(3000)[44..].to_vec();
    assert!(std::fs::read(&out).unwrap() == expect, "offline capture equals the decoded samples");
    let _ = std::fs::remove_file(wav);
    let _ = std::fs::remove_file(out);
}

#[test]
fn adjacent_cue_tracks_of_one_image_play_gaplessly_through_the_real_source() {
    let wav = tmp("cue.wav");
    let cue = tmp("cue.cue");
    let out = tmp("cue.bin");
    std::fs::write(&wav, ramp_wav_bytes(44_100 * 2)).unwrap();
    let cue_text = format!(
        "FILE \"{}\" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 01 00:01:00\n",
        wav.file_name().unwrap().to_string_lossy()
    );
    std::fs::write(&cue, cue_text).unwrap();
    let (engine, rx) = real_engine(&out, false, false);
    // The bare .cue expands to its two virtual tracks.
    engine.send(EngineCommand::SetQueue(vec![TrackRef::file(cue.to_string_lossy())]));
    engine.send(EngineCommand::Play);
    let events = collect_until(&rx, T, is_state(PlayState::Stopped));
    engine.shutdown();

    let subs: Vec<Option<u32>> = events
        .iter()
        .filter_map(|e| match e {
            EngineEvent::Track(i) => Some(i.track.subtrack),
            _ => None,
        })
        .collect();
    assert_eq!(subs, vec![Some(0), Some(1)], "{events:?}");
    let expect: Vec<u8> = ramp_wav_bytes(44_100 * 2)[44..].to_vec();
    let got = std::fs::read(&out).unwrap();
    assert_eq!(got.len(), expect.len());
    assert!(got == expect, "the join between the virtual tracks is sample-exact");
    let _ = std::fs::remove_file(wav);
    let _ = std::fs::remove_file(cue);
    let _ = std::fs::remove_file(out);
}

/// Stereo DSD64 DSF (one 8 KiB block per channel) with a deterministic pattern.
fn write_dsf(path: &Path) {
    const BLOCK: usize = 8192;
    let l: Vec<u8> = (0..BLOCK as u32).map(|i| (i * 7 + 1) as u8).collect();
    let r: Vec<u8> = (0..BLOCK as u32).map(|i| (i * 13 + 5) as u8).collect();
    let mut data = Vec::new();
    data.extend_from_slice(&l);
    data.extend_from_slice(&r);
    let data_chunk_size = data.len() as u64 + 12;
    let mut fmt = Vec::new();
    for v in [1u32, 0, 2, 2, 2_822_400, 1] {
        fmt.extend_from_slice(&v.to_le_bytes());
    }
    fmt.extend_from_slice(&((BLOCK as u64) * 8).to_le_bytes());
    fmt.extend_from_slice(&(BLOCK as u32).to_le_bytes());
    fmt.extend_from_slice(&0u32.to_le_bytes());
    let total = 28u64 + 12 + fmt.len() as u64 + data_chunk_size;
    let mut f = Vec::new();
    f.extend_from_slice(b"DSD ");
    f.extend_from_slice(&28u64.to_le_bytes());
    f.extend_from_slice(&total.to_le_bytes());
    f.extend_from_slice(&0u64.to_le_bytes());
    f.extend_from_slice(b"fmt ");
    f.extend_from_slice(&(12u64 + fmt.len() as u64).to_le_bytes());
    f.extend_from_slice(&fmt);
    f.extend_from_slice(b"data");
    f.extend_from_slice(&data_chunk_size.to_le_bytes());
    f.extend_from_slice(&data);
    std::fs::write(path, f).unwrap();
}

/// Decode the whole file with the DSD reader, as the golden source bytes.
fn read_dsd_all(path: &Path) -> (DsdSpec, Vec<u8>) {
    let mut dec = lyra_dsd::open(path).unwrap();
    let StreamSpec::Dsd(spec) = dec.spec() else { panic!("not DSD") };
    let mut all = Vec::new();
    while dec.read(&mut all).unwrap() > 0 {}
    (spec, all)
}

fn first_format(events: &[EngineEvent]) -> (StreamSpec, StreamSpec, bool) {
    events
        .iter()
        .find_map(|e| match e {
            EngineEvent::Format { source, device, bit_perfect } => Some((*source, *device, *bit_perfect)),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no Format event in {events:?}"))
}

#[test]
fn real_dsd_over_dop_is_bit_exact_against_the_packer() {
    let dsf = tmp("dop.dsf");
    let out = tmp("dop.bin");
    write_dsf(&dsf);
    let (spec, raw) = read_dsd_all(&dsf);
    let mut golden = Vec::new();
    lyra_dsd::DopPacker::new(spec).pack(&raw, &mut golden);

    let (engine, rx) = real_engine(&out, true, false);
    engine.send(EngineCommand::SetQueue(vec![TrackRef::file(dsf.to_string_lossy())]));
    engine.send(EngineCommand::Play);
    let events = collect_until(&rx, T, is_state(PlayState::Stopped));
    engine.shutdown();

    let (source, device, bit_perfect) = first_format(&events);
    assert!(matches!(source, StreamSpec::Dsd(_)));
    assert!(matches!(device, StreamSpec::Pcm(p) if p.rate == 176_400 && p.format == SampleFormat::S24));
    assert!(bit_perfect, "DoP is bit-exact DSD transport");
    let got = std::fs::read(&out).unwrap();
    assert!(!golden.is_empty());
    assert!(got == golden, "DoP words on the sink equal the packer output ({} vs {} bytes)", got.len(), golden.len());
    let _ = std::fs::remove_file(dsf);
    let _ = std::fs::remove_file(out);
}

#[test]
fn real_dsd_without_dop_is_decimated_and_flagged_processed() {
    let dsf = tmp("topcm.dsf");
    let out = tmp("topcm.bin");
    write_dsf(&dsf);
    let (engine, rx) = real_engine(&out, false, false);
    engine.send(EngineCommand::SetQueue(vec![TrackRef::file(dsf.to_string_lossy())]));
    engine.send(EngineCommand::Play);
    let events = collect_until(&rx, T, is_state(PlayState::Stopped));
    engine.shutdown();

    let (_, device, bit_perfect) = first_format(&events);
    assert!(matches!(device, StreamSpec::Pcm(p) if p.rate == 176_400 && p.bits_valid == 24));
    assert!(!bit_perfect, "DSD->PCM alters the samples");
    let got = std::fs::read(&out).unwrap();
    assert!(!got.is_empty());
    assert_eq!(got.len() % 6, 0, "whole 24-bit stereo frames");
    assert!(got.iter().any(|&b| b != 0), "audio, not silence");
    let _ = std::fs::remove_file(dsf);
    let _ = std::fs::remove_file(out);
}

#[test]
fn real_dsd_with_dsp_active_is_forced_onto_the_pcm_path_on_a_dop_device() {
    let dsf = tmp("dsp.dsf");
    let out = tmp("dsp.bin");
    write_dsf(&dsf);
    // DSP flagged active from the start on a DoP-capable device => DSD->PCM route.
    let (engine, rx) = real_engine(&out, true, true);
    engine.send(EngineCommand::SetQueue(vec![TrackRef::file(dsf.to_string_lossy())]));
    engine.send(EngineCommand::Play);
    let events = collect_until(&rx, T, is_state(PlayState::Stopped));
    engine.shutdown();
    let (_, device, bit_perfect) = first_format(&events);
    assert!(matches!(device, StreamSpec::Pcm(p) if p.rate == 176_400));
    assert!(!bit_perfect, "{events:?}");
    let got = std::fs::read(&out).unwrap();
    assert!(!got.is_empty() && got.len().is_multiple_of(6));
    let _ = std::fs::remove_file(dsf);
    let _ = std::fs::remove_file(out);
}
