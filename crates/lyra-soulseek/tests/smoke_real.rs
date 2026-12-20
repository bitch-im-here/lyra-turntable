//! Optional real-slskd smoke test (S10): download the pinned release
//! (hash-verified), start it **without credentials**, check that its health and
//! REST API answer on loopback, then stop it.
//!
//! * Does **not** log in to the Soulseek network and shares **no** folder.
//! * Uses `target/soulseek-tmp/` for everything; never touches the music corpus.
//! * `#[ignore]` so the default `cargo test` run (no network) skips it. Run with:
//!   `cargo test -p lyra-soulseek --test smoke_real -- --ignored --nocapture`.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use lyra_soulseek::{
    config::SLSKD_VERSION, install, OsSpawner, SlskdClient, SlskdConfig, Supervisor,
};

fn tmp_root() -> PathBuf {
    // crates/lyra-soulseek/ -> <repo>/target/soulseek-tmp, with NO ".." segments
    // (slskd rejects configured paths containing '.' or '..').
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let repo = manifest
        .parent()
        .and_then(|p| p.parent())
        .expect("repo root");
    repo.join("target").join("soulseek-tmp")
}

#[test]
#[ignore = "downloads + runs the real slskd; run explicitly with --ignored"]
fn slskd_boots_and_answers_on_loopback() {
    let root = tmp_root();
    let _ = std::fs::create_dir_all(&root);
    let install_dir = root.join("bin");

    // 1. Download + verify the pinned release (idempotent once extracted).
    eprintln!(
        "[smoke] ensuring slskd {SLSKD_VERSION} under {}",
        install_dir.display()
    );
    let exe = install::ensure_slskd(&install_dir, install::http_download)
        .expect("download + verify slskd");
    assert!(exe.is_file(), "slskd.exe should exist at {}", exe.display());

    // 2. Config rooted in the tmp dir, no shares, NO credentials.
    let data_dir = root.join("data");
    let config = SlskdConfig::with_data_dir(&data_dir);
    let api_key = "smoketestapikey00000000000000".to_string();

    let mut sup = Supervisor::new(config, exe, api_key.clone(), None, Arc::new(OsSpawner));

    // RAII-ish guard: whatever happens, stop the child we started.
    struct Guard<'a>(&'a mut Supervisor);
    impl Drop for Guard<'_> {
        fn drop(&mut self) {
            let _ = self.0.stop();
        }
    }

    sup.start().expect("start slskd");
    let origin = sup.origin();
    eprintln!("[smoke] slskd starting (pid {:?}) at {origin}", sup.pid());

    let result = (|| {
        sup.wait_ready(Duration::from_secs(40), &|| false)
            .map_err(|e| format!("not ready: {e}"))?;
        let client =
            SlskdClient::new(origin.clone(), api_key.clone()).map_err(|e| e.to_string())?;

        // Anonymous liveness.
        let _ = client
            .session_enabled()
            .map_err(|e| format!("session/enabled: {e}"))?;
        // Authenticated application state.
        let app = client
            .application()
            .map_err(|e| format!("application: {e}"))?;
        eprintln!(
            "[smoke] application.server.state = {:?}",
            app.get("server").and_then(|s| s.get("state"))
        );
        // Version endpoint.
        let ver = client.version().map_err(|e| format!("version: {e}"))?;
        eprintln!("[smoke] version = {ver}");
        Ok::<_, String>(())
    })();

    let _g = Guard(&mut sup);
    drop(_g); // stop now so we can assert it stopped

    result.expect("slskd smoke checks");
    assert!(
        !sup.is_running(),
        "slskd must be stopped after the smoke test"
    );
    eprintln!("[smoke] OK: slskd booted, answered on loopback, and was stopped");
}
