//! Shared path rules for native playlists and cue sheets.

use std::path::{Path, PathBuf};

/// Cache drive types for a single read or edit, never across playlist loads.
#[derive(Default)]
pub(crate) struct EntryPaths {
    #[cfg(windows)]
    drives: [Option<bool>; 26],
}

impl EntryPaths {
    pub fn allows(&mut self, path: &Path) -> bool {
        if !path.to_str().is_some_and(valid_name) {
            return false;
        }
        #[cfg(windows)]
        {
            use std::path::{Component, Prefix};
            let Ok(absolute) = std::path::absolute(path) else {
                return false;
            };
            let Some(Component::Prefix(prefix)) = absolute.components().next() else {
                return false;
            };
            let Prefix::Disk(letter) = prefix.kind() else {
                return false;
            };
            let slot = &mut self.drives[usize::from(letter.to_ascii_uppercase() - b'A')];
            *slot.get_or_insert_with(|| local_drive(letter))
        }
        #[cfg(not(windows))]
        true
    }

    /// A snapshot where one drive letter is known to be present or missing.
    #[cfg(test)]
    pub fn with_drive(letter: u8, local: bool) -> Self {
        let mut paths = Self::default();
        #[cfg(windows)]
        {
            paths.drives[usize::from(letter.to_ascii_uppercase() - b'A')] = Some(local);
        }
        #[cfg(not(windows))]
        let _ = (letter, local);
        paths
    }

    /// Check both the name and the resolved path, including its source directory.
    pub fn resolve(&mut self, base: Option<&Path>, name: &str) -> Option<PathBuf> {
        let path = Path::new(name);
        let resolved = match base {
            Some(dir) if !path.is_absolute() => {
                if !valid_name(name) {
                    return None;
                }
                dir.join(path)
            }
            _ => path.to_owned(),
        };
        self.allows(&resolved).then_some(resolved)
    }
}

/// Whether a native playlist can use this path. No file needs to exist.
pub fn is_local_entry(path: &Path) -> bool {
    EntryPaths::default().allows(path)
}

fn valid_name(name: &str) -> bool {
    if name.trim().is_empty() || name.chars().any(char::is_control) {
        return false;
    }
    let tail = match name.as_bytes() {
        [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic() => &name[3..],
        [b'/' | b'\\', b'/' | b'\\', ..] | [b'\\', ..] => return false,
        #[cfg(windows)]
        [b'/', ..] => return false,
        _ => name,
    };
    !tail.contains(':') && !tail.split(['/', '\\']).any(reserved_component)
}

fn reserved_component(component: &str) -> bool {
    let stem = component
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ');
    if ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"]
        .iter()
        .any(|s| stem.eq_ignore_ascii_case(s))
    {
        return true;
    }
    let Some(prefix) = stem.get(..3) else {
        return false;
    };
    (prefix.eq_ignore_ascii_case("COM") || prefix.eq_ignore_ascii_case("LPT"))
        && matches!(
            &stem[3..],
            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
        )
}

#[cfg(windows)]
fn local_drive(letter: u8) -> bool {
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;

    let root = [u16::from(letter), b':' as u16, b'\\' as u16, 0];
    // SAFETY: root is a live, NUL-terminated UTF-16 drive root for this call.
    #[allow(unsafe_code)]
    let kind = unsafe { GetDriveTypeW(root.as_ptr()) };
    local_drive_kind(kind)
}

/// Fixed and removable disks, optical drives (also mounted ISO images) and RAM
/// disks are local. Network drives and drive letters with nothing behind them are not.
#[cfg(windows)]
fn local_drive_kind(kind: u32) -> bool {
    use windows_sys::Win32::System::WindowsProgramming::{
        DRIVE_CDROM, DRIVE_FIXED, DRIVE_RAMDISK, DRIVE_REMOVABLE,
    };
    matches!(
        kind,
        DRIVE_FIXED | DRIVE_REMOVABLE | DRIVE_CDROM | DRIVE_RAMDISK
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn drive_kinds_that_count_as_local() {
        use windows_sys::Win32::System::WindowsProgramming::{
            DRIVE_CDROM, DRIVE_FIXED, DRIVE_NO_ROOT_DIR, DRIVE_RAMDISK, DRIVE_REMOTE,
            DRIVE_REMOVABLE, DRIVE_UNKNOWN,
        };
        for kind in [DRIVE_FIXED, DRIVE_REMOVABLE, DRIVE_CDROM, DRIVE_RAMDISK] {
            assert!(local_drive_kind(kind), "{kind}");
        }
        for kind in [DRIVE_REMOTE, DRIVE_NO_ROOT_DIR, DRIVE_UNKNOWN] {
            assert!(!local_drive_kind(kind), "{kind}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn entry_paths_check_the_resolved_drive() {
        let mut paths = EntryPaths::default();
        paths.drives[25] = Some(false);
        assert!(!paths.allows(Path::new(r"z:\Music\one.flac")));
        assert!(paths
            .resolve(Some(Path::new("Z:/Music")), "one.flac")
            .is_none());
    }

    #[test]
    fn entry_paths_preserve_ordinary_names() {
        for name in ["../Mélodie.flac", "mix/console.wav", "COM10.mp3", "夏.wav"] {
            assert!(is_local_entry(Path::new(name)), "{name}");
        }
        for name in [
            r"C:relative.wav",
            r"\rooted.wav",
            r"\\?\C:\Music\song.wav",
            "dir/nul .wav",
            "aux",
            "COM¹.wav",
            "lpt3",
            "CONOUT$",
            "a.flac:other",
            "a\0b",
        ] {
            assert!(!is_local_entry(Path::new(name)), "{name}");
        }
    }
}
