//! Additional coverage tests for lyra-library kept separate from `cue.rs`,
//! `playlists.rs`, and `lib.rs`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use lyra_core::TrackGain;

use crate::albums::{
    cache_album_cover, AlbumIndex, AlbumQuery, AlbumSort, FormatTier, LibraryTrack,
};
use crate::cue::parse_cue;
use crate::playlists::Playlists;
use crate::replaygain::{
    format_gain_db, format_peak, parse_gain_db, parse_peak, read_tag_values, write_tags,
    ReplayGainStore,
};
use crate::tags::TrackMeta;

fn tmp_dir(tag: &str) -> PathBuf {
    static N: AtomicU32 = AtomicU32::new(0);
    let d = std::env::temp_dir().join(format!(
        "lyra-lib-more-{tag}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn make_meta(path: &str, artist: &str, album: &str, ext_codec: &str) -> TrackMeta {
    let mut tags = lyra_core::TagMap::new();
    tags.insert("COMPOSER", "Bach");
    TrackMeta {
        path: PathBuf::from(path),
        title: Some("Title".into()),
        artist: Some(artist.into()),
        album: Some(album.into()),
        album_artist: Some(artist.into()),
        track_number: Some("3/12".into()),
        disc_number: Some("1/2".into()),
        date: Some("1999-05-01".into()),
        genre: Some("Classical".into()),
        duration: Some(Duration::from_secs(240)),
        duration_frames: Some(240 * 96_000),
        sample_rate: Some(96_000),
        channels: Some(2),
        bits: Some(24),
        codec: Some(ext_codec.into()),
        replaygain_track_gain: Some("-6.48 dB".into()),
        replaygain_track_peak: Some("0.912345".into()),
        replaygain_album_gain: Some("+1.25 dB".into()),
        replaygain_album_peak: Some("0.990000".into()),
        tags,
    }
}

#[test]
fn format_tier_labels_from_meta_sorts_and_cover_cache() {
    for (tier, label) in [
        (FormatTier::Lossy, "lossy"),
        (FormatTier::Unknown, "unknown"),
        (FormatTier::Cd, "cd"),
        (FormatTier::HiRes, "hiRes"),
        (FormatTier::Dsd, "dsd"),
    ] {
        assert_eq!(tier.as_str(), label);
        assert_eq!(FormatTier::from_label(label), tier);
    }
    assert_eq!(FormatTier::from_label("hires"), FormatTier::HiRes);
    assert_eq!(FormatTier::from_label("wat"), FormatTier::Unknown);

    let meta = make_meta("a/b/track.flac", "Artist", "Album", "FLAC");
    let tr = LibraryTrack::from_meta(&meta, 500, Some("genuine".into()));
    assert_eq!(tr.track_number, Some(3));
    assert_eq!(tr.disc_number, Some(1));
    assert_eq!(tr.year, Some(1999));
    assert_eq!(tr.composer.as_deref(), Some("Bach"));
    assert_eq!(tr.ext, "flac");
    assert_eq!(tr.tier(), FormatTier::HiRes);

    let mut t2 = tr.clone();
    t2.path = "c/d/track2.unknown".into();
    t2.codec = None;
    t2.ext = "xyz".into();
    t2.album = Some("Beta".into());
    t2.album_artist = Some("Zed".into());
    t2.added = 999;
    t2.year = Some(2022);
    t2.track_number = Some(1);

    let idx = AlbumIndex::build(vec![tr, t2]);
    assert_eq!(idx.len(), 2);
    assert!(!idx.is_empty());
    let facets = idx.facets();
    assert_eq!(facets.total_albums, 2);
    assert_eq!(facets.total_tracks, 2);

    // Exercise every AlbumSort variant.
    for sort in [
        AlbumSort::RecentlyAdded,
        AlbumSort::ArtistAsc,
        AlbumSort::TitleAsc,
        AlbumSort::YearDesc,
        AlbumSort::TrackCount,
    ] {
        let p = idx.query(&AlbumQuery {
            sort,
            ..Default::default()
        });
        assert_eq!(p.total, 2);
    }
    assert!(idx.detail("nonexistent").is_none());

    // Folder cover cache writes only into cache_dir, never into music dir.
    let dir = tmp_dir("cover");
    let music = dir.join("music");
    let cache = dir.join("cache");
    std::fs::create_dir_all(&music).unwrap();
    let track = music.join("song.flac");
    std::fs::write(&track, b"not-a-real-flac").unwrap();
    let png = vec![0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    std::fs::write(music.join("cover.png"), &png).unwrap();
    let cached = cache_album_cover(&track, &cache, "abc123")
        .unwrap()
        .unwrap();
    assert!(cached.starts_with(&cache));
    assert_eq!(cached.extension().and_then(|e| e.to_str()), Some("png"));
    assert_eq!(std::fs::read(&cached).unwrap(), png);
    // Second call reuses existing cache file.
    assert_eq!(
        cache_album_cover(&track, &cache, "abc123")
            .unwrap()
            .unwrap(),
        cached
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn replaygain_parsers_store_empty_and_missing_file_errors() {
    let meta = make_meta("x.flac", "A", "B", "FLAC");
    let tv = read_tag_values(&meta);
    assert_eq!(tv.track_gain_db, Some(-6.48));
    assert_eq!(tv.track_peak, Some(0.912345));
    assert_eq!(tv.album_gain_db, Some(1.25));
    assert_eq!(tv.album_peak, Some(0.99));
    assert_eq!(parse_gain_db("not-a-db"), None);
    assert_eq!(parse_peak("-0.5"), None);
    assert_eq!(parse_peak("NaN"), None);
    assert_eq!(format_gain_db(-3.2), "-3.20 dB");
    assert_eq!(format_peak(0.5), "0.500000");

    let mut store = ReplayGainStore::open(Path::new(":memory:")).unwrap();
    assert!(store.is_empty().unwrap());
    assert_eq!(store.len().unwrap(), 0);
    assert!(store.get(Path::new("does-not-exist.wav")).is_err());
    assert!(store
        .store(Path::new("does-not-exist.wav"), &TrackGain::default())
        .is_err());
    assert!(write_tags(Path::new("does-not-exist.flac"), &TrackGain::default()).is_err());
}

#[test]
fn cue_and_playlists_edge_cases() {
    let dir = tmp_dir("pl-cue");
    let cue_path = dir.join("disc.cue");
    std::fs::write(
        &cue_path,
        "TITLE \"Disc\"\nFILE \"a.flac\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"One\"\n    INDEX 00 00:00:00\n    INDEX 01 00:02:00\n",
    )
    .unwrap();
    let sheet = parse_cue(&cue_path).unwrap();
    let tracks: Vec<_> = sheet.tracks().collect();
    assert_eq!(tracks.len(), 1);
    assert_eq!(tracks[0].1.index01_cdframes, 2 * 75);
    assert_eq!(tracks[0].1.in_file_pregap_cdframes(), Some(2 * 75));

    // Empty cue parses to an empty sheet; missing cue errors cleanly.
    let empty_cue = dir.join("empty.cue");
    std::fs::write(&empty_cue, "").unwrap();
    assert_eq!(parse_cue(&empty_cue).unwrap().tracks().count(), 0);
    assert!(parse_cue(&dir.join("missing.cue")).is_err());

    let mut pls = Playlists::open(Path::new(":memory:")).unwrap();
    let id = pls.create("Jazz", true).unwrap();
    assert_eq!(pls.current().unwrap(), Some(id));
    assert_eq!(pls.list().unwrap().len(), 1);
    let track = lyra_core::TrackRef::file(dir.join("a.flac").to_string_lossy().into_owned());
    assert!(pls.add_items(9999, std::slice::from_ref(&track)).is_err());
    pls.add_items(id, std::slice::from_ref(&track)).unwrap();
    assert_eq!(pls.item_count(id).unwrap(), 1);
    let row_id = pls.rows(id).unwrap()[0].item_id;
    assert!(!pls.set_row_loop(id, 9999, 2).unwrap());
    assert_eq!(pls.rows(id).unwrap()[0].loop_count, 1);
    pls.rename(9999, "Nope").unwrap();
    assert_eq!(pls.list().unwrap()[0].title, "Jazz");
    pls.remove(9999).unwrap();
    assert_eq!(pls.list().unwrap().len(), 1);
    assert!(pls.set_current(9999).is_err());
    assert!(!pls.move_row(id, row_id, Some(9999)).unwrap());
    assert!(!pls.sort_rows(id, &[row_id, 9999]).unwrap());
    assert_eq!(pls.item_count(id).unwrap(), 1);
    let m3u = dir.join("out.m3u");
    pls.export_m3u(id, &m3u).unwrap();
    let imported = pls.import_m3u(&m3u).unwrap();
    assert_eq!(pls.item_count(imported).unwrap(), 1);
    pls.clear(id).unwrap();
    assert!(pls.items(id).unwrap().is_empty());
    pls.remove(id).unwrap();
    pls.remove(imported).unwrap();
    assert!(pls.list().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}
