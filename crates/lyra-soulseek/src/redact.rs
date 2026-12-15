//! Secret redaction for log lines.
//!
//! slskd writes its own log file; Lyra captures it (and emits its own status
//! lines) but must never let the API key or the Soulseek password reach disk in
//! cleartext (CLAUDE.md §2, S10 security). [`redact_secrets`] replaces every
//! registered secret with `[REDACTED]` before a line is written or surfaced.
//!
//! The registry is a small, explicitly-populated set: the supervisor hands it
//! the generated API key and (when set) the Soulseek password. We never add the
//! username, so ordinary log lines mentioning the account name are preserved for
//! troubleshooting — only true secrets are scrubbed.

/// Placeholder written in place of any registered secret.
pub const PLACEHOLDER: &str = "[REDACTED]";

/// Replace every non-empty secret in `secrets` with [`PLACEHOLDER`] in `line`.
///
/// Secrets shorter than 4 characters are ignored on purpose: redacting a 1–3
/// char value would mangle unrelated text and still leak nothing useful. Real
/// slskd keys are 32 chars and passwords are typically longer.
#[must_use]
pub fn redact_secrets(line: &str, secrets: &[&str]) -> String {
    let mut out = line.to_string();
    for secret in secrets {
        if secret.len() >= 4 {
            out = out.replace(secret, PLACEHOLDER);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_key_and_password() {
        let line = "connected with key=abcdef0123456789 pass=hunter2secret ok";
        let got = redact_secrets(line, &["abcdef0123456789", "hunter2secret"]);
        assert!(!got.contains("abcdef0123456789"));
        assert!(!got.contains("hunter2secret"));
        assert_eq!(got.matches(PLACEHOLDER).count(), 2);
    }

    #[test]
    fn ignores_too_short_secrets() {
        let line = "a a a value";
        // A 1-char "secret" must not blanket-replace the line.
        assert_eq!(redact_secrets(line, &["a"]), line);
    }

    #[test]
    fn empty_secret_is_noop() {
        assert_eq!(redact_secrets("hello", &[""]), "hello");
    }
}
