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

const MAX_EVENT_CHARS: usize = 100;
const MAX_DETAIL_BYTES: usize = 2048;

/// The webview is not trusted to keep a line short: cap the event name and the detail.
fn cap(event: String, detail: Value) -> (String, Value) {
    let event: String = event.chars().take(MAX_EVENT_CHARS).collect();
    let text = detail.to_string();
    if text.len() <= MAX_DETAIL_BYTES {
        return (event, detail);
    }
    let cut: String = text.chars().take(MAX_DETAIL_BYTES).collect();
    (event, Value::String(format!("{cut}...truncated")))
}

/// Write one webview-reported event to the log. Never fails.
#[tauri::command]
pub fn ui_log(level: String, event: String, detail: Option<Value>) {
    let (event, detail) = cap(event, detail.unwrap_or(Value::Null));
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
    fn long_event_and_detail_are_capped_short_ones_untouched() {
        let (e, d) = cap("x".repeat(500), serde_json::json!({ "a": "y".repeat(10_000) }));
        assert_eq!(e.chars().count(), MAX_EVENT_CHARS);
        let s = d.as_str().expect("an oversized detail becomes a string");
        assert!(s.ends_with("...truncated") && s.len() < MAX_DETAIL_BYTES + 20);
        let small = serde_json::json!({ "w": 948 });
        assert_eq!(cap("e".into(), small.clone()), ("e".to_string(), small));
    }

    #[test]
    fn ui_log_unknown_level_is_warn() {
        assert_eq!(level_of("error"), Lvl::Error);
        assert_eq!(level_of("debug"), Lvl::Debug);
        assert_eq!(level_of("shout"), Lvl::Warn);
        assert_eq!(level_of(""), Lvl::Warn);
    }
}
