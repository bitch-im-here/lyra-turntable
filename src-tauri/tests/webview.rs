use serde_json::{json, Value};

#[test]
fn webview_policy_limits_scripts_and_connections() {
    let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let policy = &config["app"]["security"]["csp"];
    assert_eq!(policy["default-src"], json!(["'none'"]));
    assert_eq!(policy["script-src"], json!(["'self'"]));
    assert_eq!(
        policy["connect-src"],
        json!(["'self'", "ipc:", "http://ipc.localhost"])
    );
    assert_eq!(policy["img-src"], json!(["'self'", "data:", "blob:"]));
    for directive in ["base-uri", "object-src", "form-action", "frame-ancestors"] {
        assert_eq!(policy[directive], json!(["'none'"]), "{directive}");
    }
}
