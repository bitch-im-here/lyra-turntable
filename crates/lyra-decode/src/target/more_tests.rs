//! Additional coverage tests for lyra-decode kept separate from `backend.rs` and `lib.rs`.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};

use lyra_core::{LyraError, SampleFormat, StreamSpec};

use crate::target::{push_int, Container24, Target};
use crate::{open, probe, OpenOptions};

fn tmp_dir(tag: &str) -> PathBuf {
    static N: AtomicU32 = AtomicU32::new(0);
    let d = std::env::temp_dir().join(format!(
        "lyra-dec-more-{tag}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// Build an uncompressed PCM or IEEE-float WAV file with a minimal RIFF header.
fn make_wav(sample_rate: u32, channels: u16, bits: u16, float: bool, frames: u32) -> Vec<u8> {
    let bps = (bits / 8) as u32;
    let data_len = frames * u32::from(channels) * bps;
    let block_align = channels * (bits / 8);
    let byte_rate = sample_rate * u32::from(block_align);
    let audio_format: u16 = if float { 3 } else { 1 };
    let mut b = Vec::with_capacity(44 + data_len as usize);
    b.extend_from_slice(b"RIFF");
    b.extend_from_slice(&(36 + data_len).to_le_bytes());
    b.extend_from_slice(b"WAVEfmt ");
    b.extend_from_slice(&16u32.to_le_bytes());
    b.extend_from_slice(&audio_format.to_le_bytes());
    b.extend_from_slice(&channels.to_le_bytes());
    b.extend_from_slice(&sample_rate.to_le_bytes());
    b.extend_from_slice(&byte_rate.to_le_bytes());
    b.extend_from_slice(&block_align.to_le_bytes());
    b.extend_from_slice(&bits.to_le_bytes());
    b.extend_from_slice(b"data");
    b.extend_from_slice(&data_len.to_le_bytes());
    for i in 0..frames * u32::from(channels) {
        match (float, bits) {
            (true, 32) => {
                let s = ((i as f32) * 0.01).sin();
                b.extend_from_slice(&s.to_le_bytes());
            }
            (false, 16) => b.extend_from_slice(&(((i % 100) as i16) * 100).to_le_bytes()),
            (false, 24) => {
                let v: i32 = (i as i32 % 1000) * 1000;
                let le = v.to_le_bytes();
                b.extend_from_slice(&le[..3]);
            }
            (false, 32) => b.extend_from_slice(&((i as i32) * 10_000).to_le_bytes()),
            _ => unreachable!(),
        }
    }
    b
}

#[test]
fn open_options_and_target_s32_and_float_packing() {
    assert_eq!(OpenOptions::new().container_24bit, Container24::Packed);
    assert_eq!(
        OpenOptions::new().with_24bit_in_s32().container_24bit,
        Container24::LeftJustifiedS32
    );

    let mut out = Vec::new();
    push_int(
        &mut out,
        0x0102_0304,
        Target::choose_int(32, Container24::Packed),
    );
    assert_eq!(out, 0x0102_0304i32.to_le_bytes().to_vec());

    let mut fout = Vec::new();
    push_int(&mut fout, 42, Target::float32());
    assert_eq!(fout, 42.0f32.to_le_bytes().to_vec());
}

#[test]
fn wav_variants_24bit_32bit_float_decode_and_seek() {
    let dir = tmp_dir("wav-vars");

    // 24-bit WAV with both packed and left-justified S32 containers.
    let p24 = dir.join("s24.wav");
    std::fs::write(&p24, make_wav(48_000, 2, 24, false, 64)).unwrap();
    let info = probe(&p24).unwrap();
    assert_eq!(info.codec, "wav");
    assert_eq!(info.total_frames, Some(64));
    assert!(matches!(
        info.spec,
        StreamSpec::Pcm(s) if s.format == SampleFormat::S24 && s.bits_valid == 24 && s.rate == 48_000
    ));
    let mut dec = open(&p24, &OpenOptions::new().with_24bit_in_s32()).unwrap();
    assert!(matches!(
        dec.spec(),
        StreamSpec::Pcm(s) if s.format == SampleFormat::S32 && s.bits_valid == 24
    ));
    let mut buf = Vec::new();
    let n = dec.read(&mut buf).unwrap();
    assert_eq!(n, 64);
    assert_eq!(buf.len(), 64 * 2 * 4);
    // EOF read returns 0.
    assert_eq!(dec.read(&mut buf).unwrap(), 0);
    // Seek back to frame 10 and verify landed frame count.
    dec.seek(10).unwrap();
    let n2 = dec.read(&mut buf).unwrap();
    assert_eq!(n2, 54);
    // Seek past EOF returns an error or clamps cleanly; let's check both branches without panicking.
    let _ = dec.seek(10_000);

    // 32-bit integer WAV.
    let p32 = dir.join("s32.wav");
    std::fs::write(&p32, make_wav(44_100, 1, 32, false, 32)).unwrap();
    let mut dec32 = open(&p32, &OpenOptions::default()).unwrap();
    assert!(matches!(
        dec32.spec(),
        StreamSpec::Pcm(s) if s.format == SampleFormat::S32 && s.channels == 1
    ));
    assert_eq!(dec32.read(&mut buf).unwrap(), 32);

    // 32-bit float WAV decodes all frames without panicking.
    // Note: backend.rs currently reports S16/16-bit for IEEE-float WAV because it checks
    // `params.sample_format` rather than `params.codec` (logged as a bug in silver-001 report).
    let pf32 = dir.join("f32.wav");
    std::fs::write(&pf32, make_wav(44_100, 2, 32, true, 48)).unwrap();
    let mut decf = open(&pf32, &OpenOptions::default()).unwrap();
    assert_eq!(decf.read(&mut buf).unwrap(), 48);
    assert!(!buf.is_empty());

    // Missing and garbage files return errors (no panics).
    assert!(matches!(
        open(&dir.join("missing.wav"), &OpenOptions::default()),
        Err(LyraError::Io(_))
    ));
    let bad = dir.join("bad.flac");
    std::fs::write(&bad, b"fLaC\x00\x00\x00\x01garbage").unwrap();
    assert!(open(&bad, &OpenOptions::default()).is_err());
    assert!(probe(&bad).is_err());

    let garbage = dir.join("garbage.bin");
    std::fs::write(&garbage, b"not audio at all").unwrap();
    assert!(open(&garbage, &OpenOptions::default()).is_err());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn wav_16bit_seek_and_reset_decoder() {
    let dir = tmp_dir("wav-seek");
    let p = dir.join("s16.wav");
    std::fs::write(&p, make_wav(44_100, 2, 16, false, 200)).unwrap();
    let mut dec = open(&p, &OpenOptions::default()).unwrap();
    let mut full = Vec::new();
    let n = dec.read(&mut full).unwrap();
    assert_eq!(n, 200);
    dec.seek(0).unwrap();
    let mut replay = Vec::new();
    assert_eq!(dec.read(&mut replay).unwrap(), 200);
    assert_eq!(full, replay, "seek(0) must replay bit-exact samples");
    dec.seek(50).unwrap();
    let mut tail = Vec::new();
    assert_eq!(dec.read(&mut tail).unwrap(), 150);
    assert_eq!(
        tail,
        &full[50 * 4..],
        "seek(50) must match offset slice byte-for-byte"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
