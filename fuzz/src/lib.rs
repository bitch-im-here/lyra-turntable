//! Shared helper: Lyra's parsers take a path, libFuzzer gives bytes.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Writes `data` to this process's scratch file and runs `parse` on it.
pub fn with_file(ext: &str, data: &[u8], parse: impl FnOnce(&Path)) {
    static FILE: OnceLock<PathBuf> = OnceLock::new();
    let path = FILE.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("lyra-fuzz-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create the scratch folder");
        dir.join(format!("input.{ext}"))
    });
    std::fs::write(path, data).expect("write the scratch file");
    parse(path);
}

/// Reads the header, then a bounded amount of audio.
pub fn dsd(ext: &str, data: &[u8]) {
    with_file(ext, data, |path| {
        let _ = lyra_dsd::probe(path);
        if let Ok(mut decoder) = lyra_dsd::open(path) {
            let mut buf = Vec::new();
            for _ in 0..64 {
                buf.clear();
                if !matches!(decoder.read(&mut buf), Ok(n) if n > 0) {
                    break;
                }
            }
        }
    });
}

/// Runs `import` on an empty in-memory playlist store.
pub fn playlist(ext: &str, data: &[u8], import: impl FnOnce(&mut lyra_library::Playlists, &Path)) {
    with_file(ext, data, |path| {
        let mut store =
            lyra_library::Playlists::open(Path::new(":memory:")).expect("open the store");
        import(&mut store, path);
    });
}
