//! Completed-download → library import hook.
//!
//! When a transfer completes, Lyra emits an event carrying the final local path
//! so the S06 library scan can add the file. slskd's `Transfer` DTO does **not**
//! report the local path, and the exact on-disk layout depends on slskd's
//! configurable destination pattern — so instead of mirroring slskd's internal
//! path math (brittle across versions), Lyra **locates the completed file** under
//! the downloads dir by its sanitised basename and size.
//!
//! This is version-independent and safe: the search is confined to the downloads
//! dir, and the peer-controlled filename is always run through
//! [`crate::sanitize`] first.

use std::path::{Path, PathBuf};

use crate::sanitize::sanitized_basename;

/// Max directory depth walked under the downloads dir when locating a file.
const MAX_DEPTH: usize = 16;

/// Find the completed local file for a finished transfer.
///
/// `remote_filename` is the peer's advertised path; `size` is the expected byte
/// size (0 = unknown, match by name only). Returns the best match under
/// `downloads_dir`: a same-size, same-basename file is preferred over a
/// name-only match.
#[must_use]
pub fn resolve_completed_path(
    downloads_dir: &Path,
    remote_filename: &str,
    size: i64,
) -> Option<PathBuf> {
    let basename = sanitized_basename(remote_filename).ok()?;
    let mut name_only: Option<PathBuf> = None;
    let mut found: Option<PathBuf> = None;
    walk(downloads_dir, 0, &mut |path, file_size| {
        if found.is_some() {
            return;
        }
        let matches_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.eq_ignore_ascii_case(&basename))
            .unwrap_or(false);
        if !matches_name {
            return;
        }
        if size > 0 && file_size == size {
            found = Some(path.to_path_buf());
        } else if name_only.is_none() {
            name_only = Some(path.to_path_buf());
        }
    });
    found.or(name_only)
}

/// Depth-first walk invoking `f(path, size)` for each regular file.
fn walk(dir: &Path, depth: usize, f: &mut impl FnMut(&Path, i64)) {
    if depth > MAX_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        match entry.file_type() {
            Ok(ft) if ft.is_dir() => walk(&path, depth + 1, f),
            Ok(ft) if ft.is_file() => {
                let size = entry.metadata().map(|m| m.len() as i64).unwrap_or(0);
                f(&path, size);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let mut b = [0u8; 4];
        let _ = getrandom::getrandom(&mut b);
        let d = std::env::temp_dir().join(format!(
            "lyra-import-{}-{}",
            std::process::id(),
            u32::from_le_bytes(b)
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn finds_by_name_and_size() {
        let dl = tmp();
        let sub = dl.join("alice").join("Album");
        std::fs::create_dir_all(&sub).unwrap();
        let f = sub.join("track.flac");
        std::fs::write(&f, b"1234567890").unwrap();
        let got = resolve_completed_path(&dl, "@alice\\Music\\Album\\track.flac", 10).unwrap();
        assert_eq!(got, f);
        let _ = std::fs::remove_dir_all(&dl);
    }

    #[test]
    fn name_only_fallback_when_size_unknown() {
        let dl = tmp();
        let f = dl.join("song.dsf");
        std::fs::write(&f, b"abc").unwrap();
        let got = resolve_completed_path(&dl, "x\\y\\song.dsf", 0).unwrap();
        assert_eq!(got, f);
        let _ = std::fs::remove_dir_all(&dl);
    }

    #[test]
    fn prefers_exact_size_match() {
        let dl = tmp();
        let a = dl.join("a");
        let b = dl.join("b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("dup.flac"), b"short").unwrap(); // size 5
        std::fs::write(b.join("dup.flac"), b"exactsize!!").unwrap(); // size 11
        let got = resolve_completed_path(&dl, "p\\dup.flac", 11).unwrap();
        assert_eq!(got, b.join("dup.flac"));
        let _ = std::fs::remove_dir_all(&dl);
    }

    #[test]
    fn none_when_absent() {
        let dl = tmp();
        assert!(resolve_completed_path(&dl, "nope\\missing.flac", 1).is_none());
        let _ = std::fs::remove_dir_all(&dl);
    }
}
