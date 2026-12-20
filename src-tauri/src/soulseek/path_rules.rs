//! Allowlist path checks for Soulseek commands (`soulseek_enable`,
//! `soulseek_open_folder`). Reuses `lyra_library::is_local_entry` so share and
//! download paths follow the same local-drive rules as playlists and cue sheets.
//! Symlinks/junctions inside local folders remain a documented limit.

use std::path::{Component, Path, PathBuf};

use lyra_library::is_local_entry;

fn has_parent_dir(path: &Path) -> bool {
    path.components().any(|c| matches!(c, Component::ParentDir))
}

fn check_local_abs_path(raw: &str, label: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{label} path is empty"));
    }
    if trimmed.contains('"') {
        return Err(format!(
            "Refused {label}: path contains invalid quote character"
        ));
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() || !is_local_entry(&path) || has_parent_dir(&path) {
        return Err(format!(
            "Refused {label}: must be an absolute local folder or file path without '..'"
        ));
    }
    Ok(path)
}

/// Normalized path segments for component-wise prefix/equality checks (never raw
/// string `starts_with`, so `C:\dl_other` cannot match `C:\dl`). Case-insensitive
/// on Windows.
fn norm_components(path: &Path) -> Vec<String> {
    path.components()
        .filter_map(|c| match c {
            Component::CurDir => None,
            other => {
                let s = other.as_os_str().to_string_lossy();
                if cfg!(windows) {
                    Some(s.to_ascii_lowercase())
                } else {
                    Some(s.into_owned())
                }
            }
        })
        .collect()
}

fn is_same_or_inside(target: &Path, root: &Path) -> bool {
    let t = norm_components(target);
    let r = norm_components(root);
    !r.is_empty() && t.len() >= r.len() && t[..r.len()] == r[..]
}

fn is_same_path(target: &Path, known: &Path) -> bool {
    let t = norm_components(target);
    let k = norm_components(known);
    !k.is_empty() && t == k
}

/// Validate every share folder passed to `soulseek_enable`.
/// Each entry must be an existing absolute local directory per `entry_path.rs`.
pub(super) fn validate_share_folders(shares: &[String]) -> Result<Vec<PathBuf>, String> {
    let mut out = Vec::with_capacity(shares.len());
    for raw in shares {
        let path = check_local_abs_path(raw, "share folder")?;
        if !path.is_dir() {
            return Err(format!(
                "Refused share folder: folder does not exist ({})",
                path.display()
            ));
        }
        out.push(path);
    }
    Ok(out)
}

/// Validate an explicit downloads folder passed to `soulseek_enable`.
/// Allows a not-yet-created path under a local drive because `ensure_dirs()` creates it.
pub(super) fn validate_downloads_dir(raw: &str) -> Result<PathBuf, String> {
    let path = check_local_abs_path(raw, "downloads folder")?;
    if path.exists() && !path.is_dir() {
        return Err(format!(
            "Refused downloads folder: path is not a folder ({})",
            path.display()
        ));
    }
    Ok(path)
}

/// Allowlist check for `soulseek_open_folder`: only the Soulseek download folder,
/// files inside it, or files Lyra lists from a local drive may be opened.
pub(super) fn check_open_folder_target(
    raw: &str,
    downloads_dirs: &[PathBuf],
    known_paths: &[String],
) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("No folder path configured".into());
    }
    let target = check_local_abs_path(trimmed, "folder target")?;
    let in_downloads = downloads_dirs.iter().any(|dir| {
        dir.is_absolute()
            && is_local_entry(dir)
            && !has_parent_dir(dir)
            && is_same_or_inside(&target, dir)
    });
    if in_downloads {
        return Ok(target);
    }
    let in_known = known_paths.iter().any(|k| {
        let kp = Path::new(k);
        kp.is_absolute() && is_local_entry(kp) && !has_parent_dir(kp) && is_same_path(&target, kp)
    });
    if in_known {
        return Ok(target);
    }
    Err("Refused: only the Soulseek downloads folder or files listed by Lyra on a local drive can be opened".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU32, Ordering};

    fn tmp_dir(tag: &str) -> PathBuf {
        static N: AtomicU32 = AtomicU32::new(0);
        let d = std::env::temp_dir().join(format!(
            "lyra-slsk-paths-{tag}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn share_folders_accept_existing_local_dirs_only() {
        let dir = tmp_dir("shares");
        let sub = dir.join("music");
        let file = dir.join("track.flac");
        let missing = dir.join("missing");
        fs::create_dir_all(&sub).unwrap();
        fs::write(&file, b"x").unwrap();

        let ok = validate_share_folders(&[sub.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(ok, vec![sub.clone()]);

        for bad in [
            String::new(),
            "   ".into(),
            "relative/music".into(),
            missing.to_string_lossy().into_owned(),
            file.to_string_lossy().into_owned(),
            r"\\server\share\music".into(),
            format!(r"\\?\{}", sub.display()),
            format!("{}:stream", sub.display()),
            format!("{}\0bad", sub.display()),
            format!(r"{}\CON", dir.display()),
            format!(r"{}\..\{}", sub.display(), "music"),
        ] {
            assert!(
                validate_share_folders(std::slice::from_ref(&bad)).is_err(),
                "expected share refusal for {bad:?}"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn downloads_dir_accepts_local_folder_or_new_path_and_refuses_files_and_non_local() {
        let dir = tmp_dir("dl");
        let existing = dir.join("dl");
        let future = dir.join("new-dl");
        let file = dir.join("not-a-dir.txt");
        fs::create_dir_all(&existing).unwrap();
        fs::write(&file, b"x").unwrap();

        assert!(validate_downloads_dir(&existing.to_string_lossy()).is_ok());
        assert!(validate_downloads_dir(&future.to_string_lossy()).is_ok());

        for bad in [
            "",
            "relative/dl",
            r"\\server\share\dl",
            r"\\?\C:\dl",
            r"C:\dl:ads",
            "C:\\dl\0x",
            r"C:\dl\NUL",
            r"C:\dl\..\escape",
        ] {
            assert!(
                validate_downloads_dir(bad).is_err(),
                "expected downloads refusal for {bad:?}"
            );
        }
        assert!(validate_downloads_dir(&file.to_string_lossy()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_folder_allows_only_downloads_tree_or_known_local_files() {
        let dir = tmp_dir("open");
        let dl = dir.join("downloads");
        let dl_sub = dl.join("artist");
        let dl_file = dl_sub.join("song.flac");
        let sibling = dir.join("downloads_other");
        let sibling_file = sibling.join("secret.txt");
        let listed = dir.join("library").join("track.flac");
        let unlisted = dir.join("private").join("notes.txt");

        fs::create_dir_all(&dl_sub).unwrap();
        fs::create_dir_all(&sibling).unwrap();
        fs::create_dir_all(listed.parent().unwrap()).unwrap();
        fs::create_dir_all(unlisted.parent().unwrap()).unwrap();
        fs::write(&dl_file, b"x").unwrap();
        fs::write(&sibling_file, b"x").unwrap();
        fs::write(&listed, b"x").unwrap();
        fs::write(&unlisted, b"x").unwrap();

        let dl_dirs = vec![dl.clone()];
        let known = vec![listed.to_string_lossy().into_owned()];

        // Allowed: download folder itself, file inside it, slash-normalized/case variant, listed file.
        assert!(check_open_folder_target(&dl.to_string_lossy(), &dl_dirs, &known).is_ok());
        assert!(check_open_folder_target(&dl_file.to_string_lossy(), &dl_dirs, &known).is_ok());
        let slash_variant = dl_file.to_string_lossy().replace('\\', "/");
        assert!(check_open_folder_target(&slash_variant, &dl_dirs, &known).is_ok());
        assert!(check_open_folder_target(&listed.to_string_lossy(), &dl_dirs, &known).is_ok());
        #[cfg(windows)]
        {
            let upper = dl_file.to_string_lossy().to_ascii_uppercase();
            assert!(check_open_folder_target(&upper, &dl_dirs, &known).is_ok());
        }

        // Refused: empty, relative, prefix sibling, traversal, unlisted file, UNC, verbatim, quotes, ADS, control.
        let escape = format!(r"{}\..\..\private\notes.txt", dl.display());
        for bad in [
            String::new(),
            "downloads".into(),
            sibling.to_string_lossy().into_owned(),
            sibling_file.to_string_lossy().into_owned(),
            unlisted.to_string_lossy().into_owned(),
            listed.parent().unwrap().to_string_lossy().into_owned(),
            escape,
            r"\\server\share\song.flac".into(),
            format!(r"\\?\{}", dl_file.display()),
            format!("{}:stream", dl_file.display()),
            format!("{}\"evil", dl_file.display()),
            format!("{}\0evil", dl_file.display()),
        ] {
            assert!(
                check_open_folder_target(&bad, &dl_dirs, &known).is_err(),
                "expected open_folder refusal for {bad:?}"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_folder_refuses_non_local_even_if_in_known_list() {
        let unc = r"\\server\share\song.flac".to_string();
        assert!(check_open_folder_target(&unc, &[], std::slice::from_ref(&unc)).is_err());
    }
}
