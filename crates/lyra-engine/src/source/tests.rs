//! Behaviour tests for the real decoder-backed [`RealSource`].
//!
//! Every fixture is synthetic and written to a private temp folder. Device
//! capabilities are injected into the source's cache, so **no test probes or opens an
//! audio device** (the only code that would is `probe_caps`, left uncovered on purpose).

use std::path::{Path, PathBuf};

use lyra_core::{DeviceCaps, DsdRate, DsdSpec, LyraError, OutputMode, SampleFormat, TagMap};

use super::*;

// --- fixtures ----------------------------------------------------------------

/// A private scratch folder, removed on drop.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("lyra-engine-src-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    fn path(&self, file: &str) -> PathBuf {
        self.0.join(file)
    }
    fn write(&self, file: &str, bytes: &[u8]) -> PathBuf {
        let p = self.path(file);
        std::fs::write(&p, bytes).unwrap();
        p
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

const RATE: u32 = 44_100;

/// 16-bit stereo WAV where frame `f` holds `f as i16` in both channels.
pub(crate) fn ramp_wav(frames: u32) -> Vec<u8> {
    let data_len = frames * 4;
    let mut v = Vec::new();
    v.extend_from_slice(b"RIFF");
    v.extend_from_slice(&(36 + data_len).to_le_bytes());
    v.extend_from_slice(b"WAVEfmt ");
    v.extend_from_slice(&16u32.to_le_bytes());
    v.extend_from_slice(&1u16.to_le_bytes()); // PCM
    v.extend_from_slice(&2u16.to_le_bytes()); // channels
    v.extend_from_slice(&RATE.to_le_bytes());
    v.extend_from_slice(&(RATE * 4).to_le_bytes());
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

/// Stereo DSD64 DSF with one `block`-byte block per channel and a deterministic
/// per-channel byte pattern (shared with the engine-level tests).
pub(crate) fn dsf_bytes(block: usize) -> Vec<u8> {
    let l: Vec<u8> = (0..block as u32).map(|i| (i * 7 + 1) as u8).collect();
    let r: Vec<u8> = (0..block as u32).map(|i| (i * 13 + 5) as u8).collect();
    let mut data = Vec::new();
    data.extend_from_slice(&l);
    data.extend_from_slice(&r);
    let data_chunk_size = data.len() as u64 + 12;
    let mut fmt = Vec::new();
    fmt.extend_from_slice(&1u32.to_le_bytes());
    fmt.extend_from_slice(&0u32.to_le_bytes());
    fmt.extend_from_slice(&2u32.to_le_bytes());
    fmt.extend_from_slice(&2u32.to_le_bytes());
    fmt.extend_from_slice(&2_822_400u32.to_le_bytes());
    fmt.extend_from_slice(&1u32.to_le_bytes());
    fmt.extend_from_slice(&((block as u64) * 8).to_le_bytes());
    fmt.extend_from_slice(&(block as u32).to_le_bytes());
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
    f
}

fn dff_chunk(id: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut v = Vec::new();
    v.extend_from_slice(id);
    v.extend_from_slice(&(data.len() as u64).to_be_bytes());
    v.extend_from_slice(data);
    if data.len() % 2 == 1 {
        v.push(0);
    }
    v
}

/// Stereo DSD64 DFF with `n` bytes per channel.
fn dff_bytes(n: usize) -> Vec<u8> {
    let mut sound = Vec::new();
    for i in 0..n {
        sound.push((i * 3) as u8);
        sound.push((i * 5) as u8);
    }
    let mut snd = Vec::new();
    snd.extend_from_slice(b"SND ");
    snd.extend(dff_chunk(b"FS  ", &2_822_400u32.to_be_bytes()));
    let mut chnl = Vec::new();
    chnl.extend_from_slice(&2u16.to_be_bytes());
    chnl.extend_from_slice(b"SLFT");
    chnl.extend_from_slice(b"SRGT");
    snd.extend(dff_chunk(b"CHNL", &chnl));
    let mut cmpr = Vec::new();
    cmpr.extend_from_slice(b"DSD ");
    cmpr.push(14);
    cmpr.extend_from_slice(b"not compressed");
    snd.extend(dff_chunk(b"CMPR", &cmpr));
    let mut body = Vec::new();
    body.extend_from_slice(b"DSD ");
    body.extend(dff_chunk(b"FVER", &0x0105_0000u32.to_be_bytes()));
    body.extend(dff_chunk(b"PROP", &snd));
    body.extend(dff_chunk(b"DSD ", &sound));
    let mut file = Vec::new();
    file.extend_from_slice(b"FRM8");
    file.extend_from_slice(&(body.len() as u64).to_be_bytes());
    file.extend(body);
    file
}

fn caps(dop: bool) -> DeviceCaps {
    DeviceCaps {
        name: "injected".into(),
        exclusive: true,
        shared: true,
        asio: false,
        dop,
        native_dsd: false,
    }
}

/// A `RealSource` whose capability cache is pre-filled, so it never probes a device.
fn source(caps: DeviceCaps, mode: OutputMode) -> RealSource {
    RealSource {
        device: DeviceId::Default,
        mode,
        force_dop: false,
        force_pcm: false,
        dsp_active: false,
        caps: Some(caps),
    }
}

fn pcm(spec: StreamSpec) -> PcmSpec {
    match spec {
        StreamSpec::Pcm(p) => p,
        StreamSpec::Dsd(d) => panic!("expected PCM, got {d:?}"),
    }
}

/// A boxed real source with injected capabilities, for the engine-level tests in
/// `crate::tests` (no device is ever probed).
pub(crate) fn injected_source(dop: bool, dsp_active: bool) -> SourceBox {
    let mut s = source(caps(dop), OutputMode::WasapiExclusive);
    s.dsp_active = dsp_active;
    Box::new(s)
}

const DSD64: DsdSpec = DsdSpec {
    rate: DsdRate::Dsd64,
    channels: 2,
    msb_first: false,
};

// --- path / extension helpers ---------------------------------------------------

#[test]
fn extension_tests_are_case_insensitive_and_exact() {
    assert!(is_dsd_path(Path::new("a.DSF")));
    assert!(is_dsd_path(Path::new("dir/a.dff")));
    assert!(!is_dsd_path(Path::new("a.flac")));
    assert!(!is_dsd_path(Path::new("dsf")));
    assert!(is_cue_path(Path::new("album.CUE")));
    assert!(!is_cue_path(Path::new("album.cue.bak")));
}

#[test]
fn abs_key_canonicalizes_existing_and_keeps_missing_paths() {
    let dir = Scratch::new("abskey");
    let f = dir.write("a.wav", &ramp_wav(4));
    let key = abs_key(&f);
    assert_eq!(PathBuf::from(&key), std::fs::canonicalize(&f).unwrap());
    let missing = dir.path("nope.wav");
    assert_eq!(abs_key(&missing), missing.to_string_lossy());
}

#[test]
fn dop_word_spec_is_dsd_rate_over_16_in_24_bit() {
    let w = dop_word_spec(DSD64);
    assert_eq!(w.rate, 176_400);
    assert_eq!(w.channels, 2);
    assert_eq!(w.bits_valid, 24);
    assert_eq!(w.format, SampleFormat::S24);
    let w = dop_word_spec(DsdSpec {
        rate: DsdRate::Dsd128,
        channels: 2,
        msb_first: true,
    });
    assert_eq!(w.rate, 352_800);
}

#[test]
fn track_info_prefers_explicit_metadata_over_tags_and_tries_tag_spellings() {
    let track = TrackRef::file("x.flac");
    let spec = StreamSpec::Pcm(PcmSpec {
        rate: RATE,
        channels: 2,
        bits_valid: 16,
        format: SampleFormat::S16,
    });
    let mut tags = TagMap::new();
    tags.insert("Title", "Tag Title");
    tags.insert("artist", "Tag Artist");
    tags.insert("ALBUM", "Tag Album");
    let info = track_info(&track, &tags, spec, Some(10), None, None, None);
    assert_eq!(info.title.as_deref(), Some("Tag Title"));
    assert_eq!(info.artist.as_deref(), Some("Tag Artist"));
    assert_eq!(info.album.as_deref(), Some("Tag Album"));
    assert_eq!(info.duration_frames, Some(10));
    assert_eq!(info.track, track);

    let info = track_info(
        &track,
        &tags,
        spec,
        None,
        Some("Cue".into()),
        Some("CueA".into()),
        Some("CueAl".into()),
    );
    assert_eq!(info.title.as_deref(), Some("Cue"));
    assert_eq!(info.artist.as_deref(), Some("CueA"));
    assert_eq!(info.album.as_deref(), Some("CueAl"));

    let info = track_info(&track, &TagMap::new(), spec, None, None, None, None);
    assert_eq!((info.title, info.artist, info.album), (None, None, None));
}

// --- plain PCM -------------------------------------------------------------------

#[test]
fn resolve_plain_wav_reports_window_spec_and_is_unprocessed() {
    let dir = Scratch::new("plain");
    let wav = dir.write("t.wav", &ramp_wav(1000));
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    let r = s.resolve(&TrackRef::file(wav.to_string_lossy())).unwrap();
    assert_eq!(r.image_key, abs_key(&wav));
    assert_eq!((r.virtual_start, r.virtual_end), (0, Some(1000)));
    assert_eq!(r.length(), Some(1000));
    let p = pcm(r.source_spec);
    assert_eq!(
        (p.rate, p.channels, p.bits_valid, p.format),
        (RATE, 2, 16, SampleFormat::S16)
    );
    assert_eq!(r.device_spec, r.source_spec);
    assert!(!r.processed);
    assert_eq!(r.info.duration_frames, Some(1000));
    assert_eq!(r.info.spec, r.source_spec);
}

#[test]
fn resolve_missing_or_garbage_file_is_an_error() {
    let dir = Scratch::new("bad");
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    assert!(s
        .resolve(&TrackRef::file(dir.path("missing.wav").to_string_lossy()))
        .is_err());
    let junk = dir.write("junk.wav", b"this is not a wav file at all");
    assert!(s.resolve(&TrackRef::file(junk.to_string_lossy())).is_err());
    // A .cue path without a sub-track index is a whole file: not a decodable image.
    let cue = dir.write("a.cue", b"TITLE \"x\"\n");
    assert!(s.resolve(&TrackRef::file(cue.to_string_lossy())).is_err());
}

#[test]
fn open_pcm_starts_at_virtual_start_and_reports_produced_spec() {
    let dir = Scratch::new("openpcm");
    let wav = dir.write("t.wav", &ramp_wav(2000));
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    let track = TrackRef::file(wav.to_string_lossy());
    let mut r = s.resolve(&track).unwrap();

    let mut o = s.open(&track, &r).unwrap();
    assert!(matches!(o.delivery, Delivery::Pcm));
    assert_eq!(o.produced_pcm, Some(pcm(r.source_spec)));
    let mut out = Vec::new();
    assert!(o.decoder.read(&mut out).unwrap() > 0);
    assert_eq!(&out[..4], &[0, 0, 0, 0], "frame 0 of the ramp");

    // A virtual start seeks the decoder: first frame read is frame 1234 (0x04D2).
    r.virtual_start = 1234;
    let mut o = s.open(&track, &r).unwrap();
    let mut out = Vec::new();
    assert!(o.decoder.read(&mut out).unwrap() > 0);
    assert_eq!(&out[..4], &[0xD2, 0x04, 0xD2, 0x04]);
}

#[test]
fn open_pcm_seek_past_end_fails() {
    let dir = Scratch::new("openpast");
    let wav = dir.write("t.wav", &ramp_wav(100));
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    let track = TrackRef::file(wav.to_string_lossy());
    let mut r = s.resolve(&track).unwrap();
    r.virtual_start = 5_000;
    assert!(s.open(&track, &r).is_err());
}

#[test]
fn delivery_pcm_reset_is_a_no_op_and_trait_defaults_work() {
    let mut d = Delivery::Pcm;
    d.reset();
    assert!(matches!(d, Delivery::Pcm));
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    s.set_dsp_active(true);
    assert!(s.dsp_active);
    s.set_dsp_active(false);
    assert!(!s.dsp_active);
    assert!(s.caps.is_some());
    s.invalidate_caps();
    assert!(s.caps.is_none(), "device-lost clears the capability cache");
}

// --- cue virtual tracks --------------------------------------------------------------

const CUE: &str = "\
PERFORMER \"Disc Artist\"
TITLE \"Disc Title\"
FILE \"image.wav\" WAVE
  TRACK 01 AUDIO
    TITLE \"One\"
    PERFORMER \"Solo\"
    INDEX 01 00:00:00
  TRACK 02 AUDIO
    TITLE \"Two\"
    INDEX 01 00:01:00
  TRACK 03 AUDIO
    TITLE \"Three\"
    INDEX 01 00:02:00
";

/// 3 seconds of ramp audio (132 300 frames) next to `album.cue`.
fn cue_fixture(name: &str, cue: &str) -> (Scratch, PathBuf) {
    let dir = Scratch::new(name);
    dir.write("image.wav", &ramp_wav(RATE * 3));
    let cue_path = dir.write("album.cue", cue.as_bytes());
    (dir, cue_path)
}

fn cue_ref(cue: &Path, index: u32) -> TrackRef {
    TrackRef {
        path: cue.to_string_lossy().into_owned(),
        subtrack: Some(index),
    }
}

#[test]
fn resolve_cue_windows_titles_and_artist_fallback() {
    let (_dir, cue) = cue_fixture("cue", CUE);
    let mut s = source(caps(false), OutputMode::WasapiExclusive);

    let r0 = s.resolve(&cue_ref(&cue, 0)).unwrap();
    assert_eq!((r0.virtual_start, r0.virtual_end), (0, Some(44_100)));
    assert_eq!(r0.length(), Some(44_100));
    assert_eq!(r0.info.title.as_deref(), Some("One"));
    assert_eq!(r0.info.artist.as_deref(), Some("Solo"));
    assert_eq!(r0.info.album.as_deref(), Some("Disc Title"));
    assert_eq!(r0.info.duration_frames, Some(44_100));
    assert!(r0.image_key.ends_with("image.wav"));
    assert!(!r0.processed);
    assert_eq!(r0.device_spec, r0.source_spec);

    // No track PERFORMER: the disc performer is used.
    let r1 = s.resolve(&cue_ref(&cue, 1)).unwrap();
    assert_eq!((r1.virtual_start, r1.virtual_end), (44_100, Some(88_200)));
    assert_eq!(r1.info.artist.as_deref(), Some("Disc Artist"));
    assert_eq!(r1.info.title.as_deref(), Some("Two"));
    assert_eq!(r1.image_key, r0.image_key, "same image => same reuse key");

    // Last track runs to the end of the image.
    let r2 = s.resolve(&cue_ref(&cue, 2)).unwrap();
    assert_eq!((r2.virtual_start, r2.virtual_end), (88_200, Some(132_300)));
}

#[test]
fn resolve_cue_sub_track_out_of_range_is_invalid_state() {
    let (_dir, cue) = cue_fixture("cueoob", CUE);
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    match s.resolve(&cue_ref(&cue, 3)) {
        Err(LyraError::InvalidState(m)) => {
            assert!(m.contains("no sub-track 3"), "{m}");
            assert!(m.contains("(it has 3)"), "{m}");
        }
        other => panic!(
            "expected InvalidState, got {:?}",
            other.map(|r| r.virtual_start)
        ),
    }
}

#[test]
fn resolve_cue_clamps_index_past_end_of_image() {
    let cue = CUE
        .replace("00:01:00", "00:10:00")
        .replace("00:02:00", "00:11:00");
    let (_dir, path) = cue_fixture("cueclamp", &cue);
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    // Track 2 starts 10 s into a 3 s image: contributes an empty window at EOF.
    let r = s.resolve(&cue_ref(&path, 1)).unwrap();
    assert_eq!((r.virtual_start, r.virtual_end), (132_300, Some(132_300)));
    assert_eq!(r.length(), Some(0));
    assert_eq!(r.info.duration_frames, Some(0));
}

#[test]
fn resolve_cue_with_unreadable_image_reports_unknown_sample_rate() {
    let dir = Scratch::new("cuenoimg");
    let cue = dir.write("album.cue", CUE.as_bytes()); // image.wav never written
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    match s.resolve(&cue_ref(&cue, 0)) {
        Err(LyraError::InvalidState(m)) => assert!(m.contains("sample rate unknown"), "{m}"),
        other => panic!(
            "expected InvalidState, got {:?}",
            other.map(|r| r.virtual_start)
        ),
    }
}

#[test]
fn resolve_cue_over_dsd_image_is_unsupported() {
    let dir = Scratch::new("cuedsd");
    dir.write("image.dsf", &dsf_bytes(4096));
    let cue = dir.write(
        "album.cue",
        CUE.replace("image.wav", "image.dsf").as_bytes(),
    );
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    match s.resolve(&cue_ref(&cue, 0)) {
        Err(LyraError::UnsupportedFormat(m)) => assert!(m.contains("DSD"), "{m}"),
        other => panic!(
            "expected UnsupportedFormat, got {:?}",
            other.map(|r| r.virtual_start)
        ),
    }
}

#[test]
fn sibling_cue_is_bound_only_when_a_subtrack_is_given_and_the_sheet_exists() {
    let (dir, _cue) = cue_fixture("sibling", CUE);
    // album.cue is next to album.wav (same stem) => virtual track of that sheet.
    let album = dir.write("album.wav", &ramp_wav(10));
    let with_sub = TrackRef {
        path: album.to_string_lossy().into_owned(),
        subtrack: Some(2),
    };
    assert_eq!(cue_binding(&with_sub), Some((dir.path("album.cue"), 2)));
    // No sub-track: whole file.
    assert_eq!(cue_binding(&TrackRef::file(album.to_string_lossy())), None);
    // Sub-track but no sibling sheet: whole file.
    let lone = dir.write("lone.wav", &ramp_wav(10));
    assert_eq!(
        cue_binding(&TrackRef {
            path: lone.to_string_lossy().into_owned(),
            subtrack: Some(0)
        }),
        None
    );
    // A .cue path without a sub-track is not bound either.
    assert_eq!(
        cue_binding(&TrackRef::file(dir.path("album.cue").to_string_lossy())),
        None
    );

    // Resolving the sibling reference uses the cue window (track 3 => 2 s..3 s).
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    let r = s.resolve(&with_sub).unwrap();
    assert_eq!((r.virtual_start, r.virtual_end), (88_200, Some(132_300)));
}

#[test]
fn open_cue_track_seeks_to_the_virtual_start() {
    let (_dir, cue) = cue_fixture("cueopen", CUE);
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    let track = cue_ref(&cue, 1);
    let r = s.resolve(&track).unwrap();
    let mut o = s.open(&track, &r).unwrap();
    let mut out = Vec::new();
    assert!(o.decoder.read(&mut out).unwrap() > 0);
    // Frame 44 100 = 0xAC44 as i16 (-21436), little-endian, both channels.
    let expect = (44_100u32 as i16).to_le_bytes();
    assert_eq!(&out[..4], &[expect[0], expect[1], expect[0], expect[1]]);
}

// --- DSD routing ------------------------------------------------------------------------

fn dsd_ref(dir: &Scratch, file: &str, bytes: &[u8]) -> TrackRef {
    TrackRef::file(dir.write(file, bytes).to_string_lossy())
}

#[test]
fn dsd_without_dop_decimates_to_176k_pcm_and_is_processed() {
    let dir = Scratch::new("dsdpcm");
    let track = dsd_ref(&dir, "a.dsf", &dsf_bytes(4096));
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    let r = s.resolve(&track).unwrap();
    assert!(r.processed);
    assert_eq!(r.virtual_start, 0);
    assert_eq!(r.virtual_end, Some(4096 * 8));
    assert!(
        matches!(r.source_spec, StreamSpec::Dsd(d) if d.rate == DsdRate::Dsd64 && !d.msb_first)
    );
    let p = pcm(r.device_spec);
    assert_eq!(
        (p.rate, p.channels, p.bits_valid, p.format),
        (176_400, 2, 24, SampleFormat::S24)
    );

    let mut o = s.open(&track, &r).unwrap();
    assert!(matches!(o.delivery, Delivery::DsdToPcm(_)));
    assert_eq!(o.produced_pcm, Some(p));
    let mut raw = Vec::new();
    assert!(o.decoder.read(&mut raw).unwrap() > 0);
}

#[test]
fn dsd_on_dop_capable_device_is_packed_bit_exact() {
    let dir = Scratch::new("dsddop");
    let track = dsd_ref(&dir, "a.dsf", &dsf_bytes(4096));
    let mut s = source(caps(true), OutputMode::WasapiExclusive);
    let r = s.resolve(&track).unwrap();
    assert!(!r.processed, "DoP carries the DSD unaltered");
    let p = pcm(r.device_spec);
    assert_eq!(
        (p.rate, p.channels, p.bits_valid, p.format),
        (176_400, 2, 24, SampleFormat::S24)
    );

    let o = s.open(&track, &r).unwrap();
    let Delivery::Dop { word_spec, .. } = &o.delivery else {
        panic!("expected DoP delivery")
    };
    assert_eq!(*word_spec, p);
    assert_eq!(o.produced_pcm, Some(p));
}

#[test]
fn force_dop_overrides_missing_capability_and_force_pcm_beats_force_dop() {
    let dir = Scratch::new("dsdforce");
    let track = dsd_ref(&dir, "a.dff", &dff_bytes(4096));
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    s.force_dop = true;
    let r = s.resolve(&track).unwrap();
    assert!(!r.processed, "forced DoP");
    assert!(matches!(
        s.open(&track, &r).unwrap().delivery,
        Delivery::Dop { .. }
    ));

    s.force_pcm = true;
    let r = s.resolve(&track).unwrap();
    assert!(r.processed, "PCM wins when both are set");
    assert!(matches!(
        s.open(&track, &r).unwrap().delivery,
        Delivery::DsdToPcm(_)
    ));
}

#[test]
fn active_dsp_forces_dsd_to_pcm_even_on_a_dop_device() {
    let dir = Scratch::new("dsddsp");
    let track = dsd_ref(&dir, "A.DFF", &dff_bytes(4096));
    let mut s = source(caps(true), OutputMode::WasapiExclusive);
    assert!(!s.resolve(&track).unwrap().processed);
    s.set_dsp_active(true);
    let r = s.resolve(&track).unwrap();
    assert!(r.processed);
    assert_eq!(pcm(r.device_spec).rate, 176_400);
    assert!(matches!(
        s.open(&track, &r).unwrap().delivery,
        Delivery::DsdToPcm(_)
    ));
    s.set_dsp_active(false);
    assert!(
        !s.resolve(&track).unwrap().processed,
        "DSP off => bit-exact DoP again"
    );
}

#[test]
fn native_dsd_is_reported_as_unsupported_in_resolve_and_open() {
    let dir = Scratch::new("dsdnative");
    let track = dsd_ref(&dir, "a.dsf", &dsf_bytes(4096));
    let mut c = caps(false);
    c.asio = true;
    c.native_dsd = true;
    let mut s = source(c, OutputMode::Asio { native_dsd: true });
    assert!(
        matches!(s.resolve(&track), Err(LyraError::UnsupportedFormat(m)) if m.contains("native DSD"))
    );

    // `open` needs a Resolved; build one from the PCM route, then ask for native.
    let mut pcm_route = source(caps(false), OutputMode::WasapiExclusive);
    let r = pcm_route.resolve(&track).unwrap();
    assert!(
        matches!(s.open(&track, &r), Err(LyraError::UnsupportedFormat(m)) if m.contains("native DSD"))
    );
}

#[test]
fn corrupt_dsd_file_fails_to_resolve_and_open() {
    let dir = Scratch::new("dsdbad");
    let bad = dsd_ref(&dir, "bad.dsf", b"DSD not really");
    let mut s = source(caps(false), OutputMode::WasapiExclusive);
    assert!(s.resolve(&bad).is_err());

    let good = dsd_ref(&dir, "good.dsf", &dsf_bytes(4096));
    let r = s.resolve(&good).unwrap();
    let missing = TrackRef::file(dir.path("gone.dsf").to_string_lossy());
    let mut gone = r.clone();
    gone.image_key = dir.path("gone.dsf").to_string_lossy().into_owned();
    assert!(s.open(&missing, &gone).is_err());
}

#[test]
fn delivery_reset_clears_dop_marker_and_converter_history() {
    // DoP: after a reset the marker restarts, so identical input packs identically.
    let mut dop = Delivery::Dop {
        packer: DopPacker::new(DSD64),
        word_spec: dop_word_spec(DSD64),
    };
    let input = [0x11u8, 0x22, 0x33, 0x44, 0x55];
    let Delivery::Dop { packer, .. } = &mut dop else {
        unreachable!()
    };
    let mut first = Vec::new();
    packer.pack(&input, &mut first);
    let mut drifted = Vec::new();
    packer.pack(&input[..4], &mut drifted); // marker is now on the other phase
    dop.reset();
    let Delivery::Dop { packer, .. } = &mut dop else {
        unreachable!()
    };
    let mut again = Vec::new();
    packer.pack(&input, &mut again);
    assert_eq!(
        first, again,
        "reset restarts the 0x05/0xFA marker and drops the partial frame"
    );

    // DSD->PCM: the same chunk decimates to the same bytes after a reset.
    let mut conv = Delivery::DsdToPcm(DsdToPcm::new(DSD64, TargetRate::Pcm176_4).unwrap());
    let chunk: Vec<u8> = (0..8192u32).map(|i| (i * 31 + 3) as u8).collect();
    let run = |d: &mut Delivery| {
        let Delivery::DsdToPcm(c) = d else {
            unreachable!()
        };
        let mut out = Vec::new();
        c.process(&chunk, &mut out);
        out
    };
    let first = run(&mut conv);
    let second = run(&mut conv);
    assert_ne!(first, second, "filter history carries across calls");
    conv.reset();
    assert_eq!(run(&mut conv), first, "reset clears the filter history");
}

#[test]
fn produced_pcm_matches_each_delivery() {
    let pcm_spec = PcmSpec {
        rate: RATE,
        channels: 2,
        bits_valid: 16,
        format: SampleFormat::S16,
    };
    assert_eq!(
        produced_pcm(&Delivery::Pcm, StreamSpec::Pcm(pcm_spec)),
        Some(pcm_spec)
    );
    assert_eq!(produced_pcm(&Delivery::Pcm, StreamSpec::Dsd(DSD64)), None);
    let conv = DsdToPcm::new(DSD64, TargetRate::Pcm176_4).unwrap();
    let out = conv.out_spec();
    assert_eq!(
        produced_pcm(&Delivery::DsdToPcm(conv), StreamSpec::Dsd(DSD64)),
        Some(out)
    );
    let word = dop_word_spec(DSD64);
    let dop = Delivery::Dop {
        packer: DopPacker::new(DSD64),
        word_spec: word,
    };
    assert_eq!(produced_pcm(&dop, StreamSpec::Dsd(DSD64)), Some(word));
}
