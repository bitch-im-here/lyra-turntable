//! A tiny, real HTTP/1.1 mock of the slskd REST API for contract tests.
//!
//! It binds an ephemeral loopback port, parses requests (method, path,
//! `X-API-Key`, body), and replies with registered fixture JSON. Responses for a
//! given route can be queued so a test can model **incremental** search results
//! (poll 1 returns two peers, poll 2 returns three, …). The server records every
//! request so a test can assert the client sent the right method/path/body.
//!
//! This exercises the real [`lyra_soulseek::SlskdClient`] end to end over a
//! socket — URL building, the `X-API-Key` header, status handling and JSON
//! decoding — without any Soulseek network.

#![allow(dead_code)]

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

/// A recorded inbound request.
#[derive(Debug, Clone)]
pub struct RecordedReq {
    pub method: String,
    pub path: String,
    pub query: String,
    pub body: String,
    pub api_key: Option<String>,
}

#[derive(Default)]
struct State {
    /// key = "METHOD /path" (no query) → queued (status, body) responses.
    responses: HashMap<String, VecDeque<(u16, String)>>,
    requests: Vec<RecordedReq>,
    /// When set, any request whose X-API-Key differs (and that is not anonymous)
    /// gets a 401.
    require_key: Option<String>,
}

/// The running mock server.
pub struct MockSlskd {
    addr: SocketAddr,
    state: Arc<Mutex<State>>,
    shutdown: Arc<TcpListener>,
    _handle: JoinHandle<()>,
}

impl MockSlskd {
    /// Start the server on an ephemeral loopback port.
    pub fn start() -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind mock");
        let addr = listener.local_addr().unwrap();
        let state = Arc::new(Mutex::new(State::default()));
        let state2 = Arc::clone(&state);
        let listener_arc = Arc::new(listener);
        let accept = Arc::clone(&listener_arc);
        let handle = std::thread::spawn(move || {
            for stream in accept.incoming() {
                match stream {
                    Ok(s) => {
                        if handle_conn(s, &state2).is_err() {
                            // ignore per-connection errors
                        }
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            addr,
            state,
            shutdown: listener_arc,
            _handle: handle,
        }
    }

    /// Base origin, e.g. `http://127.0.0.1:54321`.
    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.addr.port())
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    /// Require this API key; mismatched requests get 401.
    pub fn require_key(&self, key: &str) {
        self.state.lock().unwrap().require_key = Some(key.to_string());
    }

    /// Register (append) a response for `METHOD /path` (path without query).
    pub fn on(&self, method: &str, path: &str, status: u16, body: impl Into<String>) {
        let key = format!("{} {}", method.to_uppercase(), path);
        self.state
            .lock()
            .unwrap()
            .responses
            .entry(key)
            .or_default()
            .push_back((status, body.into()));
    }

    /// All recorded requests so far.
    pub fn requests(&self) -> Vec<RecordedReq> {
        self.state.lock().unwrap().requests.clone()
    }

    /// Count of recorded requests for `METHOD /path`.
    pub fn count(&self, method: &str, path: &str) -> usize {
        let m = method.to_uppercase();
        self.state
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.method == m && r.path == path)
            .count()
    }
}

fn handle_conn(mut stream: TcpStream, state: &Arc<Mutex<State>>) -> std::io::Result<()> {
    // Read until headers complete.
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        let n = stream.read(&mut tmp)?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find_subsequence(&buf, b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() > 1 << 20 {
            return Ok(());
        }
    }

    let header_text = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target.clone(), String::new()),
    };

    let mut content_length = 0usize;
    let mut api_key = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let name = name.trim().to_ascii_lowercase();
            let value = value.trim();
            if name == "content-length" {
                content_length = value.parse().unwrap_or(0);
            } else if name == "x-api-key" {
                api_key = Some(value.to_string());
            }
        }
    }

    // Read the body (if any) up to content_length.
    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut tmp)?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    let body = String::from_utf8_lossy(&body[..body.len().min(content_length.max(body.len()))])
        .to_string();

    let anonymous = path.ends_with("/session/enabled");
    let (status, resp_body) = {
        let mut st = state.lock().unwrap();
        st.requests.push(RecordedReq {
            method: method.clone(),
            path: path.clone(),
            query: query.clone(),
            body: body.clone(),
            api_key: api_key.clone(),
        });

        // Auth gate.
        let auth_ok = match &st.require_key {
            Some(expected) => anonymous || api_key.as_deref() == Some(expected.as_str()),
            None => true,
        };
        if !auth_ok {
            (401u16, "\"unauthorized\"".to_string())
        } else {
            let key = format!("{} {}", method.to_uppercase(), path);
            match st.responses.get_mut(&key) {
                Some(q) if q.len() > 1 => q.pop_front().unwrap(),
                Some(q) => q.front().cloned().unwrap_or((404, "\"not found\"".into())),
                None => (404u16, "\"no fixture\"".to_string()),
            }
        }
    };

    write_response(&mut stream, status, &resp_body)
}

fn write_response(stream: &mut TcpStream, status: u16, body: &str) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        304 => "Not Modified",
        401 => "Unauthorized",
        404 => "Not Found",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        _ => "Status",
    };
    let headers = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(headers.as_bytes())?;
    stream.write_all(body.as_bytes())?;
    stream.flush()?;
    Ok(())
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}
