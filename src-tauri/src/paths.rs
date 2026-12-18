use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// The app config dir (created if needed). Honors a `LYRA_CONFIG_DIR` override so
/// the real-app test harness can isolate settings, caches, and DBs from the
/// installed app's real profile (`app_config_dir()` on Windows ignores `APPDATA`).
pub fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = match std::env::var_os("LYRA_CONFIG_DIR") {
        // A set-but-empty override must NOT resolve to the process cwd: fall back to
        // the real app config dir.
        Some(d) if !d.is_empty() => PathBuf::from(d),
        _ => app.path().app_config_dir().map_err(|e| e.to_string())?,
    };
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}
