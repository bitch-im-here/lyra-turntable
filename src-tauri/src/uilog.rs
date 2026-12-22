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
    dispatch_log(&level, event, detail, |lvl, ev, det| match lvl {
        Lvl::Error => applog::applog!(
            error,
            APP_UI,
            1,
            "webview event",
            P2("event", ev),
            P2("detail", det)
        ),
        Lvl::Warn => applog::applog!(
            warn,
            APP_UI,
            2,
            "webview event",
            P2("event", ev),
            P2("detail", det)
        ),
        Lvl::Info => applog::applog!(
            info,
            APP_UI,
            3,
            "webview event",
            P2("event", ev),
            P2("detail", det)
        ),
        Lvl::Debug => applog::applog!(
            debug,
            APP_UI,
            4,
            "webview event",
            P2("event", ev),
            P2("detail", det)
        ),
    });
}

fn dispatch_log(
    level: &str,
    event: String,
    detail: Option<Value>,
    emit: impl FnOnce(Lvl, &str, &Value),
) {
    let (event, detail) = cap(event, detail.unwrap_or(Value::Null));
    emit(level_of(level), &event, &detail);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_event_and_detail_are_capped_short_ones_untouched() {
        let (e, d) = cap(
            "x".repeat(500),
            serde_json::json!({ "a": "y".repeat(10_000) }),
        );
        assert_eq!(e.chars().count(), MAX_EVENT_CHARS);
        let s = d.as_str().expect("an oversized detail becomes a string");
        assert!(s.ends_with("...truncated") && s.len() < MAX_DETAIL_BYTES + 20);
        let small = serde_json::json!({ "w": 948 });
        assert_eq!(cap("e".into(), small.clone()), ("e".to_string(), small));
    }

    #[test]
    fn ui_log_unknown_level_is_warn() {
        assert_eq!(level_of("error"), Lvl::Error);
        assert_eq!(level_of("info"), Lvl::Info);
        assert_eq!(level_of("debug"), Lvl::Debug);
        assert_eq!(level_of("shout"), Lvl::Warn);
        assert_eq!(level_of(""), Lvl::Warn);
    }

    #[test]
    fn dispatch_log_maps_levels_defaults_detail_and_caps_payload() {
        let mut seen = Vec::new();
        for (input, expected) in [
            ("error", Lvl::Error),
            ("warn", Lvl::Warn),
            ("info", Lvl::Info),
            ("debug", Lvl::Debug),
            ("unknown", Lvl::Warn),
        ] {
            dispatch_log(input, "e".repeat(150), None, |lvl, ev, det| {
                seen.push((lvl, ev.chars().count(), det.clone()));
            });
            assert_eq!(seen.last().unwrap().0, expected);
            assert_eq!(seen.last().unwrap().1, MAX_EVENT_CHARS);
            assert!(seen.last().unwrap().2.is_null());
        }
        let mut truncated = false;
        dispatch_log(
            "error",
            "ev".into(),
            Some(serde_json::json!("a".repeat(3000))),
            |lvl, ev, det| {
                assert_eq!(lvl, Lvl::Error);
                assert_eq!(ev, "ev");
                truncated = det.as_str().is_some_and(|s| s.ends_with("...truncated"));
            },
        );
        assert!(truncated);
    }
}
