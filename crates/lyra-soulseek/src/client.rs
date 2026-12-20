//! Blocking REST client for the slskd API (pinned to slskd **0.26.2**).
//!
//! All calls go to `http://127.0.0.1:<port>/api/v0/...` over loopback with the
//! generated API key in the `X-API-Key` header. The client is `Clone` (a shared
//! `reqwest::blocking::Client` plus the base URL and key) so the Tauri layer can
//! hand copies to its polling threads.
//!
//! The API key is **never** logged or formatted into an error: errors carry only
//! the HTTP status and slskd's (key-free) message. slskd's own responses are the
//! only thing surfaced.

use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::error::{Error, Result};
use crate::models::{
    QueueDownloadRequest, Search, SearchRequest, SearchResponse, Transfer, UserDownloads,
};

/// API version segment of the slskd REST base path.
const API_BASE: &str = "/api/v0";

/// A thin typed wrapper over the slskd REST API.
#[derive(Clone)]
pub struct SlskdClient {
    http: reqwest::blocking::Client,
    /// e.g. `http://127.0.0.1:5030` (no trailing slash, no `/api/v0`).
    origin: String,
    api_key: String,
}

impl SlskdClient {
    /// Build a client for a slskd instance at `origin` (e.g. `http://127.0.0.1:5030`)
    /// authenticating with `api_key`.
    ///
    /// # Errors
    /// Returns [`Error::Io`] if the underlying HTTP client cannot be built.
    pub fn new(origin: impl Into<String>, api_key: impl Into<String>) -> Result<Self> {
        Self::with_timeout(origin, api_key, Duration::from_secs(30))
    }

    /// Like [`SlskdClient::new`] with a different whole-request timeout. The
    /// connect timeout stays at 5 s, or `timeout` if that is shorter.
    ///
    /// # Errors
    /// Returns [`Error::Io`] if the underlying HTTP client cannot be built.
    pub fn with_timeout(
        origin: impl Into<String>,
        api_key: impl Into<String>,
        timeout: Duration,
    ) -> Result<Self> {
        let http = reqwest::blocking::Client::builder()
            .timeout(timeout)
            .connect_timeout(timeout.min(Duration::from_secs(5)))
            // slskd is on loopback; never follow a redirect off-box.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| Error::Io(e.to_string()))?;
        Ok(Self {
            http,
            origin: origin.into().trim_end_matches('/').to_string(),
            api_key: api_key.into(),
        })
    }

    /// Convenience constructor from a loopback port.
    ///
    /// # Errors
    /// See [`SlskdClient::new`].
    pub fn loopback(port: u16, api_key: impl Into<String>) -> Result<Self> {
        Self::new(format!("http://127.0.0.1:{port}"), api_key)
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}{}", self.origin, API_BASE, path)
    }

    /// Core request: send, map transport errors, check status, parse JSON.
    fn send<T: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<T> {
        let text = self.send_raw(method, path, body)?;
        if text.trim().is_empty() {
            // Some endpoints (stop/delete/enqueue) answer 2xx with no body.
            // Let the caller decode `()` / `serde_json::Value::Null`.
            return serde_json::from_str("null").map_err(Into::into);
        }
        serde_json::from_str(&text).map_err(|e| Error::Decode(e.to_string()))
    }

    /// Core request returning the raw (already status-checked) response body.
    fn send_raw(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<String> {
        let method_name = method.to_string();
        let mut req = self
            .http
            .request(method, self.url(path))
            .header("X-API-Key", &self.api_key)
            .header("Accept", "application/json");
        if let Some(b) = body {
            req = req.json(b);
        }
        // Method, path and status only: never headers (X-API-Key) or bodies.
        let method_name = method_name.as_str();
        let t0 = std::time::Instant::now();
        let resp = req.send().map_err(|e| {
            let msg = scrub(e.to_string(), &self.api_key);
            applog::applog!(
                warn,
                CRT_SLSK,
                2,
                "slskd request failed",
                P2("method", method_name),
                P2("path", path),
                P2("error", &msg)
            );
            Error::Transport(msg)
        })?;
        let status = resp.status();
        let text = resp.text().unwrap_or_default();
        let elapsed_ms = t0.elapsed().as_millis() as u64;
        if status.is_success() {
            applog::applog!(
                debug,
                CRT_SLSK,
                1,
                "slskd request",
                P2("method", method_name),
                P2("path", path),
                P2("status", status.as_u16()),
                P2("elapsed_ms", elapsed_ms)
            );
            return Ok(text);
        }
        applog::applog!(
            warn,
            CRT_SLSK,
            3,
            "slskd request rejected",
            P2("method", method_name),
            P2("path", path),
            P2("status", status.as_u16()),
            P2("elapsed_ms", elapsed_ms)
        );
        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err(Error::Unauthorized);
        }
        Err(Error::Http {
            status: status.as_u16(),
            message: scrub(text, &self.api_key),
        })
    }

    // --- Application / session -------------------------------------------------

    /// `GET /application` — overall slskd state (server connection, user, etc.).
    /// Returned as a raw JSON value; callers pick the fields they need.
    ///
    /// # Errors
    /// Transport/HTTP/decoding errors as [`Error`].
    pub fn application(&self) -> Result<Value> {
        self.send(reqwest::Method::GET, "/application", None)
    }

    /// `GET /application/version` — the running slskd version string.
    ///
    /// # Errors
    /// Transport/HTTP/decoding errors as [`Error`].
    pub fn version(&self) -> Result<Value> {
        self.send(reqwest::Method::GET, "/application/version", None)
    }

    /// `GET /session/enabled` — anonymous liveness probe (does not need the key).
    /// Returns `true`/`false` for whether web auth is enabled; any 2xx means the
    /// HTTP server is up.
    ///
    /// # Errors
    /// [`Error::Transport`] while slskd is still starting.
    pub fn session_enabled(&self) -> Result<bool> {
        // This endpoint is `[AllowAnonymous]`, but sending the key is harmless.
        let v: Value = self.send(reqwest::Method::GET, "/session/enabled", None)?;
        Ok(v.as_bool().unwrap_or(true))
    }

    /// True if slskd answers an authenticated request on loopback (readiness).
    #[must_use]
    pub fn is_ready(&self) -> bool {
        self.application().is_ok()
    }

    // --- Searches --------------------------------------------------------------

    /// `POST /searches` — start a search. Returns the created [`Search`].
    ///
    /// # Errors
    /// [`Error::Http`] 429 if slskd already has a search in flight, plus the
    /// usual transport/decoding errors.
    pub fn create_search(&self, request: &SearchRequest) -> Result<Search> {
        let body = serde_json::to_value(request)?;
        self.send(reqwest::Method::POST, "/searches", Some(&body))
    }

    /// `GET /searches/{id}?includeResponses=bool` — current state (and responses).
    ///
    /// # Errors
    /// [`Error::Http`] 404 if the id is unknown.
    pub fn get_search(&self, id: &str, include_responses: bool) -> Result<Search> {
        let path = format!("/searches/{id}?includeResponses={include_responses}");
        self.send(reqwest::Method::GET, &path, None)
    }

    /// `GET /searches/{id}/responses` — just the responses collected so far.
    ///
    /// # Errors
    /// [`Error::Http`] 404 if the id is unknown.
    pub fn get_search_responses(&self, id: &str) -> Result<Vec<SearchResponse>> {
        self.send(
            reqwest::Method::GET,
            &format!("/searches/{id}/responses"),
            None,
        )
    }

    /// `PUT /searches/{id}` — stop (but keep) an in-progress search.
    ///
    /// # Errors
    /// Transport/HTTP errors as [`Error`].
    pub fn stop_search(&self, id: &str) -> Result<()> {
        self.send_raw(reqwest::Method::PUT, &format!("/searches/{id}"), None)
            .map(|_| ())
    }

    /// `DELETE /searches/{id}` — delete a search and its responses.
    ///
    /// # Errors
    /// Transport/HTTP errors as [`Error`].
    pub fn delete_search(&self, id: &str) -> Result<()> {
        self.send_raw(reqwest::Method::DELETE, &format!("/searches/{id}"), None)
            .map(|_| ())
    }

    // --- Transfers (downloads) -------------------------------------------------

    /// `POST /transfers/downloads/{username}` — enqueue one or more files from a
    /// peer. slskd assigns a separate id per file; call [`SlskdClient::downloads_for`]
    /// afterwards to read the created transfers' ids.
    ///
    /// # Errors
    /// Transport/HTTP errors as [`Error`].
    pub fn enqueue_downloads(&self, username: &str, files: &[QueueDownloadRequest]) -> Result<()> {
        let body = serde_json::to_value(files)?;
        self.send_raw(
            reqwest::Method::POST,
            &format!("/transfers/downloads/{}", encode(username)),
            Some(&body),
        )
        .map(|_| ())
    }

    /// `GET /transfers/downloads` — all downloads, grouped by user/directory.
    ///
    /// # Errors
    /// Transport/HTTP/decoding errors as [`Error`].
    pub fn downloads(&self) -> Result<Vec<UserDownloads>> {
        self.send(reqwest::Method::GET, "/transfers/downloads", None)
    }

    /// `GET /transfers/downloads/{username}` — one user's downloads.
    ///
    /// # Errors
    /// Transport/HTTP/decoding errors as [`Error`].
    pub fn downloads_for(&self, username: &str) -> Result<UserDownloads> {
        self.send(
            reqwest::Method::GET,
            &format!("/transfers/downloads/{}", encode(username)),
            None,
        )
    }

    /// `GET /transfers/downloads/{username}/{id}` — a single transfer.
    ///
    /// # Errors
    /// [`Error::Http`] 404 if unknown.
    pub fn download(&self, username: &str, id: &str) -> Result<Transfer> {
        self.send(
            reqwest::Method::GET,
            &format!("/transfers/downloads/{}/{}", encode(username), id),
            None,
        )
    }

    /// `DELETE /transfers/downloads/{username}/{id}` — cancel (and optionally
    /// remove) a download. `remove` deletes the record (and partial file).
    ///
    /// # Errors
    /// Transport/HTTP errors as [`Error`].
    pub fn cancel_download(&self, username: &str, id: &str, remove: bool) -> Result<()> {
        self.send_raw(
            reqwest::Method::DELETE,
            &format!(
                "/transfers/downloads/{}/{}?remove={}",
                encode(username),
                id,
                remove
            ),
            None,
        )
        .map(|_| ())
    }

    /// `DELETE /transfers/downloads/all/completed` — remove every completed
    /// (succeeded, errored or cancelled) download record from slskd. This is what
    /// the UI's "Clear finished" calls so cleared rows do not reappear on the next
    /// `soulseek://transfer` snapshot. In-progress / queued transfers are untouched.
    ///
    /// # Errors
    /// Transport/HTTP errors as [`Error`].
    pub fn remove_completed_downloads(&self) -> Result<()> {
        self.send_raw(
            reqwest::Method::DELETE,
            "/transfers/downloads/all/completed",
            None,
        )
        .map(|_| ())
    }
}

/// Minimal percent-encoding for a username placed in a path segment. slskd routes
/// use `[UrlEncoded]`; we encode the characters that would break the path or the
/// request line. (Usernames on Soulseek are otherwise plain.)
fn encode(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for b in segment.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Remove the API key from a string before it becomes an error message.
fn scrub(text: String, key: &str) -> String {
    if key.len() >= 4 {
        text.replace(key, "[REDACTED]")
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_special_chars() {
        assert_eq!(encode("alice"), "alice");
        assert_eq!(encode("a b/c"), "a%20b%2Fc");
        assert_eq!(encode("na.me_-~"), "na.me_-~");
    }

    #[test]
    fn scrub_removes_key() {
        assert_eq!(
            scrub("key=supersecretvalue!".into(), "supersecretvalue"),
            "key=[REDACTED]!"
        );
    }

    #[test]
    fn url_building() {
        let c = SlskdClient::loopback(5030, "k").unwrap();
        assert_eq!(
            c.url("/application"),
            "http://127.0.0.1:5030/api/v0/application"
        );
    }
}
