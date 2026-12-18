// Workspace-wide guards for applog (docs/APPLOG.md). cargo runs tests with cwd = src-tauri,
// so ".." is the repository root.

#[test]
fn log_ids_are_unique() {
    applog::assert_unique_ids("..");
}

// No logging in the real-time path: applog writes to a file before it returns.
#[test]
fn realtime_files_have_no_applog() {
    for f in ["ring.rs", "pad.rs", "stats.rs"] {
        let path = format!("../crates/lyra-output/src/{f}");
        let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
        assert!(!text.contains("applog!"), "{path} is on the real-time path and must not log");
    }
}
