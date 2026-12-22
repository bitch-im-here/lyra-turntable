//! Public-API tests: `Engine::new` in offline mode (no audio device is opened) and the
//! `EngineConfig` defaults.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use lyra_engine::{
    DeviceId, Engine, EngineCommand, EngineConfig, EngineEvent, LyraError, OutputMode, PlayState,
    TrackRef,
};

fn tmp(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("lyra-engine-pub-{}-{name}", std::process::id()))
}

/// 16-bit stereo 48 kHz WAV, frame `f` = `f as i16` in both channels.
fn ramp_wav(frames: u32) -> Vec<u8> {
    let data_len = frames * 4;
    let mut v = Vec::new();
    v.extend_from_slice(b"RIFF");
    v.extend_from_slice(&(36 + data_len).to_le_bytes());
    v.extend_from_slice(b"WAVEfmt ");
    v.extend_from_slice(&16u32.to_le_bytes());
    v.extend_from_slice(&1u16.to_le_bytes());
    v.extend_from_slice(&2u16.to_le_bytes());
    v.extend_from_slice(&48_000u32.to_le_bytes());
    v.extend_from_slice(&(48_000u32 * 4).to_le_bytes());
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

#[test]
fn config_defaults_target_the_bit_perfect_exclusive_path() {
    let c = EngineConfig::new();
    assert!(matches!(c.device, DeviceId::Default));
    assert_eq!(c.mode, OutputMode::WasapiExclusive);
    assert_eq!(c.tap_path, None);
    assert!(!c.allow_poll_fallback);
    assert_eq!(c.gapless_preroll, Duration::from_secs(5));
    assert_eq!(c.offline, None);
    assert!(!c.force_dop && !c.force_pcm);
    assert!(!c.eq.enabled);
    assert!(!c.crossfeed.enabled);
    assert_eq!(c.gain_db, 0.0);
}

#[test]
fn offline_engine_writes_the_decoded_samples_and_reports_a_bit_perfect_stream() {
    let wav = tmp("in.wav");
    let out = tmp("out.bin");
    std::fs::write(&wav, ramp_wav(5000)).unwrap();

    let (engine, rx) = Engine::new(EngineConfig {
        offline: Some(out.clone()),
        ..EngineConfig::default()
    })
    .expect("offline engine starts without any device");
    engine.send(EngineCommand::SetQueue(vec![TrackRef::file(
        wav.to_string_lossy(),
    )]));
    engine.send(EngineCommand::Play);

    let deadline = Instant::now() + Duration::from_secs(10);
    let mut events = Vec::new();
    while Instant::now() < deadline {
        if let Ok(ev) = rx.recv_timeout(Duration::from_millis(50)) {
            let stopped = matches!(ev, EngineEvent::State(PlayState::Stopped));
            events.push(ev);
            if stopped {
                break;
            }
        }
    }
    engine.shutdown();

    assert!(
        events.iter().any(|e| matches!(
            e,
            EngineEvent::Format {
                bit_perfect: true,
                ..
            }
        )),
        "{events:?}"
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, EngineEvent::Position { frame: 5000 })),
        "{events:?}"
    );
    assert!(
        !events.iter().any(|e| matches!(e, EngineEvent::Error(_))),
        "{events:?}"
    );
    assert!(
        std::fs::read(&out).unwrap() == ramp_wav(5000)[44..],
        "capture equals the source samples"
    );
    let _ = std::fs::remove_file(wav);
    let _ = std::fs::remove_file(out);
}

#[test]
fn offline_engine_with_an_unwritable_path_fails_to_start() {
    let bad = std::env::temp_dir()
        .join("lyra-engine-missing-dir")
        .join("deeper")
        .join("tap.bin");
    match Engine::new(EngineConfig {
        offline: Some(bad),
        ..EngineConfig::default()
    }) {
        Err(LyraError::Io(m)) => assert!(m.contains("creating offline tap"), "{m}"),
        Err(e) => panic!("expected an Io error, got {e:?}"),
        Ok(_) => panic!("engine must not start"),
    }
}
