//! Typed models for the slskd REST API (pinned to slskd **0.26.2**) and the
//! Lyra-facing shapes the Tauri layer sends to the webview.
//!
//! slskd serialises with System.Text.Json using camelCase property names, string
//! enum values (so flag enums arrive as comma-joined strings like
//! `"Completed, Succeeded"`) and omits null fields. Every model below mirrors
//! that: `#[serde(rename_all = "camelCase")]`, states kept as `String`, optional
//! fields `#[serde(default)]` so a missing or null field never fails a decode.
//!
//! Sources (slskd 0.26.2):
//! * `src/slskd/Search/Types/Search.cs`, `Response.cs`
//! * `src/slskd/Transfers/Types/Transfer.cs`, `API/DTO/UserResponse.cs`,
//!   `DirectoryResponse.cs`, `QueueDownloadRequest.cs`, `Search/API/DTO/SearchRequest.cs`
//! * `jpdillingham/Soulseek.NET` `src/File.cs`, `FileAttributeType.cs`

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// slskd wire models (search)
// ---------------------------------------------------------------------------

/// One `attributes` entry on a file (`{ "type": "BitDepth", "value": 16 }`).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FileAttribute {
    /// Attribute name: `BitRate`, `Length`, `VariableBitRate`, `SampleRate`, `BitDepth`.
    #[serde(rename = "type", default)]
    pub attr_type: String,
    #[serde(default)]
    pub value: i64,
}

/// A file advertised in a search response (Soulseek.NET `File`). The convenience
/// properties (`bitRate`, `bitDepth`, `sampleRate`, `length`,
/// `isVariableBitRate`) are present only when the peer reported the matching
/// attribute, so they are all optional.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SlskdFile {
    /// Full remote path as the peer advertises it (usually `\`-separated).
    pub filename: String,
    #[serde(default)]
    pub size: i64,
    #[serde(default)]
    pub extension: Option<String>,
    #[serde(default)]
    pub code: Option<i32>,
    #[serde(default)]
    pub bit_rate: Option<i32>,
    #[serde(default)]
    pub bit_depth: Option<i32>,
    #[serde(default)]
    pub sample_rate: Option<i32>,
    #[serde(default)]
    pub length: Option<i32>,
    #[serde(default)]
    pub is_variable_bit_rate: Option<bool>,
    #[serde(default)]
    pub attributes: Vec<FileAttribute>,
}

/// One peer's slice of a search result.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub username: String,
    #[serde(default)]
    pub file_count: i32,
    #[serde(default)]
    pub files: Vec<SlskdFile>,
    #[serde(default)]
    pub has_free_upload_slot: bool,
    #[serde(default)]
    pub locked_file_count: i32,
    #[serde(default)]
    pub locked_files: Vec<SlskdFile>,
    #[serde(default)]
    pub queue_length: i64,
    #[serde(default)]
    pub token: i64,
    #[serde(default)]
    pub upload_speed: i64,
}

/// A search's state, as returned by `GET /searches/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Search {
    pub id: String,
    #[serde(default)]
    pub search_text: String,
    /// Flag string, e.g. `"InProgress"` or `"Completed, TimedOut"`.
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub file_count: i32,
    #[serde(default)]
    pub locked_file_count: i32,
    #[serde(default)]
    pub response_count: i32,
    #[serde(default)]
    pub token: i64,
    /// slskd's computed `State.HasFlag(Completed)`.
    #[serde(default)]
    pub is_complete: bool,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub ended_at: Option<String>,
    /// Present only when the search was fetched with `includeResponses=true`.
    #[serde(default)]
    pub responses: Vec<SearchResponse>,
}

impl Search {
    /// True once slskd has stopped collecting responses (completed/stopped).
    #[must_use]
    pub fn completed(&self) -> bool {
        self.is_complete || self.state.contains("Completed")
    }
}

/// Body of `POST /searches`.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub search_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_limit: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter_responses: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub maximum_peer_queue_length: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minimum_peer_upload_speed: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minimum_response_file_count: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_limit: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_timeout: Option<i32>,
}

// ---------------------------------------------------------------------------
// slskd wire models (transfers / downloads)
// ---------------------------------------------------------------------------

/// Body entry of `POST /transfers/downloads/{username}`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueDownloadRequest {
    pub filename: String,
    pub size: i64,
}

/// A single download/upload transfer (`Transfer.cs`).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Transfer {
    pub id: String,
    pub username: String,
    pub filename: String,
    #[serde(default)]
    pub size: i64,
    #[serde(default)]
    pub bytes_transferred: i64,
    #[serde(default)]
    pub bytes_remaining: i64,
    #[serde(default)]
    pub percent_complete: f64,
    #[serde(default)]
    pub average_speed: f64,
    /// Flag string, e.g. `"InProgress"`, `"Completed, Succeeded"`, `"Completed, Errored"`.
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub direction: String,
    #[serde(default)]
    pub place_in_queue: Option<i32>,
    #[serde(default)]
    pub exception: Option<String>,
    #[serde(default)]
    pub enqueued_at: Option<String>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub ended_at: Option<String>,
}

impl Transfer {
    /// True once the transfer reached a terminal `Completed` state.
    #[must_use]
    pub fn is_complete(&self) -> bool {
        self.state.contains("Completed")
    }

    /// True if the transfer completed successfully (file fully downloaded).
    #[must_use]
    pub fn succeeded(&self) -> bool {
        self.state.contains("Completed") && self.state.contains("Succeeded")
    }

    /// True if the transfer ended in a failure (errored/cancelled/rejected/timed out).
    #[must_use]
    pub fn failed(&self) -> bool {
        self.state.contains("Completed") && !self.state.contains("Succeeded")
    }
}

/// `GET /transfers/downloads` groups transfers by user then directory.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UserDownloads {
    pub username: String,
    #[serde(default)]
    pub directories: Vec<DirectoryDownloads>,
}

/// One directory's transfers within a [`UserDownloads`].
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryDownloads {
    pub directory: String,
    #[serde(default)]
    pub file_count: i32,
    #[serde(default)]
    pub files: Vec<Transfer>,
}

impl UserDownloads {
    /// Flatten the user→directory→files grouping into a flat transfer list.
    #[must_use]
    pub fn flatten(all: &[UserDownloads]) -> Vec<Transfer> {
        all.iter()
            .flat_map(|u| u.directories.iter())
            .flat_map(|d| d.files.iter())
            .cloned()
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Lyra-facing search filters + grouped results
// ---------------------------------------------------------------------------

/// Extensions Lyra treats as lossless for the "lossless only" filter.
pub const LOSSLESS_EXTENSIONS: &[&str] = &[
    "flac", "wav", "wave", "aif", "aiff", "aifc", "alac", "ape", "wv", "wavpack", "tak", "tta",
    "shn", "dsf", "dff", "dsd",
];

/// DSD extensions.
pub const DSD_EXTENSIONS: &[&str] = &["dsf", "dff", "dsd"];

/// Search filters applied Lyra-side to each file (slskd's own peer-queue/speed
/// filters are separate and travel on [`SearchRequest`]).
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchFilters {
    /// Allowed file extensions (lowercase, no dot), e.g. `["flac","dsf","dff"]`.
    /// Empty = any format.
    #[serde(default)]
    pub formats: Vec<String>,
    /// Keep only lossless formats ([`LOSSLESS_EXTENSIONS`]).
    #[serde(default)]
    pub lossless_only: bool,
    /// Minimum bit depth (e.g. 24). A file with no reported bit depth is dropped
    /// when this is set.
    #[serde(default)]
    pub min_bit_depth: Option<i32>,
    /// Minimum sample rate in Hz (e.g. 96000). A file with no reported sample
    /// rate is dropped when this is set.
    #[serde(default)]
    pub min_sample_rate: Option<i32>,
}

impl SearchFilters {
    /// Lowercased extension of a remote filename (no dot), if any.
    #[must_use]
    pub fn extension_of(filename: &str) -> Option<String> {
        let name = filename.rsplit(['\\', '/']).next().unwrap_or(filename);
        name.rsplit_once('.')
            .map(|(_, ext)| ext.to_ascii_lowercase())
    }

    /// True when at least one filter is active (so a no-op fast path can skip the
    /// per-file work and keep the full result set untouched).
    #[must_use]
    pub fn is_active(&self) -> bool {
        !self.formats.is_empty()
            || self.lossless_only
            || self.min_bit_depth.is_some()
            || self.min_sample_rate.is_some()
    }

    /// Shared predicate over a file's (lowercase extension, bit depth, sample rate).
    /// A file with no reported attribute is dropped when a bit-depth / sample-rate
    /// minimum is set (we can't prove it meets the bar).
    fn matches_attrs(
        &self,
        ext: Option<&str>,
        bit_depth: Option<i32>,
        sample_rate: Option<i32>,
    ) -> bool {
        if !self.formats.is_empty() {
            match ext {
                Some(e) if self.formats.iter().any(|f| f.eq_ignore_ascii_case(e)) => {}
                _ => return false,
            }
        }

        if self.lossless_only {
            match ext {
                Some(e) if LOSSLESS_EXTENSIONS.contains(&e) => {}
                _ => return false,
            }
        }

        if let Some(min) = self.min_bit_depth {
            match bit_depth {
                Some(bd) if bd >= min => {}
                _ => return false,
            }
        }

        if let Some(min) = self.min_sample_rate {
            match sample_rate {
                Some(sr) if sr >= min => {}
                _ => return false,
            }
        }

        true
    }

    /// True if a raw slskd `file` passes every active filter.
    #[must_use]
    pub fn matches(&self, file: &SlskdFile) -> bool {
        let ext = file
            .extension
            .as_ref()
            .map(|e| e.trim_start_matches('.').to_ascii_lowercase())
            .or_else(|| Self::extension_of(&file.filename));
        self.matches_attrs(ext.as_deref(), file.bit_depth, file.sample_rate)
    }

    /// True if an already-grouped [`ResultFile`] passes every active filter. Used to
    /// re-filter the poller's latest full result when the UI toggles a quality chip
    /// (`soulseek_set_search_filters`), so the same rules apply before the emit cap.
    #[must_use]
    pub fn matches_result(&self, rf: &ResultFile) -> bool {
        let ext = if rf.format.is_empty() {
            Self::extension_of(&rf.filename)
        } else {
            Some(rf.format.to_ascii_lowercase())
        };
        self.matches_attrs(ext.as_deref(), rf.bit_depth, rf.sample_rate)
    }
}

/// A file in a grouped result, flattened for the UI.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ResultFile {
    /// Full remote path (what you pass back to `soulseek_download`).
    pub filename: String,
    /// Basename for display.
    pub name: String,
    /// Uppercased extension, e.g. `"FLAC"` / `"DSF"` (empty if unknown).
    pub format: String,
    pub size: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_rate: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_depth: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sample_rate: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_variable_bit_rate: Option<bool>,
}

/// A folder of files from one peer.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ResultFolder {
    /// Remote folder path (the directory portion of the files' paths).
    pub folder: String,
    pub files: Vec<ResultFile>,
}

/// Search results grouped by user → folder, with the per-peer slot/queue/speed
/// info the UI shows. This is the payload of the `soulseek://search/{id}` event.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ResultGroup {
    pub username: String,
    pub has_free_upload_slot: bool,
    pub queue_length: i64,
    pub upload_speed: i64,
    pub folders: Vec<ResultFolder>,
    /// Count of files kept after filtering (sum over folders).
    pub file_count: usize,
}

/// Split a remote filename into (folder, basename) using either separator.
#[must_use]
pub fn split_folder(filename: &str) -> (String, String) {
    let unified = filename.replace('\\', "/");
    match unified.rsplit_once('/') {
        Some((dir, name)) => (dir.replace('/', "\\"), name.to_string()),
        None => (String::new(), filename.to_string()),
    }
}

/// Apply `filters` to a search's responses and group the surviving files by
/// user then folder, preserving slskd's response order.
#[must_use]
pub fn group_results(search: &Search, filters: &SearchFilters) -> Vec<ResultGroup> {
    let mut groups = Vec::new();
    for resp in &search.responses {
        let mut folders: Vec<ResultFolder> = Vec::new();
        let mut kept = 0usize;
        for file in &resp.files {
            if !filters.matches(file) {
                continue;
            }
            let (folder, name) = split_folder(&file.filename);
            let ext = file
                .extension
                .as_ref()
                .map(|e| e.trim_start_matches('.').to_ascii_uppercase())
                .or_else(|| {
                    SearchFilters::extension_of(&file.filename).map(|e| e.to_ascii_uppercase())
                })
                .unwrap_or_default();
            let rf = ResultFile {
                filename: file.filename.clone(),
                name,
                format: ext,
                size: file.size,
                bit_rate: file.bit_rate,
                bit_depth: file.bit_depth,
                sample_rate: file.sample_rate,
                length: file.length,
                is_variable_bit_rate: file.is_variable_bit_rate,
            };
            kept += 1;
            match folders.iter_mut().find(|f| f.folder == folder) {
                Some(f) => f.files.push(rf),
                None => folders.push(ResultFolder {
                    folder,
                    files: vec![rf],
                }),
            }
        }
        if kept > 0 {
            groups.push(ResultGroup {
                username: resp.username.clone(),
                has_free_upload_slot: resp.has_free_upload_slot,
                queue_length: resp.queue_length,
                upload_speed: resp.upload_speed,
                folders,
                file_count: kept,
            });
        }
    }
    groups
}

/// Re-apply `filters` to an already-grouped result set, dropping files/folders/users
/// left with nothing. Returns the surviving groups plus the **match count** (files
/// matching the filters across the WHOLE input), so the caller can filter the full
/// result BEFORE the emit cap and report "showing N of M matching files". When no
/// filter is active the input is returned unchanged with its full file count.
#[must_use]
pub fn filter_result_groups(
    groups: &[ResultGroup],
    filters: &SearchFilters,
) -> (Vec<ResultGroup>, usize) {
    if !filters.is_active() {
        let total: usize = groups.iter().map(|g| g.file_count).sum();
        return (groups.to_vec(), total);
    }
    let mut out = Vec::new();
    let mut match_count = 0usize;
    for g in groups {
        let mut folders: Vec<ResultFolder> = Vec::new();
        let mut kept = 0usize;
        for fol in &g.folders {
            let files: Vec<ResultFile> = fol
                .files
                .iter()
                .filter(|f| filters.matches_result(f))
                .cloned()
                .collect();
            if !files.is_empty() {
                kept += files.len();
                folders.push(ResultFolder {
                    folder: fol.folder.clone(),
                    files,
                });
            }
        }
        if kept > 0 {
            out.push(ResultGroup {
                username: g.username.clone(),
                has_free_upload_slot: g.has_free_upload_slot,
                queue_length: g.queue_length,
                upload_speed: g.upload_speed,
                folders,
                file_count: kept,
            });
            match_count += kept;
        }
    }
    (out, match_count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rf(name: &str, fmt: &str, bd: Option<i32>, sr: Option<i32>) -> ResultFile {
        ResultFile {
            filename: format!("@@u\\Music\\{name}"),
            name: name.into(),
            format: fmt.into(),
            size: 1_000_000,
            bit_rate: None,
            bit_depth: bd,
            sample_rate: sr,
            length: None,
            is_variable_bit_rate: None,
        }
    }

    fn grp(user: &str, files: Vec<ResultFile>) -> ResultGroup {
        let fc = files.len();
        ResultGroup {
            username: user.into(),
            has_free_upload_slot: true,
            queue_length: 0,
            upload_speed: 0,
            folders: vec![ResultFolder {
                folder: "@@u\\Music".into(),
                files,
            }],
            file_count: fc,
        }
    }

    #[test]
    fn is_active_detects_each_filter() {
        assert!(!SearchFilters::default().is_active());
        assert!(SearchFilters {
            formats: vec!["flac".into()],
            ..Default::default()
        }
        .is_active());
        assert!(SearchFilters {
            lossless_only: true,
            ..Default::default()
        }
        .is_active());
        assert!(SearchFilters {
            min_bit_depth: Some(24),
            ..Default::default()
        }
        .is_active());
        assert!(SearchFilters {
            min_sample_rate: Some(96000),
            ..Default::default()
        }
        .is_active());
    }

    #[test]
    fn matches_result_mirrors_the_chip_rules() {
        // FLAC chip
        let flac = SearchFilters {
            formats: vec!["flac".into()],
            ..Default::default()
        };
        assert!(flac.matches_result(&rf("a.flac", "FLAC", None, None)));
        assert!(!flac.matches_result(&rf("a.mp3", "MP3", None, None)));
        assert!(!flac.matches_result(&rf("a.dsf", "DSF", None, None)));
        // FLAC + DSD union
        let fd = SearchFilters {
            formats: vec!["flac".into(), "dsf".into(), "dff".into()],
            ..Default::default()
        };
        assert!(fd.matches_result(&rf("a.flac", "FLAC", None, None)));
        assert!(fd.matches_result(&rf("a.dff", "DFF", None, None)));
        assert!(!fd.matches_result(&rf("a.mp3", "MP3", None, None)));
        // Lossless-only keeps lossless + DSD, drops lossy
        let lo = SearchFilters {
            lossless_only: true,
            ..Default::default()
        };
        assert!(lo.matches_result(&rf("a.flac", "FLAC", None, None)));
        assert!(lo.matches_result(&rf("a.dsf", "DSF", None, None)));
        assert!(lo.matches_result(&rf("a.alac", "ALAC", None, None)));
        assert!(!lo.matches_result(&rf("a.mp3", "MP3", None, None)));
        // min bit-depth / sample-rate hide files below the bar AND files with no attr
        let mb = SearchFilters {
            min_bit_depth: Some(24),
            ..Default::default()
        };
        assert!(mb.matches_result(&rf("a", "FLAC", Some(24), None)));
        assert!(!mb.matches_result(&rf("a", "FLAC", Some(16), None)));
        assert!(!mb.matches_result(&rf("a", "FLAC", None, None)));
        let ms = SearchFilters {
            min_sample_rate: Some(96000),
            ..Default::default()
        };
        assert!(ms.matches_result(&rf("a", "FLAC", None, Some(96000))));
        assert!(!ms.matches_result(&rf("a", "FLAC", None, Some(44100))));
        assert!(!ms.matches_result(&rf("a", "FLAC", None, None)));
        // falls back to the filename extension when format is empty
        let mut no_fmt = rf("song.flac", "", None, None);
        no_fmt.filename = "C:\\x\\song.flac".into();
        assert!(flac.matches_result(&no_fmt));
    }

    #[test]
    fn filter_result_groups_filters_before_cap_and_counts_matches() {
        // 15.6k mostly-MP3 with 300 FLAC at the very end: FLAC-on must keep exactly 300.
        let mut groups: Vec<ResultGroup> = Vec::new();
        // ~15300 MP3 across many users (so the first 2000 files are all MP3).
        for u in 0..300 {
            let files: Vec<ResultFile> = (0..51)
                .map(|i| rf(&format!("t{u}_{i}.mp3"), "MP3", None, None))
                .collect();
            groups.push(grp(&format!("mp3_user_{u}"), files));
        }
        // 300 FLAC at the end (10 users × 30 files).
        for u in 0..10 {
            let files: Vec<ResultFile> = (0..30)
                .map(|i| rf(&format!("f{u}_{i}.flac",), "FLAC", Some(24), Some(96000)))
                .collect();
            groups.push(grp(&format!("flac_user_{u}"), files));
        }
        let total_files: usize = groups.iter().map(|g| g.file_count).sum();
        assert!(
            total_files > 15_000,
            "corpus should be ~15.6k, got {total_files}"
        );

        let flac = SearchFilters {
            formats: vec!["flac".into()],
            ..Default::default()
        };
        let (filtered, match_count) = filter_result_groups(&groups, &flac);
        assert_eq!(match_count, 300, "exactly the 300 FLAC files match");
        let kept: usize = filtered.iter().map(|g| g.file_count).sum();
        assert_eq!(kept, 300);
        // Every surviving file is FLAC; every surviving group is a flac_user.
        for g in &filtered {
            assert!(g.username.starts_with("flac_user_"));
            for fol in &g.folders {
                for f in &fol.files {
                    assert_eq!(f.format, "FLAC");
                }
            }
        }

        // No active filter → unchanged set, full count.
        let (all, count) = filter_result_groups(&groups, &SearchFilters::default());
        assert_eq!(count, total_files);
        assert_eq!(all.len(), groups.len());
    }
}
