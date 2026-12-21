#![cfg(windows)]

use std::io::{BufRead, BufReader};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::process::{Command, Stdio};
use std::time::Duration;

use lyra_soulseek::{supervisor::SpawnSpec, OsSpawner, Spawner};
use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::System::Threading::{
    OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
};

// Reuse this test binary for both the owner and its short-lived sidecar.
#[test]
fn sidecar_follows_owner_lifetime() {
    const ROLE: &str = "LYRA_LIFETIME_TEST_ROLE";
    let exe = std::env::current_exe().unwrap();
    let args = ["--exact", "sidecar_follows_owner_lifetime", "--nocapture"];
    match std::env::var(ROLE).as_deref() {
        Ok("child") => {
            std::fs::write("ready", b"").unwrap();
            std::thread::sleep(Duration::from_secs(8));
            return;
        }
        Ok("owner") => {
            let mut child = OsSpawner
                .spawn(&SpawnSpec {
                    program: exe,
                    args: args.map(String::from).into(),
                    envs: vec![(ROLE.into(), "child".into())],
                    cwd: std::env::current_dir().unwrap(),
                    log_path: std::env::current_dir().unwrap().join("child.log"),
                    secrets: vec![],
                })
                .unwrap();
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while !std::path::Path::new("ready").exists() {
                assert!(child.is_alive() && std::time::Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(10));
            }
            println!("\nchild={}", child.pid());
            std::io::stdin().read_line(&mut String::new()).unwrap();
            std::process::exit(0); // Skip all Rust destructors.
        }
        _ => {}
    }

    let dir = std::env::temp_dir().join(format!("lyra lifetime {}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let mut owner = Command::new(exe)
        .args(args)
        .env(ROLE, "owner")
        .current_dir(&dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let pid = BufReader::new(owner.stdout.take().unwrap())
        .lines()
        .find_map(|line| line.unwrap().strip_prefix("child=")?.parse().ok())
        .unwrap();
    // SAFETY: retain a wait-only handle to this exact child before releasing the owner.
    let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    assert!(!raw.is_null());
    // SAFETY: OpenProcess returned a fresh owned handle.
    let child = unsafe { OwnedHandle::from_raw_handle(raw) };
    // SAFETY: the owned handle remains valid across both waits.
    let wait = |ms| unsafe { WaitForSingleObject(child.as_raw_handle(), ms) };
    assert_eq!(wait(0), WAIT_TIMEOUT);
    assert!(owner.wait().unwrap().success()); // Closes the owner's stdin.
    let result = wait(2000);
    if result == WAIT_TIMEOUT {
        assert_eq!(wait(9000), WAIT_OBJECT_0);
    }
    std::fs::remove_file(dir.join("child.log")).unwrap();
    std::fs::remove_file(dir.join("ready")).unwrap();
    std::fs::remove_dir(dir).unwrap();
    assert_eq!(result, WAIT_OBJECT_0);
}

#[test]
fn explicit_stop_waits_for_exit() {
    const VALUE: &str = "fixture-value";
    const KEY: &str = "LYRA_STOP_TEST_VALUE";
    if let Ok(value) = std::env::var(KEY) {
        println!("\noutput={value}");
        eprintln!("error={value}");
        std::thread::sleep(Duration::from_secs(8));
        return;
    }
    let dir = std::env::temp_dir().join(format!("lyra stop {}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let log_path = dir.join("child.log");
    let mut child = OsSpawner
        .spawn(&SpawnSpec {
            program: std::env::current_exe().unwrap(),
            args: [
                "--exact",
                "explicit_stop_waits_for_exit",
                "--nocapture",
                "--skip",
                "a path with spaces\\",
            ]
            .map(String::from)
            .into(),
            envs: vec![(KEY.into(), VALUE.into())],
            cwd: dir.clone(),
            log_path: log_path.clone(),
            secrets: vec![VALUE.into()],
        })
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let log = std::fs::read_to_string(&log_path).unwrap();
        assert!(!log.contains(VALUE));
        if log.contains("output=[REDACTED]") && log.contains("error=[REDACTED]") {
            break;
        }
        assert!(child.is_alive() && std::time::Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    child.kill().unwrap();
    assert!(!child.is_alive());
    std::fs::remove_file(log_path).unwrap();
    std::fs::remove_dir(dir).unwrap();
}
