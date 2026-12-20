//! Behaviour tests for the offline (file) sink and the [`AudioSink`] trait defaults.
//!
//! Only the offline sink is exercised: the WASAPI factory opens a real endpoint, so
//! it is built (to check it is lazy) but never invoked.

use lyra_core::{DsdRate, DsdSpec};

use super::*;

fn temp_file(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("lyra-engine-sink-{}-{name}.bin", std::process::id()))
}

fn spec(format: SampleFormat, bits: u8, channels: u16) -> StreamSpec {
    StreamSpec::Pcm(PcmSpec { rate: 48_000, channels, bits_valid: bits, format })
}

#[test]
fn offline_factory_reports_io_error_when_the_file_cannot_be_created() {
    let bad = std::env::temp_dir().join("lyra-engine-no-such-dir").join("x").join("tap.bin");
    match offline_sink_factory(bad) {
        Err(LyraError::Io(m)) => assert!(m.contains("creating offline tap"), "{m}"),
        other => panic!("expected Io error, got ok={}", other.is_ok()),
    }
}

#[test]
fn offline_factory_rejects_raw_dsd_but_accepts_pcm() {
    let path = temp_file("dsd");
    let mut factory = offline_sink_factory(path.clone()).unwrap();
    let dsd = StreamSpec::Dsd(DsdSpec { rate: DsdRate::Dsd64, channels: 2, msb_first: true });
    match factory(&dsd) {
        Err(LyraError::Device(m)) => assert!(m.contains("not a raw DSD spec"), "{m}"),
        other => panic!("expected Device error, got ok={}", other.is_ok()),
    }
    let s = spec(SampleFormat::S16, 16, 2);
    let sink = factory(&s).unwrap();
    assert_eq!(sink.negotiated(), s);
    drop(sink);
    drop(factory);
    let _ = std::fs::remove_file(path);
}

#[test]
fn offline_sink_writes_whole_frames_only_and_counts_them() {
    let path = temp_file("frames");
    let mut factory = offline_sink_factory(path.clone()).unwrap();
    // 16-bit stereo: 4 bytes per frame.
    let mut sink = factory(&spec(SampleFormat::S16, 16, 2)).unwrap();
    assert_eq!(sink.frames_played(), 0);

    let accepted = sink.push(&[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert_eq!(accepted, 8, "the trailing 2 bytes do not make a frame and are returned");
    assert_eq!(sink.frames_played(), 2);
    assert_eq!(sink.push(&[0xAA, 0xBB, 0xCC]), 0, "less than one frame is not consumed");
    assert_eq!(sink.push(&[]), 0);
    assert_eq!(sink.frames_played(), 2);
    assert_eq!(sink.push(&[11, 12, 13, 14]), 4);
    assert_eq!(sink.frames_played(), 3);

    sink.flush(); // no-op offline: everything written so far stays in the file
    assert_eq!(sink.underruns(), 0);
    assert!(!sink.device_lost());
    drop(sink);
    drop(factory);
    assert_eq!(std::fs::read(&path).unwrap(), vec![1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13, 14]);
    let _ = std::fs::remove_file(path);
}

#[test]
fn offline_sinks_from_one_factory_share_one_continuous_file() {
    // A gapless/spec-change join opens a second sink: bytes continue in the same file,
    // while each sink counts its own frames.
    let path = temp_file("join");
    let mut factory = offline_sink_factory(path.clone()).unwrap();
    let mut a = factory(&spec(SampleFormat::S16, 16, 1)).unwrap(); // 2 bytes/frame
    assert_eq!(a.push(&[1, 2, 3, 4]), 4);
    let mut b = factory(&spec(SampleFormat::S24, 24, 2)).unwrap(); // 6 bytes/frame
    assert_eq!(b.push(&[5, 6, 7, 8, 9, 10, 11]), 6);
    assert_eq!((a.frames_played(), b.frames_played()), (2, 1));
    drop((a, b, factory));
    assert_eq!(std::fs::read(&path).unwrap(), vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    let _ = std::fs::remove_file(path);
}

#[test]
fn offline_sink_is_bit_perfect_unless_the_container_is_float() {
    let path = temp_file("bp");
    let mut factory = offline_sink_factory(path.clone()).unwrap();
    for (fmt, bits, expect) in [
        (SampleFormat::S16, 16, true),
        (SampleFormat::S24, 24, true),
        (SampleFormat::S32, 32, true),
        (SampleFormat::F32, 32, false),
    ] {
        let sink = factory(&spec(fmt, bits, 2)).unwrap();
        assert_eq!(sink.is_bit_perfect(), expect, "{fmt:?}");
    }
    drop(factory);
    let _ = std::fs::remove_file(path);
}

#[test]
fn trait_defaults_describe_a_silent_offline_device() {
    let path = temp_file("defaults");
    let mut factory = offline_sink_factory(path.clone()).unwrap();
    let sink = factory(&spec(SampleFormat::S16, 16, 2)).unwrap();
    assert_eq!(sink.open_device_id(), "");
    assert_eq!(sink.open_device_name(), "");
    assert_eq!(sink.underruns_raw(), 0);
    assert_eq!(sink.underruns_suppressed(), 0);
    // No-op hooks must be callable without effect.
    sink.set_active(true);
    sink.mark_primed();
    sink.set_paused(true);
    sink.set_paused(false);
    assert_eq!(sink.frames_played(), 0);
    drop(sink);
    drop(factory);
    let _ = std::fs::remove_file(path);
}

#[test]
fn wasapi_factory_is_lazy_and_does_not_open_a_device_when_built() {
    // Constructing the factory only captures configuration; no endpoint is touched
    // until it is invoked (which this test deliberately never does).
    let factory = wasapi_sink_factory(
        DeviceId::Default,
        OutputMode::WasapiShared,
        OutputOptions { tap_path: None, allow_poll_fallback: false },
    );
    drop(factory);
}
