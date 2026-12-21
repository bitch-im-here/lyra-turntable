//! Native file selection for playlist and AutoEQ commands.

use std::path::PathBuf;
use tauri::Window;
use tauri_plugin_dialog::{DialogExt, FilePath};

#[derive(Clone, Copy)]
pub enum FileDialog {
    ImportAutoEq,
    ImportPlaylist,
    ExportPlaylist,
}

impl FileDialog {
    fn extensions(self) -> &'static [&'static str] {
        match self {
            Self::ImportAutoEq => &["txt"],
            Self::ImportPlaylist | Self::ExportPlaylist => &["m3u8", "m3u"],
        }
    }

    pub async fn select(self, window: Window) -> Result<Option<PathBuf>, String> {
        tauri::async_runtime::spawn_blocking(move || {
            let (title, label) = match self {
                Self::ImportAutoEq => ("Import AutoEQ ParametricEq.txt", "AutoEQ"),
                Self::ImportPlaylist => ("Open playlist", "Playlist"),
                Self::ExportPlaylist => ("Save playlist", "Playlist"),
            };
            let dialog = window
                .dialog()
                .file()
                .set_parent(&window)
                .set_title(title)
                .add_filter(label, self.extensions());
            let selection = match self {
                Self::ExportPlaylist => dialog.blocking_save_file(),
                _ => dialog.blocking_pick_file(),
            };
            selection.map(|file| self.validate(file)).transpose()
        })
        .await
        .map_err(|e| e.to_string())?
    }

    fn validate(self, file: FilePath) -> Result<PathBuf, String> {
        let FilePath::Path(path) = file.simplified() else {
            return Err("Choose a file on disk".into());
        };
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        if !self
            .extensions()
            .iter()
            .any(|e| ext.eq_ignore_ascii_case(e))
        {
            return Err(format!(
                "Expected a .{} file",
                self.extensions().join(" or .")
            ));
        }
        Ok(path)
    }
}

#[cfg(test)]
mod tests {
    use super::FileDialog::*;
    use super::*;

    #[test]
    fn selection_matches_the_dialog_format() {
        let file = |name: &str| FilePath::Path(name.into());
        for dialog in [ImportPlaylist, ExportPlaylist] {
            assert!(dialog.validate(file("mix.M3U")).is_ok());
            assert!(dialog.validate(file("mix.m3u8")).is_ok());
            assert!(dialog.validate(file("mix.m3u8.txt")).is_err());
            assert!(dialog.validate(file("mix")).is_err());
        }
        assert!(ImportAutoEq.validate(file("preset.TXT")).is_ok());
        assert!(ImportAutoEq.validate(file("preset.dat")).is_err());
    }
}
