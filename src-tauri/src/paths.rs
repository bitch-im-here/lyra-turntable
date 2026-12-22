use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// The app config dir (created if needed). Honors a `LYRA_CONFIG_DIR` override so
/// the real-app test harness can isolate settings, caches, and DBs from the
/// installed app's real profile (`app_config_dir()` on Windows ignores `APPDATA`).
pub fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    resolve_config_dir(std::env::var_os("LYRA_CONFIG_DIR"), || {
        app.path().app_config_dir().map_err(|e| e.to_string())
    })
}

/// Body of [`config_dir`] with the override value and the app's own config dir passed in.
fn resolve_config_dir(
    override_dir: Option<std::ffi::OsString>,
    app_dir: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<PathBuf, String> {
    let dir = match override_dir {
        // A set-but-empty override must NOT resolve to the process cwd: fall back to
        // the real app config dir.
        Some(d) if !d.is_empty() => PathBuf::from(d),
        _ => app_dir()?,
    };
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Serialises tests that read or write process environment variables.
#[cfg(test)]
pub(crate) static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("lyra-paths-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        p
    }

    #[test]
    fn override_is_used_and_created_without_asking_the_app() {
        let base = temp("ovr");
        let nested = base.join("a").join("b");
        let got = resolve_config_dir(Some(nested.clone().into_os_string()), || {
            panic!("the app dir must not be resolved when an override is set")
        })
        .unwrap();
        assert_eq!(got, nested);
        assert!(nested.is_dir());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn empty_or_missing_override_falls_back_to_app_dir() {
        let base = temp("fb");
        for ovr in [None, Some(std::ffi::OsString::new())] {
            let got = resolve_config_dir(ovr, || Ok(base.join("app"))).unwrap();
            assert_eq!(got, base.join("app"));
            assert!(got.is_dir());
        }
        let err = resolve_config_dir(None, || Err("no home".to_string())).unwrap_err();
        assert_eq!(err, "no home");
        // A file in the way makes create_dir_all fail; the error is returned, not a panic.
        let blocker = base.join("file");
        std::fs::write(&blocker, b"x").unwrap();
        assert!(resolve_config_dir(
            Some(blocker.join("sub").into_os_string()),
            || unreachable!()
        )
        .is_err());
        let _ = std::fs::remove_dir_all(&base);
    }
}
