//! Throughput benchmark: analyze up to N audio files under a directory (read-only).
//!
//!   cargo run -p lyra-analysis --release --example scan_bench -- <dir> [N] [full]
//!
//! Prints per-file fast-pass timing stats and the scan throughput (tracks/min).

use std::path::{Path, PathBuf};
use std::time::Instant;

use lyra_analysis::{analyze, AnalyzeOptions};

const EXTS: &[&str] = &[
    "flac", "wav", "wave", "aif", "aiff", "mp3", "m4a", "aac", "ogg", "opus",
];

fn collect(root: &Path, out: &mut Vec<PathBuf>, limit: usize) {
    if out.len() >= limit {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.path());
    for e in entries {
        if out.len() >= limit {
            return;
        }
        let p = e.path();
        if p.is_dir() {
            collect(&p, out, limit);
        } else if p
            .extension()
            .and_then(|x| x.to_str())
            .map(|x| EXTS.contains(&x.to_ascii_lowercase().as_str()))
            .unwrap_or(false)
        {
            out.push(p);
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let dir = args.first().cloned().unwrap_or_else(|| ".".into());
    let n: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(200);
    let full = args.get(2).map(|s| s == "full").unwrap_or(false);

    let mut files = Vec::new();
    collect(Path::new(&dir), &mut files, n);
    if files.is_empty() {
        eprintln!("no audio files under {dir}");
        std::process::exit(1);
    }
    let opts = if full {
        AnalyzeOptions::full()
    } else {
        AnalyzeOptions::fast()
    };

    let mut times: Vec<u64> = Vec::new();
    let mut ok = 0usize;
    let mut audio_secs = 0.0f64;
    let t0 = Instant::now();
    for f in &files {
        match analyze(f, opts, None) {
            Ok(a) => {
                times.push(a.analysis_ms);
                audio_secs += a.analyzed_seconds;
                ok += 1;
            }
            Err(e) => eprintln!("skip {}: {e}", f.display()),
        }
    }
    let elapsed = t0.elapsed().as_secs_f64();
    times.sort_unstable();
    let sum: u64 = times.iter().sum();
    let avg = if !times.is_empty() {
        sum as f64 / times.len() as f64
    } else {
        0.0
    };
    let p50 = times.get(times.len() / 2).copied().unwrap_or(0);
    let p99 = times.get(times.len() * 99 / 100).copied().unwrap_or(0);
    let max = times.last().copied().unwrap_or(0);

    println!("pass: {}", if full { "full-track" } else { "fast 30 s" });
    println!("files analyzed: {ok}/{}", files.len());
    println!("total audio analyzed: {audio_secs:.0} s");
    println!("per-track ms: avg {avg:.0}  p50 {p50}  p99 {p99}  max {max}");
    println!("wall time: {elapsed:.1} s");
    println!("throughput: {:.0} tracks/min", ok as f64 / elapsed * 60.0);
    println!(
        "realtime factor: {:.0}x (audio-seconds analyzed per wall-second)",
        audio_secs / elapsed
    );
}
