// Webview -> applog bridge (docs/APPLOG.md). The webview swallows many errors; it reports
// them here so they reach the log file. One call site per level keeps tag + id unique.
use serde_json::Value;

#[derive(Debug, PartialEq, Eq)]
enum Lvl {
    Error,
    Warn,
    Info,
    Debug,
}

fn level_of(s: &str) -> Lvl {
    match s {
        "error" => Lvl::Error,
        "info" => Lvl::Info,
        "debug" => Lvl::Debug,
        _ => Lvl::Warn, // "warn" and anything unknown
    }
}

/// Write one webview-reported event to the log. Never fails.
#[tauri::command]
pub fn ui_log(level: String, event: String, detail: Option<Value>) {
    let detail = detail.unwrap_or(Value::Null);
    match level_of(&level) {
        Lvl::Error => applog::applog!(error, APP_UI, 1, "webview event", P2("event", &event), P2("detail", &detail)),
        Lvl::Warn => applog::applog!(warn, APP_UI, 2, "webview event", P2("event", &event), P2("detail", &detail)),
        Lvl::Info => applog::applog!(info, APP_UI, 3, "webview event", P2("event", &event), P2("detail", &detail)),
        Lvl::Debug => applog::applog!(debug, APP_UI, 4, "webview event", P2("event", &event), P2("detail", &detail)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ui_log_unknown_level_is_warn() {
        assert_eq!(level_of("error"), Lvl::Error);
        assert_eq!(level_of("debug"), Lvl::Debug);
        assert_eq!(level_of("shout"), Lvl::Warn);
        assert_eq!(level_of(""), Lvl::Warn);
    }
}
