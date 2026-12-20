//! A drive that disappears and comes back must not shift playlist rows (hardening
//! review H-1, adapted from its `repro_rows.rs`). A temporary `subst` drive stands
//! in for a USB stick. The test is skipped when no drive letter can be borrowed.
#![cfg(windows)]

use std::path::Path;
use std::process::Command;

use lyra_core::TrackRef;
use lyra_library::Playlists;
use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;

const DRIVE_NO_ROOT_DIR: u32 = 1;

fn subst(args: &[&str]) -> bool {
    Command::new(r"C:\Windows\System32\subst.exe")
        .args(args)
        .status()
        .is_ok_and(|s| s.success())
}

fn letter_is_free(letter: char) -> bool {
    let root: Vec<u16> = format!("{letter}:\\").encode_utf16().chain([0]).collect();
    // SAFETY: `root` is a NUL-terminated UTF-16 drive root that lives for the call.
    unsafe { GetDriveTypeW(root.as_ptr()) == DRIVE_NO_ROOT_DIR }
}

/// A borrowed drive letter. Dropping it removes the mapping.
struct Drive {
    letter: String,
    target: String,
}

impl Drive {
    /// `None` only when no drive letter is free. Free letters that `subst` cannot
    /// map are a failure, so a broken setup never passes without testing anything.
    fn borrow(target: &Path) -> Option<Self> {
        let target = target.to_str().unwrap().to_owned();
        let free: Vec<char> = ('D'..='Y').rev().filter(|&c| letter_is_free(c)).collect();
        if free.is_empty() {
            return None;
        }
        let drive = free.iter().find_map(|c| {
            let letter = format!("{c}:");
            subst(&[&letter, &target]).then(|| Self {
                letter,
                target: target.clone(),
            })
        });
        assert!(
            drive.is_some(),
            "subst could not map any of the free letters {free:?}"
        );
        drive
    }

    fn unplug(&self) {
        assert!(subst(&[&self.letter, "/d"]), "remove {}", self.letter);
    }

    fn plug(&self) {
        assert!(
            subst(&[&self.letter, &self.target]),
            "restore {}",
            self.letter
        );
    }
}

impl Drop for Drive {
    fn drop(&mut self) {
        subst(&[&self.letter, "/d"]);
    }
}

fn names(store: &Playlists, id: i64) -> Vec<String> {
    store
        .items(id)
        .unwrap()
        .iter()
        .map(|t| {
            Path::new(&t.path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned()
        })
        .collect()
}

#[test]
fn rows_keep_their_place_when_a_usb_drive_is_unplugged() {
    let root = std::env::temp_dir().join(format!("lyra-drive-change-{}", std::process::id()));
    let usb = root.join("usb");
    std::fs::create_dir_all(&usb).unwrap();
    std::fs::write(usb.join("a.flac"), b"").unwrap();
    for name in ["b.flac", "c.flac"] {
        std::fs::write(root.join(name), b"").unwrap();
    }
    let Some(drive) = Drive::borrow(&usb) else {
        eprintln!("skipped: no free drive letter for subst");
        let _ = std::fs::remove_dir_all(&root);
        return;
    };

    let mut store = Playlists::open(&root.join("pl.sqlite")).unwrap();
    let id = store.create("usb", false).unwrap();
    let a = format!("{}\\a.flac", drive.letter);
    let b = root.join("b.flac").to_string_lossy().into_owned();
    let c = root.join("c.flac").to_string_lossy().into_owned();
    store
        .add_items(
            id,
            &[
                TrackRef::file(a),
                TrackRef::file(b.clone()),
                TrackRef::file(c),
            ],
        )
        .unwrap();
    // What the user sees while the stick is plugged in.
    let seen = store.rows(id).unwrap();
    assert!(seen.iter().all(|r| r.available));

    // The stick is unplugged; the list on screen is not refreshed.
    drive.unplug();
    let now = store.rows(id).unwrap();
    assert_eq!(
        now.iter().map(|r| r.item_id).collect::<Vec<_>>(),
        seen.iter().map(|r| r.item_id).collect::<Vec<_>>(),
        "rows stay in place"
    );
    assert!(!now[0].available, "the row on the missing drive is skipped");

    // Play-at row 1 ("b.flac"): the queue holds the available rows only.
    let queue: Vec<_> = now.iter().filter(|r| r.available).collect();
    let played = queue.iter().find(|r| r.item_id == seen[1].item_id).unwrap();
    assert_eq!(
        played.track.path, b,
        "play-at starts the row the user clicked"
    );

    // Remove row 1 ("b.flac").
    assert_eq!(store.remove_rows(id, &[seen[1].item_id]).unwrap(), 1);
    assert_eq!(names(&store, id), ["a.flac", "c.flac"]);

    // The stick comes back: the playlist kept the right rows.
    drive.plug();
    let back = store.rows(id).unwrap();
    assert!(back.iter().all(|r| r.available));
    assert_eq!(names(&store, id), ["a.flac", "c.flac"]);

    drop(store);
    drop(drive);
    let _ = std::fs::remove_dir_all(&root);
}
