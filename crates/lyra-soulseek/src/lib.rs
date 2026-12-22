//! # lyra-soulseek — Soulseek search & download via a supervised slskd sidecar
//!
//! S10 / ADR-014. Lyra runs the **unmodified** slskd binary (AGPL-3.0, built on
//! Soulseek.NET) as a separate, loopback-only child process and talks to its REST
//! API. Lyra **never links slskd's code**; it is a managed sidecar. The plugin is
//! **off by default** and does nothing until the user enables it.
//!
//! Targeted slskd version: **0.26.2** (see [`install::WIN_X64_SHA256`]).
//!
//! ## Modules
//! * [`client`] — blocking REST client for the slskd API.
//! * [`models`] — slskd wire models + Lyra-facing filtered/grouped results.
//! * [`config`] — slskd config generation (loopback-only, secrets via env).
//! * [`supervisor`] — start/stop/restart with crash backoff, port handling, log
//!   redaction.
//! * [`install`] — download-on-enable of the pinned release with SHA-256 verify.
//! * [`credentials`] — Windows Credential Manager secret storage.
//! * [`sanitize`] — peer-path safety (traversal / absolute / reserved names).
//! * [`import`] — locate a completed download for the library import hook.
//! * [`redact`] — scrub secrets from log lines.
//!
//! The crate is engine-only: the Tauri commands and events live in
//! `src-tauri/src/soulseek.rs`, and the UI in `src/features/soulseek/`.

pub mod client;
pub mod config;
pub mod credentials;
pub mod error;
pub mod import;
pub mod install;
pub mod models;
pub mod redact;
pub mod sanitize;
pub mod supervisor;

pub use client::SlskdClient;
pub use config::{SlskdConfig, SLSKD_VERSION};
pub use credentials::{
    CredentialStore, Credentials, MemoryCredentialStore, SoulseekSecrets, TARGET_API_KEY,
    TARGET_PASSWORD, TARGET_USERNAME,
};
pub use error::{Error, Result};
pub use install::{ensure_slskd, http_download, WIN_X64_ASSET, WIN_X64_SHA256};
pub use models::{
    group_results, QueueDownloadRequest, ResultFile, ResultFolder, ResultGroup, Search,
    SearchFilters, SearchRequest, SearchResponse, SlskdFile, Transfer, UserDownloads,
};
pub use sanitize::{sanitize_relative_path, sanitized_basename};
pub use supervisor::{BackoffPolicy, OsSpawner, Spawner, Supervise, Supervisor};

#[cfg(windows)]
pub use credentials::WindowsCredentialStore;

#[cfg(test)]
mod more_tests;
