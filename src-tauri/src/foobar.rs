//! Legacy foobar2000 process lifecycle, Windows "Open with" registration,
//! tray menu integration, and pending CLI file forwarding.

use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};
use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
    SetForegroundWindow, ShowWindow, SW_HIDE, SW_RESTORE,
};

const FOOBAR: &str = r"C:\Program Files\foobar2000\foobar2000.exe";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const APP_NAME: &str = "Lyra Turntable";
const AUDIO_EXT: &[&str] = &[
    "flac", "wav", "mp3", "m4a", "aac", "alac", "aiff", "aif", "ape", "wv", "ogg", "opus", "dsf",
    "dff", "cue", "m3u", "m3u8", "fpl",
];

static STARTED_BY_APP: AtomicBool = AtomicBool::new(false);
static FOOBAR_PID: AtomicU32 = AtomicU32::new(0);
static FOOBAR_SHOWN: AtomicBool = AtomicBool::new(false);
static PENDING: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn foobar_running() -> bool {
    Command::new("tasklist")
        .args(["/FI", "IMAGENAME eq foobar2000.exe", "/NH"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .to_lowercase()
                .contains("foobar2000.exe")
        })
        .unwrap_or(false)
}

fn foobar(args: &[&str]) {
    let _ = Command::new(FOOBAR)
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
    keep_hidden(3000);
}

fn foobar_windows(pid: u32, only_visible: bool) -> Vec<HWND> {
    struct Ctx {
        pid: u32,
        only_visible: bool,
        out: Vec<HWND>,
    }
    unsafe extern "system" fn cb(h: HWND, l: LPARAM) -> BOOL {
        let ctx = &mut *(l as *mut Ctx);
        let mut p = 0u32;
        GetWindowThreadProcessId(h, &mut p);
        if p == ctx.pid
            && GetWindowTextLengthW(h) > 0
            && (!ctx.only_visible || IsWindowVisible(h) != 0)
        {
            ctx.out.push(h);
        }
        1
    }
    let mut ctx = Ctx {
        pid,
        only_visible,
        out: Vec::new(),
    };
    unsafe { EnumWindows(Some(cb), &mut ctx as *mut Ctx as LPARAM) };
    ctx.out
}

fn hide_main_window(pid: u32) {
    for h in foobar_windows(pid, true) {
        let mut buf = [0u16; 64];
        let n = unsafe { GetWindowTextW(h, buf.as_mut_ptr(), 64) };
        let title = String::from_utf16_lossy(&buf[..n.max(0) as usize]);
        if title.starts_with("foobar2000") {
            unsafe { ShowWindow(h, SW_HIDE) };
        }
    }
}

fn set_foobar_visible(show: bool) {
    let pid = FOOBAR_PID.load(Ordering::SeqCst);
    if pid == 0 {
        return;
    }
    if show {
        for h in foobar_windows(pid, false) {
            unsafe {
                ShowWindow(h, SW_RESTORE);
                SetForegroundWindow(h);
            }
        }
    } else {
        hide_main_window(pid);
    }
    FOOBAR_SHOWN.store(show, Ordering::SeqCst);
}

fn keep_hidden(ms: u64) {
    if !STARTED_BY_APP.load(Ordering::SeqCst) {
        return;
    }
    thread::spawn(move || {
        for _ in 0..(ms / 150) {
            if !FOOBAR_SHOWN.load(Ordering::SeqCst) {
                hide_main_window(FOOBAR_PID.load(Ordering::SeqCst));
            }
            thread::sleep(Duration::from_millis(150));
        }
    });
}

pub fn files_from<I: IntoIterator<Item = String>>(args: I) -> Vec<String> {
    args.into_iter()
        .filter(|a| !a.starts_with('/') && !a.starts_with('-') && Path::new(a).exists())
        .collect()
}

pub fn set_pending(files: Vec<String>) {
    *PENDING.lock().unwrap() = files;
}

pub fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

pub fn register_open_with() {
    let exe_path = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => return,
    };
    let exe = exe_path.to_string_lossy().to_string();
    let exe_file = exe_path
        .file_name()
        .map(|f| f.to_string_lossy().to_string())
        .unwrap_or_else(|| "lyra.exe".into());
    let reg = |args: &[&str]| {
        let _ = Command::new("reg")
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    };
    let key = r"HKCU\Software\Classes\Lyra.Audio";
    let cmd_key = format!(r"{key}\shell\open\command");
    let current = Command::new("reg")
        .args(["query", &cmd_key, "/ve"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    if current.contains(&exe) {
        return;
    }
    reg(&["delete", r"HKCU\Software\Classes\Turntable.Audio", "/f"]);
    reg(&[
        "delete",
        r"HKCU\Software\Classes\Applications\turntable.exe",
        "/f",
    ]);
    for ext in AUDIO_EXT {
        reg(&[
            "delete",
            &format!(r"HKCU\Software\Classes\.{ext}\OpenWithProgids"),
            "/v",
            "Turntable.Audio",
            "/f",
        ]);
    }

    let cmd = format!("\"{exe}\" \"%1\"");
    let icon = format!("\"{exe}\",0");
    reg(&["add", key, "/ve", "/d", APP_NAME, "/f"]);
    reg(&["add", key, "/v", "FriendlyTypeName", "/d", "Audio", "/f"]);
    reg(&[
        "add",
        &format!(r"{key}\DefaultIcon"),
        "/ve",
        "/d",
        &icon,
        "/f",
    ]);
    reg(&["add", &cmd_key, "/ve", "/d", &cmd, "/f"]);
    let app_key = format!(r"HKCU\Software\Classes\Applications\{exe_file}");
    reg(&[
        "add",
        &app_key,
        "/v",
        "FriendlyAppName",
        "/d",
        APP_NAME,
        "/f",
    ]);
    reg(&[
        "add",
        &format!(r"{app_key}\DefaultIcon"),
        "/ve",
        "/d",
        &icon,
        "/f",
    ]);
    reg(&[
        "add",
        &format!(r"{app_key}\shell\open\command"),
        "/ve",
        "/d",
        &cmd,
        "/f",
    ]);
    for ext in AUDIO_EXT {
        reg(&[
            "add",
            &format!(r"HKCU\Software\Classes\.{ext}\OpenWithProgids"),
            "/v",
            "Lyra.Audio",
            "/t",
            "REG_NONE",
            "/f",
        ]);
        reg(&[
            "add",
            &format!(r"{app_key}\SupportedTypes"),
            "/v",
            &format!(".{ext}"),
            "/d",
            "",
            "/f",
        ]);
    }
}

pub fn launch_if_legacy(native: bool) {
    if !native && !foobar_running() {
        if Path::new(FOOBAR).exists() {
            if let Ok(child) = Command::new(FOOBAR)
                .arg("/hide")
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
            {
                STARTED_BY_APP.store(true, Ordering::SeqCst);
                FOOBAR_PID.store(child.id(), Ordering::SeqCst);
                keep_hidden(8000);
            }
        } else {
            applog::applog!(
                warn,
                APP_MAIN,
                6,
                "legacy foobar2000 backend selected but foobar2000 is not installed",
                P2("path", FOOBAR)
            );
        }
    }
}

pub fn build_tray(app: &tauri::App, native: bool) -> tauri::Result<()> {
    let started = STARTED_BY_APP.load(Ordering::SeqCst);
    let fb_transport = !native;
    let play = MenuItem::with_id(app, "play", "Play / Pause", fb_transport, None::<&str>)?;
    let next = MenuItem::with_id(app, "next", "Next", fb_transport, None::<&str>)?;
    let prev = MenuItem::with_id(app, "prev", "Previous", fb_transport, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let show = MenuItem::with_id(app, "show", "Show Lyra", true, None::<&str>)?;
    let fb = MenuItem::with_id(
        app,
        "foobar",
        "Show / hide foobar2000 window",
        started,
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit_label = if started {
        "Exit (also closes foobar2000)"
    } else {
        "Exit"
    };
    let quit = MenuItem::with_id(app, "quit", quit_label, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&play, &next, &prev, &sep1, &show, &fb, &sep2, &quit])?;

    TrayIconBuilder::with_id("tray")
        .icon(app.default_window_icon().cloned().expect("window icon"))
        .tooltip("Lyra Turntable")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, e| match e.id.as_ref() {
            "play" => foobar(&["/playpause"]),
            "next" => foobar(&["/next"]),
            "prev" => foobar(&["/prev"]),
            "show" => show_main(app),
            "foobar" => set_foobar_visible(!FOOBAR_SHOWN.load(Ordering::SeqCst)),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, e| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = e
            {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

pub fn shutdown_on_exit() {
    if STARTED_BY_APP.load(Ordering::SeqCst) {
        let _ = Command::new(FOOBAR)
            .arg("/exit")
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
}

fn safe_fb_paths(paths: &[String]) -> Vec<&str> {
    paths
        .iter()
        .map(String::as_str)
        .filter(|p| {
            let t = p.trim();
            !t.is_empty()
                && !t.starts_with('/')
                && !t.starts_with('-')
                && !p.chars().any(char::is_control)
        })
        .collect()
}

fn allowed_fb_command(name: &str) -> bool {
    matches!(name, "Save playlist..." | "Preferences")
}

#[tauri::command]
pub fn fb_add(paths: Vec<String>) {
    let safe = safe_fb_paths(&paths);
    if safe.is_empty() {
        return;
    }
    let mut args: Vec<&str> = vec!["/immediate", "/add"];
    args.extend(safe);
    foobar(&args);
}

#[tauri::command]
pub fn fb_command(name: String) {
    if !allowed_fb_command(&name) {
        return;
    }
    let a = format!("/command:{name}");
    foobar(&[&a]);
}

#[tauri::command]
pub fn take_pending() -> Vec<String> {
    std::mem::take(&mut *PENDING.lock().unwrap())
}

#[tauri::command]
pub fn quit_app(app: AppHandle) {
    applog::applog!(info, APP_MAIN, 4, "quit requested by the window");
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fb_add_and_fb_command_reject_switches_and_unknown_commands() {
        let paths = vec![
            r"C:\Music\a.flac".into(),
            "https://radio.example/stream".into(),
            "/exit".into(),
            "-flag".into(),
            "a\0b.flac".into(),
            "   ".into(),
        ];
        assert_eq!(
            safe_fb_paths(&paths),
            vec![r"C:\Music\a.flac", "https://radio.example/stream"]
        );
        assert!(allowed_fb_command("Save playlist..."));
        assert!(allowed_fb_command("Preferences"));
        assert!(!allowed_fb_command("Exit"));
        assert!(!allowed_fb_command("Preferences /exit"));
    }

    #[test]
    fn files_from_filters_flags_and_missing_and_pending_drains() {
        let dir = std::env::temp_dir().join(format!("lyra-foobar-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let existing = dir.join("song.flac");
        std::fs::write(&existing, b"x").unwrap();
        let missing = dir.join("missing.flac");

        let got = files_from(vec![
            "-flag".into(),
            "/hide".into(),
            missing.to_string_lossy().into_owned(),
            existing.to_string_lossy().into_owned(),
        ]);
        assert_eq!(got, vec![existing.to_string_lossy().into_owned()]);

        set_pending(got.clone());
        assert_eq!(take_pending(), got);
        assert!(take_pending().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
