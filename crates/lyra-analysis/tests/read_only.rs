//! The analyzer must never modify the audio file (CLAUDE.md: "the user's audio
//! files are never changed by default"). This hashes a test copy before and after
//! analysis — fast pass, full pass and a cached pass — and asserts byte-identity
//! and an unchanged modification time.

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use lyra_analysis::{analyze, AnalysisCache, AnalyzeOptions};

/// A 16-bit stereo 44.1 kHz WAV with a real sine (so analysis actually runs).
fn sine_wav(secs: f64) -> Vec<u8> {
    let (ch, sr, bits): (u16, u32, u16) = (2, 44_100, 16);
    let ba = ch * bits / 8;
    let frames = (sr as f64 * secs) as u32;
    let data = frames * u32::from(ba);
    let mut b = Vec::new();
    b.extend_from_slice(b"RIFF");
    b.extend_from_slice(&(36 + data).to_le_bytes());
    b.extend_from_slice(b"WAVE");
    b.extend_from_slice(b"fmt ");
    b.extend_from_slice(&16u32.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes());
    b.extend_from_slice(&ch.to_le_bytes());
    b.extend_from_slice(&sr.to_le_bytes());
    b.extend_from_slice(&(sr * u32::from(ba)).to_le_bytes());
    b.extend_from_slice(&ba.to_le_bytes());
    b.extend_from_slice(&bits.to_le_bytes());
    b.extend_from_slice(b"data");
    b.extend_from_slice(&data.to_le_bytes());
    for i in 0..frames {
        let s = (2.0 * std::f64::consts::PI * 997.0 * i as f64 / sr as f64).sin();
        let v = (s * 30_000.0) as i16;
        b.extend_from_slice(&v.to_le_bytes()); // L
        b.extend_from_slice(&v.to_le_bytes()); // R
    }
    b
}

/// FNV-1a over the file's bytes.
fn hash_file(p: &Path) -> u64 {
    let bytes = std::fs::read(p).unwrap();
    let mut h = 0xcbf29ce484222325u64;
    for byte in bytes {
        h ^= u64::from(byte);
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn mtime(p: &Path) -> u64 {
    std::fs::metadata(p)
        .unwrap()
        .modified()
        .unwrap()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn tmp(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("lyra_ro_{tag}_{}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn analysis_leaves_the_audio_file_byte_identical() {
    let d = tmp("ident");
    let p = d.join("probe.wav");
    std::fs::write(&p, sine_wav(2.0)).unwrap();

    let before = hash_file(&p);
    let before_mtime = mtime(&p);
    let before_len = std::fs::metadata(&p).unwrap().len();

    // Fast pass.
    let a = analyze(&p, AnalyzeOptions::fast(), None).unwrap();
    assert_eq!(a.channels, 2);
    // Full pass.
    analyze(&p, AnalyzeOptions::full(), None).unwrap();
    // Cached pass (writes only the cache DB, never the audio file).
    let mut cache = AnalysisCache::open(Path::new(":memory:")).unwrap();
    cache
        .get_or_analyze(&p, AnalyzeOptions::fast(), None)
        .unwrap();
    cache
        .get_or_analyze(&p, AnalyzeOptions::full(), None)
        .unwrap();

    let after = hash_file(&p);
    assert_eq!(
        before, after,
        "analysis must not change the audio file's bytes"
    );
    assert_eq!(before_mtime, mtime(&p), "analysis must not touch the mtime");
    assert_eq!(
        before_len,
        std::fs::metadata(&p).unwrap().len(),
        "size unchanged"
    );

    std::fs::remove_dir_all(&d).ok();
}

#[test]
#[allow(clippy::permissions_set_readonly_false)] // intentional: restore write to clean up the temp dir
fn analysis_opens_without_write_access() {
    // A file open with read-only permissions must still analyze (proving no write
    // handle is taken).
    let d = tmp("rdonly");
    let p = d.join("ro.wav");
    std::fs::write(&p, sine_wav(1.0)).unwrap();
    let mut perms = std::fs::metadata(&p).unwrap().permissions();
    perms.set_readonly(true);
    std::fs::set_permissions(&p, perms).unwrap();

    let a = analyze(&p, AnalyzeOptions::full(), None);
    assert!(a.is_ok(), "read-only file should analyze: {a:?}");

    // Restore write so the temp dir can be cleaned.
    let mut perms = std::fs::metadata(&p).unwrap().permissions();
    perms.set_readonly(false);
    std::fs::set_permissions(&p, perms).unwrap();
    std::fs::remove_dir_all(&d).ok();
}
