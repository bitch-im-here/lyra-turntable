//! Error type for the Soulseek plugin.
//!
//! Every variant keeps its message free of secrets: the API key, the Soulseek
//! password and any credential value are never formatted into an error string
//! (the client redacts the key before building a URL, and credential failures
//! report the Win32 status code, not the value). See [`crate::redact`].

use std::fmt;

/// Result alias for the crate.
pub type Result<T> = std::result::Result<T, Error>;

/// Everything that can go wrong talking to or supervising slskd.
#[derive(Debug)]
#[non_exhaustive]
pub enum Error {
    /// The slskd REST API returned a non-success HTTP status. `body` is already
    /// redacted of any key echoed back.
    Http { status: u16, message: String },
    /// Authentication was rejected (HTTP 401/403): the API key is wrong or the
    /// caller is not on the allowed loopback CIDR.
    Unauthorized,
    /// A transport-level failure (connection refused, timeout, DNS). slskd is
    /// probably not running yet.
    Transport(String),
    /// The response body could not be parsed as the expected JSON model.
    Decode(String),
    /// The on-disk slskd release failed SHA-256 verification and was deleted.
    HashMismatch { expected: String, actual: String },
    /// A requested port was already in use and no free port could be claimed.
    PortInUse(u16),
    /// The supervised slskd process is not running.
    NotRunning,
    /// A credential-store (Windows Credential Manager) operation failed.
    Credential(String),
    /// A peer-supplied path failed sanitisation (traversal, absolute, reserved).
    UnsafePath(String),
    /// An I/O error (filesystem, process spawn).
    Io(String),
    /// The caller passed an invalid argument.
    Invalid(String),
    /// slskd stopped by itself while Lyra waited for it to start.
    Exited,
    /// A start was cancelled by a newer user action.
    Cancelled,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Http { status, message } => write!(f, "slskd HTTP {status}: {message}"),
            Error::Unauthorized => write!(f, "slskd rejected the API key (401/403)"),
            Error::Transport(e) => write!(f, "slskd not reachable: {e}"),
            Error::Decode(e) => write!(f, "could not parse slskd response: {e}"),
            Error::HashMismatch { expected, actual } => {
                write!(f, "slskd download hash mismatch (expected {expected}, got {actual}); the file was deleted")
            }
            Error::PortInUse(p) => write!(f, "port {p} is already in use"),
            Error::NotRunning => write!(f, "slskd is not running"),
            Error::Credential(e) => write!(f, "credential store error: {e}"),
            Error::UnsafePath(p) => write!(f, "unsafe download path rejected: {p}"),
            Error::Io(e) => write!(f, "io error: {e}"),
            Error::Invalid(e) => write!(f, "invalid argument: {e}"),
            Error::Exited => write!(
                f,
                "slskd stopped while starting. Details are in slskd.log in Lyra's Soulseek folder"
            ),
            Error::Cancelled => write!(f, "the Soulseek start was cancelled"),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e.to_string())
    }
}

impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error::Decode(e.to_string())
    }
}
