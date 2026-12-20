// applog bootstrap: put `applog.conf` and `logs/` in the app config dir (docs/APPLOG.md).
// applog reads both relative to the working directory, so `init` moves the cwd there first.
use std::path::{Path, PathBuf};

pub const DEFAULT_CONF: &str =
    "level=info\nlib_level=warn\nfile=logs/app.log\nrotation=daily\nkeep=14\n";
const IDENTIFIER: &str = "com.hoai.turntable";

/// The same directory as `settings::config_dir`, without needing an `AppHandle`
/// (this runs before Tauri starts). `LYRA_CONFIG_DIR` wins when set and non-empty.
pub fn default_config_dir() -> Option<PathBuf> {
    match std::env::var_os("LYRA_CONFIG_DIR") {
        Some(d) if !d.is_empty() => Some(PathBuf::from(d)),
        _ => std::env::var_os("APPDATA").map(|a| Path::new(&a).join(IDENTIFIER)),
    }
}

/// Relative path arguments become absolute against `cwd`, so changing the working
/// directory later does not break "Open with". Flags and absolute paths are kept.
pub fn absolutize_args(args: impl IntoIterator<Item = String>, cwd: &Path) -> Vec<String> {
    args.into_iter()
        .map(|a| {
            if a.starts_with('/') || a.starts_with('-') || Path::new(&a).is_absolute() {
                a
            } else {
                cwd.join(&a).to_string_lossy().into_owned()
            }
        })
        .collect()
}

/// Create `dir` and a default `applog.conf` if there is none.
fn prepare(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let conf = dir.join("applog.conf");
    if !conf.exists() {
        std::fs::write(conf, DEFAULT_CONF)?;
    }
    Ok(())
}

/// Call once, first thing in `run()`. On any failure it reports to stderr and returns:
/// the app must start even when logging cannot.
pub fn init() {
    let Some(dir) = default_config_dir() else {
        eprintln!("applog: no config dir (APPDATA unset); logging disabled");
        return;
    };
    if let Err(e) = prepare(&dir).and_then(|()| std::env::set_current_dir(&dir)) {
        eprintln!(
            "applog: cannot use {}: {e}; logging disabled",
            dir.display()
        );
        return;
    }
    applog::init();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::ENV_LOCK as ENV;

    fn temp(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("lyra-applog-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        p
    }

    #[test]
    fn config_dir_ends_with_identifier() {
        let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
        std::env::remove_var("LYRA_CONFIG_DIR");
        assert!(default_config_dir().unwrap().ends_with(IDENTIFIER));
    }

    #[test]
    fn empty_override_falls_back() {
        let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("LYRA_CONFIG_DIR", "");
        let d = default_config_dir().unwrap();
        std::env::remove_var("LYRA_CONFIG_DIR");
        assert!(d.ends_with(IDENTIFIER));
    }

    #[test]
    fn override_used_when_set() {
        let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("LYRA_CONFIG_DIR", r"C:\x\y");
        let d = default_config_dir().unwrap();
        std::env::remove_var("LYRA_CONFIG_DIR");
        assert_eq!(d, PathBuf::from(r"C:\x\y"));
    }

    #[test]
    fn absolutize_joins_relative_and_keeps_absolute_and_flags() {
        let cwd = Path::new(r"C:\work");
        let out = absolutize_args(
            [
                "song.flac".to_string(),
                r"D:\m\a.flac".to_string(),
                "--foo".to_string(),
                "/hide".to_string(),
            ],
            cwd,
        );
        assert_eq!(
            out,
            vec![r"C:\work\song.flac", r"D:\m\a.flac", "--foo", "/hide"]
        );
    }

    #[test]
    fn prepare_writes_default_conf_once_and_keeps_user_edits() {
        let dir = temp("prepare");
        prepare(&dir).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("applog.conf")).unwrap(),
            DEFAULT_CONF
        );
        std::fs::write(dir.join("applog.conf"), "level=debug\n").unwrap();
        prepare(&dir).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("applog.conf")).unwrap(),
            "level=debug\n"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_with_unwritable_dir_does_not_panic_or_chdir() {
        let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let file = temp("blocker");
        std::fs::write(&file, b"x").unwrap(); // a file, so `file/sub` can never be created
        std::env::set_var("LYRA_CONFIG_DIR", file.join("sub"));
        let before = std::env::current_dir().unwrap();
        init();
        std::env::remove_var("LYRA_CONFIG_DIR");
        assert_eq!(std::env::current_dir().unwrap(), before);
        let _ = std::fs::remove_file(&file);
    }
}
