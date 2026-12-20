//! R20 — crash-safe endpoint-volume restore around the per-device Test DoP flow.
//!
//! The Test DoP flow lowers the DAC's endpoint volume to a safe level, plays a
//! near-silent DSD64 signal with `force_dop`, then restores the volume. The webview
//! normally restores it (on finish, and on unmount). But if the app is **closed or
//! crashes mid-test**, that in-memory restore never runs and the DAC is left turned
//! down (found on hw-002, BACKLOG #9).
//!
//! Fix: the webview **arms** a restore — persisting `{device_id, level}` to disk —
//! right BEFORE it lowers the volume, and **disarms** it after a clean restore. Any
//! armed record is then honored on the next app start (crash recovery) and on process
//! exit (abrupt close): the endpoint volume is set back and the record cleared. The
//! record lives in the app config dir (honoring `LYRA_CONFIG_DIR`), so tests isolate
//! from the real profile.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

/// A pending endpoint-volume restore: the level to put back on `device_id`
/// (empty = system default endpoint).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct PendingRestore {
    pub device_id: String,
    pub level: f32,
}

const FILE: &str = "dop-test-pending.json";

fn rec_path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

/// Persist a pending restore in `dir`. Pure file I/O so it is unit-testable.
fn write_rec(dir: &Path, rec: &PendingRestore) -> Result<(), String> {
    let s = serde_json::to_string(rec).map_err(|e| e.to_string())?;
    if read_rec(dir).is_some() {
        return Err("A previous DoP volume restore is still pending".into());
    }
    crate::settings::write_atomic(&rec_path(dir), &s)
}

/// Read a pending restore from `dir`, if one is armed (and parseable).
fn read_rec(dir: &Path) -> Option<PendingRestore> {
    let s = std::fs::read_to_string(rec_path(dir)).ok()?;
    serde_json::from_str(&s).ok()
}

fn clear_rec(dir: &Path) -> Result<(), String> {
    std::fs::remove_file(rec_path(dir)).map_err(|e| e.to_string())
}

/// Arm a restore: persist the endpoint volume to put back if the Test DoP does not
/// finish cleanly. The webview calls this right BEFORE it lowers the volume.
#[tauri::command]
pub fn dsd_test_arm_restore(app: AppHandle, device_id: String, level: f32) -> Result<(), String> {
    let dir = crate::paths::config_dir(&app)?;
    arm_in(&dir, device_id, level)
}

/// Body of [`dsd_test_arm_restore`]: validate, then persist the record in `dir`.
fn arm_in(dir: &Path, device_id: String, level: f32) -> Result<(), String> {
    if device_id.is_empty() || !(0.0..=1.0).contains(&level) {
        return Err("Invalid DoP device or volume".into());
    }
    write_rec(dir, &PendingRestore { device_id, level })
}

/// Disarm: the webview restored the volume itself (normal finish), so drop the record.
#[tauri::command]
pub fn dsd_test_disarm_restore(app: AppHandle) -> Result<(), String> {
    clear_rec(&crate::paths::config_dir(&app)?)
}

/// A disconnected endpoint may return before the next startup or exit.
pub fn restore_if_armed(app: &AppHandle) {
    let Ok(dir) = crate::paths::config_dir(app) else {
        return;
    };
    if let Err(e) = restore(&dir, crate::volume::endpoint_volume_set) {
        applog::applog!(
            warn,
            APP_DOP,
            1,
            "DoP volume restore pending",
            P2("error", &e)
        );
    }
}

fn restore(
    dir: &Path,
    set: impl FnOnce(Option<String>, f32) -> Result<(), String>,
) -> Result<(), String> {
    let Some(rec) = read_rec(dir) else {
        return Ok(());
    };
    let device = (!rec.device_id.is_empty()).then_some(rec.device_id);
    set(device, rec.level)?;
    clear_rec(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicU32, Ordering};
        static N: AtomicU32 = AtomicU32::new(0);
        let d = std::env::temp_dir().join(format!(
            "lyra-dop-restore-{}-{}-{}",
            std::process::id(),
            tag,
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn arm_validates_device_and_level_and_refuses_a_second_arm() {
        let d = tmpdir("arm");
        for (dev, level) in [
            ("", 0.5),
            ("{ep}", -0.1),
            ("{ep}", 1.01),
            ("{ep}", f32::NAN),
        ] {
            assert_eq!(
                arm_in(&d, dev.into(), level).unwrap_err(),
                "Invalid DoP device or volume",
                "{dev:?} {level}"
            );
        }
        assert!(read_rec(&d).is_none(), "an invalid arm writes nothing");
        arm_in(&d, "{ep}".into(), 0.0).unwrap();
        assert_eq!(
            read_rec(&d),
            Some(PendingRestore {
                device_id: "{ep}".into(),
                level: 0.0
            })
        );
        // The armed record (the level to put back) must never be overwritten.
        assert!(arm_in(&d, "{ep}".into(), 1.0)
            .unwrap_err()
            .contains("still pending"));
        assert_eq!(read_rec(&d).unwrap().level, 0.0);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn arm_then_read_then_clear_roundtrips() {
        let dir = tmpdir("roundtrip");
        assert_eq!(read_rec(&dir), None, "nothing armed initially");

        let rec = PendingRestore {
            device_id: "dev-xmos".into(),
            level: 0.87,
        };
        write_rec(&dir, &rec).unwrap();
        assert!(rec_path(&dir).exists(), "record written to disk");
        assert_eq!(
            read_rec(&dir),
            Some(rec),
            "armed record reads back identically"
        );

        clear_rec(&dir).unwrap();
        assert_eq!(read_rec(&dir), None, "cleared after a clean finish");
        assert!(!rec_path(&dir).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_restore_survives_until_success_and_cannot_be_overwritten() {
        let dir = tmpdir("retry");
        let rec = PendingRestore {
            device_id: "dac".into(),
            level: 0.4,
        };
        write_rec(&dir, &rec).unwrap();
        assert!(restore(&dir, |_, _| Err("unplugged".into())).is_err());
        assert!(write_rec(
            &dir,
            &PendingRestore {
                device_id: "other".into(),
                level: 0.12
            }
        )
        .is_err());
        restore(&dir, |device, level| {
            assert_eq!(device.as_deref(), Some("dac"));
            assert_eq!(level, rec.level);
            Ok(())
        })
        .unwrap();
        assert!(!rec_path(&dir).exists());
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn default_endpoint_uses_empty_device_id() {
        let dir = tmpdir("default");
        write_rec(
            &dir,
            &PendingRestore {
                device_id: String::new(),
                level: 0.5,
            },
        )
        .unwrap();
        let rec = read_rec(&dir).unwrap();
        assert!(
            rec.device_id.is_empty(),
            "empty id = system default endpoint"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_record_is_ignored_not_panics() {
        let dir = tmpdir("corrupt");
        std::fs::write(rec_path(&dir), b"not json").unwrap();
        assert_eq!(
            read_rec(&dir),
            None,
            "a corrupt record is treated as nothing armed"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
