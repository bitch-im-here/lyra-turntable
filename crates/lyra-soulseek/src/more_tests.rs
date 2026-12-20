//! Additional coverage tests for lyra-soulseek kept in a separate file so
//! `config.rs`, `redact.rs`, and `supervisor.rs` remain untouched.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::client::SlskdClient;
use crate::config::SlskdConfig;
use crate::credentials::{CredentialStore, MemoryCredentialStore, SoulseekSecrets, TARGET_API_KEY};
use crate::error::Error;
use crate::import::resolve_completed_path;
use crate::install::{extract, http_download, http_download_with_progress};
use crate::models::{QueueDownloadRequest, SearchRequest};
use crate::supervisor::{ChildHandle, OsSpawner, SpawnSpec, Spawner, Supervise, Supervisor};

fn tmp_dir(tag: &str) -> PathBuf {
    let mut b = [0u8; 4];
    let _ = getrandom::getrandom(&mut b);
    let d = std::env::temp_dir().join(format!(
        "lyra-slsk-more-{tag}-{}-{}",
        std::process::id(),
        u32::from_le_bytes(b)
    ));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// Spawn a minimal one-shot/multi-request loopback HTTP server.
fn spawn_http_server(
    responses: Vec<(u16, &'static str, Vec<u8>)>,
) -> (u16, std::thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = std::thread::spawn(move || {
        let mut seen = Vec::new();
        for (status, ctype, body) in responses {
            let Ok((mut stream, _)) = listener.accept() else {
                break;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            seen.push(String::from_utf8_lossy(&buf[..n]).into_owned());
            let reason = match status {
                200 => "OK",
                401 => "Unauthorized",
                404 => "Not Found",
                _ => "Error",
            };
            let header = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(&body);
            let _ = stream.flush();
        }
        seen
    });
    (port, handle)
}

struct FakeChild {
    alive: Arc<AtomicBool>,
    pid: u32,
}
impl ChildHandle for FakeChild {
    fn is_alive(&mut self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }
    fn kill(&mut self) -> crate::Result<()> {
        self.alive.store(false, Ordering::SeqCst);
        Ok(())
    }
    fn pid(&self) -> u32 {
        self.pid
    }
}

struct FakeSpawner {
    spawns: AtomicU32,
    last_alive: Mutex<Option<Arc<AtomicBool>>>,
}
impl FakeSpawner {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            spawns: AtomicU32::new(0),
            last_alive: Mutex::new(None),
        })
    }
}
impl Spawner for FakeSpawner {
    fn spawn(&self, _spec: &SpawnSpec) -> crate::Result<Box<dyn ChildHandle>> {
        let n = self.spawns.fetch_add(1, Ordering::SeqCst);
        let alive = Arc::new(AtomicBool::new(true));
        *self.last_alive.lock().unwrap() = Some(Arc::clone(&alive));
        Ok(Box::new(FakeChild {
            alive,
            pid: 2000 + n,
        }))
    }
}

#[test]
fn error_display_and_from_conversions_cover_all_variants() {
    let cases = [
        (
            Error::Http {
                status: 500,
                message: "boom".into(),
            },
            "slskd HTTP 500: boom",
        ),
        (Error::Unauthorized, "401/403"),
        (Error::Transport("refused".into()), "not reachable: refused"),
        (Error::Decode("bad json".into()), "could not parse"),
        (
            Error::HashMismatch {
                expected: "aaa".into(),
                actual: "bbb".into(),
            },
            "expected aaa, got bbb",
        ),
        (Error::PortInUse(5030), "5030 is already in use"),
        (Error::NotRunning, "not running"),
        (Error::Credential("code 5".into()), "code 5"),
        (Error::UnsafePath("../x".into()), "../x"),
        (Error::Io("disk full".into()), "disk full"),
        (Error::Invalid("missing exe".into()), "missing exe"),
    ];
    for (err, needle) in cases {
        assert!(
            err.to_string().contains(needle),
            "missing {needle:?} in {err}"
        );
    }
    let io_err: Error = std::io::Error::other("nope").into();
    assert!(matches!(io_err, Error::Io(m) if m.contains("nope")));
    let json_err: Error = serde_json::from_str::<serde_json::Value>("{")
        .unwrap_err()
        .into();
    assert!(matches!(json_err, Error::Decode(_)));
}

#[test]
fn api_key_or_create_regenerates_when_stored_value_is_empty() {
    let store = MemoryCredentialStore::default();
    store.set(TARGET_API_KEY, "").unwrap();
    let key = store.api_key_or_create().unwrap();
    assert_eq!(key.len(), 48);
    assert_eq!(
        store.get(TARGET_API_KEY).unwrap().as_deref(),
        Some(key.as_str())
    );
}

#[test]
fn client_handles_loopback_endpoints_auth_errors_and_redacts_key() {
    let key = "super-secret-api-key-9876";
    let (port, server) = spawn_http_server(vec![
        (200, "application/json", br#"{"version":"0.26.2"}"#.to_vec()),
        (200, "application/json", b"false".to_vec()),
        (200, "application/json", br#"{"server":{}}"#.to_vec()),
        (200, "application/json", b"".to_vec()),
        (
            200,
            "application/json",
            br#"{"id":"d1","username":"bob","filename":"a.flac","size":123,"bytesTransferred":0,"state":"Queued"}"#.to_vec(),
        ),
        (200, "application/json", b"".to_vec()),
        (401, "text/plain", b"denied".to_vec()),
        (500, "text/plain", format!("echoed {key}").into_bytes()),
    ]);
    let client = SlskdClient::loopback(port, key).unwrap();
    assert_eq!(client.version().unwrap()["version"], "0.26.2");
    assert!(!client.session_enabled().unwrap());
    assert!(client.is_ready());
    assert!(client.stop_search("s1").is_ok());
    let dl = client.download("bob", "d1").unwrap();
    assert_eq!(dl.id, "d1");
    assert!(client
        .enqueue_downloads(
            "bob",
            &[QueueDownloadRequest {
                filename: "a.flac".into(),
                size: 123
            }]
        )
        .is_ok());
    assert!(matches!(client.application(), Err(Error::Unauthorized)));
    match client.application() {
        Err(Error::Http {
            status: 500,
            message,
        }) => {
            assert!(!message.contains(key), "API key leaked: {message}");
            assert!(message.contains("[REDACTED]"));
        }
        other => panic!("expected redacted 500 error, got {other:?}"),
    }
    let reqs = server.join().unwrap();
    assert_eq!(reqs.len(), 8);
    assert!(reqs[0].contains("GET /api/v0/application/version"));
    assert!(
        reqs[0].contains(&format!("x-api-key: {key}"))
            || reqs[0].contains(&format!("X-API-Key: {key}"))
    );

    // Short keys are not scrubbed, and a closed port surfaces a Transport error.
    let dead_listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let dead_port = dead_listener.local_addr().unwrap().port();
    drop(dead_listener);
    let dead = SlskdClient::loopback(dead_port, "ab").unwrap();
    assert!(!dead.is_ready());
    assert!(matches!(
        dead.create_search(&SearchRequest {
            search_text: "test".into(),
            ..Default::default()
        }),
        Err(Error::Transport(_))
    ));
}

#[test]
fn http_download_streams_from_loopback_and_reports_progress_and_http_error() {
    let dir = tmp_dir("http-dl");
    let payload = b"hello local loopback payload!".to_vec();
    let (port, server) = spawn_http_server(vec![
        (200, "application/octet-stream", payload.clone()),
        (404, "text/plain", b"missing".to_vec()),
    ]);
    let dest = dir.join("ok.bin");
    let progress = Mutex::new(Vec::<(u64, Option<u64>)>::new());
    http_download_with_progress(
        &format!("http://127.0.0.1:{port}/asset.zip"),
        &dest,
        &|done, total| progress.lock().unwrap().push((done, total)),
    )
    .unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), payload);
    let ticks = progress.into_inner().unwrap();
    assert_eq!(
        ticks.first().copied(),
        Some((0, Some(payload.len() as u64)))
    );
    assert_eq!(
        ticks.last().copied(),
        Some((payload.len() as u64, Some(payload.len() as u64)))
    );

    let err = http_download(
        &format!("http://127.0.0.1:{port}/missing.zip"),
        &dir.join("no.bin"),
    )
    .unwrap_err();
    assert!(matches!(err, Error::Http { status: 404, .. }));
    server.join().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn extract_creates_directories_and_rejects_archive_without_exe() {
    let dir = tmp_dir("extract-dirs");
    let zip_path = dir.join("dirs.zip");
    {
        let f = std::fs::File::create(&zip_path).unwrap();
        let mut zw = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        zw.add_directory("sub/", opts).unwrap();
        zw.start_file("sub/readme.txt", opts).unwrap();
        zw.write_all(b"hi").unwrap();
        zw.finish().unwrap();
    }
    let err = extract(&zip_path, &dir.join("install")).unwrap_err();
    assert!(matches!(err, Error::Invalid(_)));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn supervisor_lifecycle_restart_accessors_and_wait_ready() {
    let dir = tmp_dir("sup");
    let cfg = SlskdConfig::with_data_dir(&dir);
    let spawner = FakeSpawner::new();
    let api_key = "test-api-key-012345".to_string();
    let mut sup = Supervisor::new(
        cfg,
        PathBuf::from("slskd.exe"),
        api_key.clone(),
        None,
        spawner.clone(),
    );

    assert_eq!(sup.api_key(), api_key);
    assert!(sup.log_path().ends_with("slskd.log"));
    assert_eq!(sup.pid(), None);

    sup.start().unwrap();
    assert_eq!(sup.pid(), Some(2000));
    // Starting again while running is a no-op.
    sup.start().unwrap();
    assert_eq!(spawner.spawns.load(Ordering::SeqCst), 1);
    assert_eq!(sup.supervise_once().unwrap(), Supervise::Running);

    sup.restart().unwrap();
    assert_eq!(sup.pid(), Some(2001));
    assert_eq!(spawner.spawns.load(Ordering::SeqCst), 2);
    sup.stop().unwrap();
    assert_eq!(sup.pid(), None);

    // wait_ready against a loopback fake server spawned at the claimed web_port succeeds on first poll.
    struct ReadySpawner {
        handle: Mutex<Option<std::thread::JoinHandle<()>>>,
    }
    impl Spawner for ReadySpawner {
        fn spawn(&self, spec: &SpawnSpec) -> crate::Result<Box<dyn ChildHandle>> {
            let yaml_path = PathBuf::from(&spec.args[1]);
            let yaml = std::fs::read_to_string(&yaml_path).unwrap();
            let port: u16 = yaml
                .lines()
                .find_map(|l| l.trim().strip_prefix("port:"))
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            let listener = TcpListener::bind(("127.0.0.1", port)).unwrap();
            let handle = std::thread::spawn(move || {
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf);
                    let body = b"{}";
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(body);
                    let _ = stream.flush();
                }
            });
            *self.handle.lock().unwrap() = Some(handle);
            Ok(Box::new(FakeChild {
                alive: Arc::new(AtomicBool::new(true)),
                pid: 3000,
            }))
        }
    }
    let ready_spawner = Arc::new(ReadySpawner {
        handle: Mutex::new(None),
    });
    let ready_cfg = SlskdConfig::with_data_dir(&dir.join("ready"));
    let mut ready_sup = Supervisor::new(
        ready_cfg,
        PathBuf::from("slskd.exe"),
        api_key.clone(),
        None,
        ready_spawner.clone(),
    );
    ready_sup.start().unwrap();
    ready_sup
        .wait_ready(Duration::from_secs(2), &|| false)
        .unwrap();
    ready_sup.stop().unwrap();
    ready_spawner
        .handle
        .lock()
        .unwrap()
        .take()
        .unwrap()
        .join()
        .unwrap();

    // wait_ready with zero timeout against a running child whose API is unreachable fails with Transport.
    let dead_cfg = SlskdConfig::with_data_dir(&dir.join("dead"));
    let mut dead_sup =
        Supervisor::new(dead_cfg, PathBuf::from("slskd.exe"), api_key, None, spawner);
    dead_sup.start().unwrap();
    assert!(matches!(
        dead_sup.wait_ready(Duration::ZERO, &|| false),
        Err(Error::Transport(_))
    ));
    dead_sup.stop().unwrap();

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[test]
fn os_spawner_redacts_secrets_and_kills_child() {
    let dir = tmp_dir("os-spawn");
    let log_path = dir.join("logs").join("child.log");
    let secret = "ULTRA_SECRET_TOKEN_XYZ";
    let spec = SpawnSpec {
        program: std::env::var_os("COMSPEC").unwrap().into(), // the spawner needs a full path
        args: vec![
            "/C".into(),
            format!("echo line-{secret}-end & ping -n 10 127.0.0.1 >nul"),
        ],
        envs: vec![("LYRA_TEST_SECRET".into(), secret.into())],
        cwd: dir.clone(),
        log_path: log_path.clone(),
        secrets: vec![secret.into()],
    };
    let mut child = OsSpawner.spawn(&spec).unwrap();
    assert!(child.pid() > 0);
    assert!(child.is_alive());

    let deadline = Instant::now() + Duration::from_secs(2);
    let mut logged = String::new();
    while Instant::now() < deadline {
        if let Ok(s) = std::fs::read_to_string(&log_path) {
            if s.contains("line-") {
                logged = s;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    child.kill().unwrap();
    assert!(!child.is_alive());
    assert!(
        logged.contains("line-"),
        "expected stdout in log, got:\n{logged}"
    );
    assert!(
        !logged.contains(secret),
        "secret leaked into log:\n{logged}"
    );
    assert!(
        logged.contains("[REDACTED]"),
        "expected redaction marker in log:\n{logged}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn resolve_completed_path_skips_non_matching_and_too_deep_dirs() {
    let dir = tmp_dir("import-depth");
    let mut cur = dir.clone();
    for i in 0..18 {
        cur = cur.join(format!("d{i}"));
    }
    std::fs::create_dir_all(&cur).unwrap();
    std::fs::write(cur.join("deep.flac"), b"123").unwrap();
    assert_eq!(resolve_completed_path(&dir, "x\\deep.flac", 3), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn os_spawner_reports_unstartable_programs_bad_arguments_and_an_unopenable_log() {
    // Nothing here starts a process: the program does not exist or is refused
    // before CreateProcess.
    let dir = tmp_dir("spawnfail");
    let spec = |program: PathBuf, args: Vec<String>, log_path: PathBuf| SpawnSpec {
        program,
        args,
        envs: vec![("LYRA_TEST_ONLY".into(), "1".into())],
        cwd: dir.clone(),
        log_path,
        secrets: vec![],
    };
    let err_text = |s: &SpawnSpec| match OsSpawner.spawn(s) {
        Err(e) => e.to_string(),
        Ok(_) => panic!("must not start"),
    };
    let log = dir.join("logs").join("child.log");
    let missing = dir.join("no-such-program.exe");

    let m = err_text(&spec(missing.clone(), vec!["--x".into()], log.clone()));
    assert!(
        m.contains("failed to start slskd") && m.contains("no-such-program.exe"),
        "{m}"
    );
    assert!(
        log.is_file(),
        "the log is opened (and its folder made) first"
    );

    assert!(m.contains("os error"), "an OS start failure: {m}");

    // A NUL in the program path or a quote in an argument is refused up front, as
    // invalid input, before any start is attempted (so no "file not found").
    let invalid = std::io::Error::from(std::io::ErrorKind::InvalidInput).to_string();
    let m = err_text(&spec(PathBuf::from("bad\0name.exe"), vec![], log.clone()));
    assert!(
        m.contains("failed to start slskd") && m.contains(&invalid) && !m.contains("os error"),
        "{m}"
    );
    let m = err_text(&spec(
        missing.clone(),
        vec!["--x=\"y\"".into()],
        log.clone(),
    ));
    assert!(
        m.contains("failed to start slskd") && m.contains(&invalid) && !m.contains("os error"),
        "{m}"
    );

    // A log path that is a folder cannot be opened.
    let m = err_text(&spec(missing, vec![], dir.clone()));
    assert!(m.contains("open log"), "{m}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn search_responses_are_fetched_and_decoded() {
    let body = serde_json::json!([{
        "username": "peer1",
        "fileCount": 1,
        "files": [{ "filename": "@@peer1\\Music\\a.flac", "size": 4 }]
    }])
    .to_string()
    .into_bytes();
    let (port, server) = spawn_http_server(vec![(200, "application/json", body)]);
    let client = SlskdClient::loopback(port, "k").unwrap();
    let got = client.get_search_responses("s-1").unwrap();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].username, "peer1");
    assert_eq!(got[0].files[0].filename, "@@peer1\\Music\\a.flac");
    let seen = server.join().unwrap();
    assert!(
        seen[0].starts_with("GET /api/v0/searches/s-1/responses "),
        "{}",
        seen[0]
    );
}

#[test]
fn a_download_url_that_does_not_parse_is_a_transport_error_without_any_request() {
    let dir = tmp_dir("badurl");
    match http_download("not a url", &dir.join("x.zip")) {
        Err(Error::Transport(_)) => {}
        other => panic!("expected a transport error, got {other:?}"),
    }
    assert!(!dir.join("x.zip").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn completed_path_prefers_the_exact_size_over_name_only_matches() {
    // The answers do not depend on the order read_dir lists the folders in: only one
    // file has the exact size, and the name-only case accepts either name match.
    let dir = tmp_dir("resolve-order");
    for (sub, name, bytes) in [
        ("a", "other.flac", &b"1234"[..]),
        ("a", "01 Track.flac", &b"123"[..]),
        ("b", "01 Track.flac", &b"12"[..]),
        ("c", "01 Track.flac", &b"1234"[..]),
        ("d", "zz.flac", &b"1234"[..]),
    ] {
        std::fs::create_dir_all(dir.join(sub)).unwrap();
        std::fs::write(dir.join(sub).join(name), bytes).unwrap();
    }
    let remote = "@@peer\\Album\\01 Track.flac";
    assert_eq!(
        resolve_completed_path(&dir, remote, 4),
        Some(dir.join("c").join("01 Track.flac"))
    );
    // Unknown size: some name match (never the differently named file).
    let any = resolve_completed_path(&dir, remote, 0).unwrap();
    assert!(
        ["a", "b", "c"]
            .iter()
            .any(|s| any == dir.join(s).join("01 Track.flac")),
        "{any:?}"
    );
    // A size no file has: a name-only match, not None.
    let name_only = resolve_completed_path(&dir, remote, 99).unwrap();
    assert!(
        ["a", "b", "c"]
            .iter()
            .any(|s| name_only == dir.join(s).join("01 Track.flac")),
        "{name_only:?}"
    );
    assert_eq!(
        resolve_completed_path(&dir.join("missing"), remote, 4),
        None
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn sanitising_drops_dot_only_segments_keeps_the_deepest_tail_and_bounds_is_within() {
    use crate::sanitize::{is_within, sanitize_relative_path};
    assert_eq!(
        sanitize_relative_path("x/ . /...  /y.flac").unwrap(),
        PathBuf::from("x").join("y.flac")
    );
    let deep: Vec<String> = (0..40).map(|i| format!("d{i}")).collect();
    let kept = sanitize_relative_path(&deep.join("\\")).unwrap();
    assert_eq!(kept.components().count(), 32);
    assert!(kept.starts_with("d8") && kept.ends_with("d39"), "{kept:?}");

    let base = std::path::Path::new(r"C:\dl");
    assert!(is_within(base, &base.join("a").join("..").join("b")));
    // A relative tail is judged on its own components.
    assert!(is_within(base, std::path::Path::new(r".\b")));
    assert!(!is_within(base, &base.join("..").join("x")));
    assert!(!is_within(base, std::path::Path::new(r"D:\elsewhere\x")));
}
