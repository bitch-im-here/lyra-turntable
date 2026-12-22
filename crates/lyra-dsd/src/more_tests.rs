//! Additional coverage tests for lyra-dsd parsers, helpers, and error paths.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};

use lyra_core::{DsdRate, LyraError};

use crate::util;
use crate::{open, probe, write_silent_dsf};

fn tmp_dir(tag: &str) -> PathBuf {
    static N: AtomicU32 = AtomicU32::new(0);
    let d = std::env::temp_dir().join(format!(
        "lyra-dsd-more-{tag}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

struct DsfSpec {
    version: u32,
    fmt_id: u32,
    ch: u32,
    freq: u32,
    bps: u32,
    samples: u64,
    block: u32,
    meta_ptr: u64,
}

impl Default for DsfSpec {
    fn default() -> Self {
        Self {
            version: 1,
            fmt_id: 0,
            ch: 2,
            freq: 2_822_400,
            bps: 1,
            samples: 64,
            block: 4096,
            meta_ptr: 0,
        }
    }
}

fn valid_dsf(spec: DsfSpec) -> Vec<u8> {
    let data_payload = 64u64;
    let total = 92 + data_payload;
    let mut b = Vec::with_capacity(total as usize);
    b.extend_from_slice(b"DSD ");
    b.extend_from_slice(&28u64.to_le_bytes());
    b.extend_from_slice(&total.to_le_bytes());
    b.extend_from_slice(&spec.meta_ptr.to_le_bytes());
    b.extend_from_slice(b"fmt ");
    b.extend_from_slice(&52u64.to_le_bytes());
    b.extend_from_slice(&spec.version.to_le_bytes());
    b.extend_from_slice(&spec.fmt_id.to_le_bytes());
    b.extend_from_slice(&2u32.to_le_bytes()); // channel type: stereo
    b.extend_from_slice(&spec.ch.to_le_bytes());
    b.extend_from_slice(&spec.freq.to_le_bytes());
    b.extend_from_slice(&spec.bps.to_le_bytes());
    b.extend_from_slice(&spec.samples.to_le_bytes());
    b.extend_from_slice(&spec.block.to_le_bytes());
    b.extend_from_slice(&0u32.to_le_bytes());
    b.extend_from_slice(b"data");
    b.extend_from_slice(&(12 + data_payload).to_le_bytes());
    b.resize(total as usize, 0x69);
    b
}

fn make_dff(
    prop_type: &[u8; 4],
    fs: Option<u32>,
    ch: Option<u16>,
    cmpr: Option<&[u8; 4]>,
    sound_id: &[u8; 4],
    sound_len: usize,
    extra_chunk: Option<&[u8; 4]>,
) -> Vec<u8> {
    let mut prop = Vec::new();
    prop.extend_from_slice(prop_type);
    if let Some(r) = fs {
        prop.extend_from_slice(b"FS  ");
        prop.extend_from_slice(&4u64.to_be_bytes());
        prop.extend_from_slice(&r.to_be_bytes());
    }
    if let Some(c) = ch {
        prop.extend_from_slice(b"CHNL");
        prop.extend_from_slice(&2u64.to_be_bytes());
        prop.extend_from_slice(&c.to_be_bytes());
    }
    if let Some(cm) = cmpr {
        prop.extend_from_slice(b"CMPR");
        prop.extend_from_slice(&4u64.to_be_bytes());
        prop.extend_from_slice(cm);
    }

    let mut body = Vec::new();
    body.extend_from_slice(b"DSD ");
    body.extend_from_slice(b"PROP");
    body.extend_from_slice(&(prop.len() as u64).to_be_bytes());
    body.extend_from_slice(&prop);
    if prop.len() % 2 == 1 {
        body.push(0);
    }
    body.extend_from_slice(sound_id);
    body.extend_from_slice(&(sound_len as u64).to_be_bytes());
    body.resize(body.len() + sound_len, 0x69);
    if sound_len % 2 == 1 {
        body.push(0);
    }
    if let Some(ec) = extra_chunk {
        body.extend_from_slice(ec);
        body.extend_from_slice(&2u64.to_be_bytes());
        body.extend_from_slice(b"ok");
    }

    let mut out = Vec::new();
    out.extend_from_slice(b"FRM8");
    out.extend_from_slice(&(body.len() as u64).to_be_bytes());
    out.extend_from_slice(&body);
    out
}

#[test]
fn util_bounds_checks_and_rate_mapping() {
    assert!(matches!(util::be_u16(&[0], 0), Err(LyraError::Decode(_))));
    assert!(matches!(
        util::be_u32(&[0; 3], 0),
        Err(LyraError::Decode(_))
    ));
    assert!(matches!(
        util::be_u64(&[0; 7], 0),
        Err(LyraError::Decode(_))
    ));
    assert!(matches!(
        util::le_u32(&[0; 3], 0),
        Err(LyraError::Decode(_))
    ));
    assert!(matches!(
        util::le_u64(&[0; 7], 0),
        Err(LyraError::Decode(_))
    ));
    assert_eq!(util::rate_from_hz(2_822_400).unwrap(), DsdRate::Dsd64);
    assert_eq!(util::rate_from_hz(5_644_800).unwrap(), DsdRate::Dsd128);
    assert_eq!(util::rate_from_hz(11_289_600).unwrap(), DsdRate::Dsd256);
    assert_eq!(util::rate_from_hz(22_579_200).unwrap(), DsdRate::Dsd512);
    assert!(matches!(
        util::rate_from_hz(48_000),
        Err(LyraError::UnsupportedFormat(_))
    ));
}

#[test]
fn sniff_and_dsf_malformed_headers_rejected() {
    let dir = tmp_dir("dsf-bad");
    let bad_magic = dir.join("bad.bin");
    std::fs::write(&bad_magic, b"RIFF1234").unwrap();
    assert!(matches!(
        probe(&bad_magic),
        Err(LyraError::UnsupportedFormat(_))
    ));
    assert!(matches!(
        open(&bad_magic),
        Err(LyraError::UnsupportedFormat(_))
    ));

    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("bad_fmt.dsf", {
            let mut v = valid_dsf(DsfSpec::default());
            v[28..32].copy_from_slice(b"XXXX");
            v
        }),
        (
            "ver2.dsf",
            valid_dsf(DsfSpec {
                version: 2,
                ..DsfSpec::default()
            }),
        ),
        (
            "fmt1.dsf",
            valid_dsf(DsfSpec {
                fmt_id: 1,
                ..DsfSpec::default()
            }),
        ),
        (
            "bps2.dsf",
            valid_dsf(DsfSpec {
                bps: 2,
                ..DsfSpec::default()
            }),
        ),
        (
            "ch0.dsf",
            valid_dsf(DsfSpec {
                ch: 0,
                ..DsfSpec::default()
            }),
        ),
        (
            "blk0.dsf",
            valid_dsf(DsfSpec {
                block: 0,
                ..DsfSpec::default()
            }),
        ),
        ("bad_data.dsf", {
            let mut v = valid_dsf(DsfSpec::default());
            v[80..84].copy_from_slice(b"NOPE");
            v
        }),
        (
            "huge_count.dsf",
            valid_dsf(DsfSpec {
                samples: 10_000,
                ..DsfSpec::default()
            }),
        ),
    ];
    for (name, bytes) in cases {
        let p = dir.join(name);
        std::fs::write(&p, bytes).unwrap();
        assert!(probe(&p).is_err(), "{name} should fail probe");
    }

    // Valid DSF with ID3v2 pointer inside file sets metadata region.
    let mut with_meta = valid_dsf(DsfSpec {
        meta_ptr: 156,
        ..DsfSpec::default()
    });
    with_meta.extend_from_slice(b"ID3\x04\x00\x00\x00\x00\x00\x00");
    let total = with_meta.len() as u64;
    with_meta[12..20].copy_from_slice(&total.to_le_bytes());
    let pm = dir.join("meta.dsf");
    std::fs::write(&pm, with_meta).unwrap();
    let info = probe(&pm).unwrap();
    assert_eq!(info.metadata.unwrap().kind, crate::MetadataKind::Id3v2);

    // write_silent_dsf roundtrip probe.
    let silent = dir.join("silent.dsf");
    write_silent_dsf(&silent, DsdRate::Dsd64, 0.01).unwrap();
    let sinfo = probe(&silent).unwrap();
    assert_eq!(sinfo.spec.rate, DsdRate::Dsd64);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn dff_metadata_and_error_paths() {
    let dir = tmp_dir("dff-bad");
    for (name, bytes) in [
        (
            "bad_prop.dff",
            make_dff(b"XXXX", Some(2_822_400), Some(2), None, b"DSD ", 16, None),
        ),
        (
            "dst_chunk.dff",
            make_dff(b"SND ", Some(2_822_400), Some(2), None, b"DST ", 16, None),
        ),
        (
            "dst_cmpr.dff",
            make_dff(
                b"SND ",
                Some(2_822_400),
                Some(2),
                Some(b"DST "),
                b"DSD ",
                16,
                None,
            ),
        ),
        (
            "no_fs.dff",
            make_dff(b"SND ", None, Some(2), None, b"DSD ", 16, None),
        ),
        (
            "no_chnl.dff",
            make_dff(b"SND ", Some(2_822_400), None, None, b"DSD ", 16, None),
        ),
        (
            "ch0.dff",
            make_dff(b"SND ", Some(2_822_400), Some(0), None, b"DSD ", 16, None),
        ),
        (
            "odd_sound.dff",
            make_dff(b"SND ", Some(2_822_400), Some(2), None, b"DSD ", 15, None),
        ),
        (
            "no_sound.dff",
            make_dff(b"SND ", Some(2_822_400), Some(2), None, b"XXXX", 16, None),
        ),
    ] {
        let p = dir.join(name);
        std::fs::write(&p, bytes).unwrap();
        assert!(probe(&p).is_err(), "{name} should fail probe");
    }

    // Metadata variants COMT / DIIN / ID3.
    for (tag, expected) in [
        (b"COMT", crate::MetadataKind::DffComment),
        (b"DIIN", crate::MetadataKind::DffDiin),
        (b"ID3 ", crate::MetadataKind::Id3v2),
    ] {
        let p = dir.join(format!("{}.dff", std::str::from_utf8(tag).unwrap().trim()));
        std::fs::write(
            &p,
            make_dff(
                b"SND ",
                Some(2_822_400),
                Some(2),
                None,
                b"DSD ",
                16,
                Some(tag),
            ),
        )
        .unwrap();
        let info = probe(&p).unwrap();
        assert_eq!(info.metadata.unwrap().kind, expected);
    }
    let _ = std::fs::remove_dir_all(&dir);
}
