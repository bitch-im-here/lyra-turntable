use std::path::{Path, PathBuf};

/// Collect accepted files depth-first. Skip unreadable entries and accept a
/// single file as a root. Do not recurse through directory symlinks.
pub(super) fn collect_audio_files(root: &Path, extensions: &[&str], out: &mut Vec<PathBuf>) {
    let accepts = |path: &Path| {
        path.extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| extensions.iter().any(|allowed| ext.eq_ignore_ascii_case(allowed)))
    };
    let Ok(entries) = std::fs::read_dir(root) else {
        if root.is_file() && accepts(root) {
            out.push(root.to_path_buf());
        }
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => collect_audio_files(&path, extensions, out),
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
        collect_audio_files(&root, crate::albums::AUDIO_EXTENSIONS, &mut albums);
        albums.sort();
        let mut expected = vec![wav.clone(), dsd];
        expected.sort();
        assert_eq!(albums, expected);

        let mut quality = Vec::new();
        collect_audio_files(&root, crate::quality::AUDIO_EXTENSIONS, &mut quality);
        collect_audio_files(&wav, crate::quality::AUDIO_EXTENSIONS, &mut quality);
        assert_eq!(quality, vec![wav.clone(), wav]);
    }
}
