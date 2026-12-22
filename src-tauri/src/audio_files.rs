use std::path::{Path, PathBuf};

/// Collect accepted files depth-first. Skip unreadable entries and accept a
/// single file as a root. Do not recurse through directory symlinks.
pub(super) fn collect_audio_files(
    root: &Path,
    extensions: &[&str],
    out: &mut Vec<PathBuf>,
    cancelled: &impl Fn() -> bool,
) {
    if cancelled() {
        return;
    }
    let accepts = |path: &Path| {
        path.extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| {
                extensions
                    .iter()
                    .any(|allowed| ext.eq_ignore_ascii_case(allowed))
            })
    };
    let Ok(entries) = std::fs::read_dir(root) else {
        if root.is_file() && accepts(root) {
            out.push(root.to_path_buf());
        }
        return;
    };
    for entry in entries {
        if cancelled() {
            return;
        }
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => collect_audio_files(&path, extensions, out, cancelled),
            Ok(_) if accepts(&path) => out.push(path),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn walks_nested_roots_and_respects_each_callers_formats() {
        let root = std::env::temp_dir().join(format!("lyra-audio-files-{}", std::process::id()));
        let album = root.join("artist").join("album");
        std::fs::create_dir_all(&album).unwrap();
        let wav = album.join("track.WAV");
        let dsd = root.join("track.dsf");
        for path in [&wav, &dsd, &root.join("notes.txt")] {
            std::fs::write(path, []).unwrap();
        }

        let mut albums = Vec::new();
        collect_audio_files(&root, crate::albums::AUDIO_EXTENSIONS, &mut albums, &|| {
            false
        });
        albums.sort();
        let mut expected = vec![wav.clone(), dsd];
        expected.sort();
        assert_eq!(albums, expected);

        let mut quality = Vec::new();
        collect_audio_files(
            &root,
            crate::quality::AUDIO_EXTENSIONS,
            &mut quality,
            &|| false,
        );
        collect_audio_files(
            &wav,
            crate::quality::AUDIO_EXTENSIONS,
            &mut quality,
            &|| false,
        );
        assert_eq!(quality, vec![wav.clone(), wav]);

        let checks = std::cell::Cell::new(0);
        let mut partial = Vec::new();
        collect_audio_files(
            &root,
            crate::albums::AUDIO_EXTENSIONS,
            &mut partial,
            &|| {
                checks.set(checks.get() + 1);
                checks.get() > 1
            },
        );
        assert_eq!(checks.get(), 2);
        assert!(partial.is_empty());
    }
}
