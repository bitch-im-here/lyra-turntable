//! Download-path safety.
//!
//! Peers on the Soulseek network control the filenames they advertise. slskd
//! itself sanitises destinations, but Lyra must **never** trust a peer path when
//! it computes a local destination or resolves a completed file: a malicious
//! peer could try `..\..\Windows\System32\...`, an absolute `C:\...`, a UNC
//! `\\host\share`, a Windows reserved device name (`CON`, `NUL`, `COM1`…) or
//! characters that are illegal on NTFS.
//!
//! [`sanitize_relative_path`] turns a raw peer path into a safe **relative**
//! path made only of clean segments. It is defence-in-depth: even though files
//! land in slskd's download dir, Lyra's own path math (the completed-file
//! resolver, the import event) always runs through here first.

use std::path::{Component, Path, PathBuf};

use crate::error::{Error, Result};

/// Windows reserved device names (case-insensitive, with or without extension).
const RESERVED: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Characters that are illegal in a Windows path segment (plus control chars).
const ILLEGAL: &[char] = &['<', '>', ':', '"', '/', '\\', '|', '?', '*'];

/// Maximum length Lyra allows for a single path segment (NTFS allows 255).
const MAX_SEGMENT: usize = 200;
/// Maximum number of segments Lyra keeps from a peer path.
const MAX_SEGMENTS: usize = 32;

/// Sanitise a single path segment: strip illegal/control characters, trailing
/// dots and spaces (Windows strips these, which can re-introduce a reserved
/// name), escape reserved device names, and cap the length. Returns `None` for
/// a segment that is empty, `.` or `..` (the caller drops it).
#[must_use]
pub fn sanitize_segment(segment: &str) -> Option<String> {
    let trimmed = segment.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return None;
    }

    // Replace illegal and control characters with '_'.
    let mut cleaned: String = trimmed
        .chars()
        .map(|c| {
            if ILLEGAL.contains(&c) || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();

    // Windows silently drops trailing dots/spaces; strip them so the stored name
    // matches what the FS would keep (and so "foo..." can't become "foo").
    let end = cleaned.trim_end_matches([' ', '.']).len();
    cleaned.truncate(end);
    if cleaned.is_empty() {
        return None;
    }

    // Escape reserved device names (compare on the stem before the first dot).
    let stem = cleaned.split('.').next().unwrap_or(&cleaned);
    if RESERVED.iter().any(|r| r.eq_ignore_ascii_case(stem)) {
        cleaned = format!("_{cleaned}");
    }

    // Cap length (keep the tail/extension by truncating the front of the stem).
    if cleaned.len() > MAX_SEGMENT {
        cleaned.truncate(MAX_SEGMENT);
        // truncation could re-expose a trailing dot/space; trim again.
        let end = cleaned.trim_end_matches([' ', '.']).len();
        cleaned.truncate(end.max(1));
    }

    Some(cleaned)
}

/// Turn a raw peer path (which uses `\` or `/` separators) into a safe relative
/// [`PathBuf`] of clean segments. Rejects a path that sanitises to nothing.
///
/// Guarantees on the result:
/// * it is **relative** (no root, no drive, no UNC prefix);
/// * it contains **no** `.` or `..` components;
/// * every segment is a clean, non-reserved, length-capped name;
/// * at most [`MAX_SEGMENTS`] segments are kept (deepest tail).
///
/// # Errors
/// Returns [`Error::UnsafePath`] if nothing safe remains.
pub fn sanitize_relative_path(raw: &str) -> Result<PathBuf> {
    // Normalise both separators so a peer can't smuggle a segment past us using
    // the separator the host OS doesn't treat as one.
    let normalized = raw.replace('\\', "/");

    let mut segments: Vec<String> = Vec::new();
    for part in normalized.split('/') {
        if let Some(seg) = sanitize_segment(part) {
            segments.push(seg);
        }
    }

    if segments.is_empty() {
        return Err(Error::UnsafePath(raw.to_string()));
    }

    // Keep only the deepest MAX_SEGMENTS segments (a pathological depth is itself
    // a red flag; the filename — the last segment — is always retained).
    if segments.len() > MAX_SEGMENTS {
        segments = segments.split_off(segments.len() - MAX_SEGMENTS);
    }

    let mut out = PathBuf::new();
    for seg in segments {
        out.push(seg);
    }
    Ok(out)
}

/// The final (file) segment of a sanitised peer path, i.e. the on-disk basename.
///
/// # Errors
/// Returns [`Error::UnsafePath`] if the path has no safe segment.
pub fn sanitized_basename(raw: &str) -> Result<String> {
    let rel = sanitize_relative_path(raw)?;
    rel.file_name()
        .and_then(|s| s.to_str())
        .map(ToString::to_string)
        .ok_or_else(|| Error::UnsafePath(raw.to_string()))
}

/// True if `candidate` stays inside `base` once both are normalised (no symlink
/// resolution): defence-in-depth before Lyra reads a completed file. A result
/// that escapes `base` via `..` is rejected.
#[must_use]
pub fn is_within(base: &Path, candidate: &Path) -> bool {
    let mut depth: i32 = 0;
    for comp in candidate
        .strip_prefix(base)
        .unwrap_or(candidate)
        .components()
    {
        match comp {
            Component::ParentDir => {
                depth -= 1;
                if depth < 0 {
                    return false;
                }
            }
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            // An absolute/root/prefix component inside the candidate tail means it
            // was not actually under base.
            Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal() {
        let p = sanitize_relative_path("..\\..\\Windows\\System32\\drivers\\etc\\hosts").unwrap();
        assert_eq!(
            p,
            PathBuf::from("Windows")
                .join("System32")
                .join("drivers")
                .join("etc")
                .join("hosts")
        );
        // No parent components survive.
        assert!(p.components().all(|c| matches!(c, Component::Normal(_))));
    }

    #[test]
    fn strips_absolute_and_drive() {
        let p = sanitize_relative_path("C:\\Music\\album\\track.flac").unwrap();
        // The drive "C:" segment has its ':' scrubbed to '_' but stays relative.
        assert!(p.is_relative());
        assert_eq!(p.file_name().unwrap(), "track.flac");
        assert!(!p.to_string_lossy().contains(':'));
    }

    #[test]
    fn strips_unc() {
        let p = sanitize_relative_path("\\\\evilhost\\share\\x.mp3").unwrap();
        assert!(p.is_relative());
        assert_eq!(p.file_name().unwrap(), "x.mp3");
    }

    #[test]
    fn escapes_reserved_names() {
        assert_eq!(sanitize_segment("CON").unwrap(), "_CON");
        assert_eq!(sanitize_segment("nul.flac").unwrap(), "_nul.flac");
        assert_eq!(sanitize_segment("com1").unwrap(), "_com1");
        // A name that merely contains a reserved word is fine.
        assert_eq!(sanitize_segment("CONTROL").unwrap(), "CONTROL");
    }

    #[test]
    fn scrubs_illegal_chars() {
        assert_eq!(
            sanitize_segment("a<b>c:d|e?f*g\"h").unwrap(),
            "a_b_c_d_e_f_g_h"
        );
    }

    #[test]
    fn strips_trailing_dots_and_spaces() {
        assert_eq!(sanitize_segment("evil. . .").unwrap(), "evil");
        assert_eq!(sanitize_segment("name   ").unwrap(), "name");
    }

    #[test]
    fn rejects_empty_result() {
        assert!(sanitize_relative_path("").is_err());
        assert!(sanitize_relative_path("..\\..\\..").is_err());
        assert!(sanitize_relative_path("///").is_err());
    }

    #[test]
    fn caps_segment_length() {
        let long = "x".repeat(500);
        let seg = sanitize_segment(&long).unwrap();
        assert!(seg.len() <= MAX_SEGMENT);
    }

    #[test]
    fn basename_only() {
        assert_eq!(
            sanitized_basename("@alice\\Music\\album\\song.flac").unwrap(),
            "song.flac"
        );
    }

    #[test]
    fn within_checks() {
        let base = Path::new("C:/downloads");
        assert!(is_within(base, &base.join("a").join("b.flac")));
        assert!(!is_within(base, Path::new("C:/downloads/../secret")));
    }
}
