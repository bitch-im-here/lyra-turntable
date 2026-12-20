//! Validation harness: analyze a labelled set and print a confusion table.
//!
//! Usage:
//!   cargo run -p lyra-analysis --example validate -- <manifest.csv> [extra_file ...]
//!
//! The manifest is `file,expected_verdict` rows relative to the manifest's folder.
//! Extra file paths (absolute, e.g. real corpus files) are analyzed and printed
//! with no scoring. Prints per-file metrics, the confusion matrix and accuracy.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

use lyra_analysis::{analyze, AnalyzeOptions};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("usage: validate <manifest.csv> [extra_file ...]");
        std::process::exit(2);
    }
    let manifest = PathBuf::from(&args[0]);
    let base = manifest.parent().unwrap_or(Path::new(".")).to_path_buf();
    let text = std::fs::read_to_string(&manifest).expect("read manifest");

    let mut rows: Vec<(PathBuf, String)> = Vec::new();
    for (i, line) in text.lines().enumerate() {
        if i == 0 || line.trim().is_empty() {
            continue; // header
        }
        let mut it = line.splitn(2, ',');
        let f = it.next().unwrap_or("").trim();
        let v = it.next().unwrap_or("").trim();
        rows.push((base.join(f), v.to_string()));
    }

    println!(
        "{:<34} {:>7} {:>7} {:>5} {:>6} {:>7} {:>6} {:>5}  {:<14} {:<14}",
        "file", "cut kHz", "nyq kHz", "eff", "DR", "LUFS", "dBTP", "ms", "expected", "detected"
    );
    println!("{}", "-".repeat(150));

    let mut correct = 0usize;
    let mut total = 0usize;
    // confusion[expected][detected] = count
    let mut confusion: BTreeMap<String, BTreeMap<String, usize>> = BTreeMap::new();
    let mut misses: Vec<String> = Vec::new();

    let t0 = Instant::now();
    for (path, expected) in &rows {
        let a = match analyze(path, AnalyzeOptions::full(), None) {
            Ok(a) => a,
            Err(e) => {
                println!("{:<34} ERROR {e}", short(path));
                continue;
            }
        };
        let det = a.verdict.clone();
        total += 1;
        if &det == expected {
            correct += 1;
        } else {
            misses.push(format!(
                "{}: expected {expected}, got {det} — {}",
                short(path),
                a.reason
            ));
        }
        *confusion
            .entry(expected.clone())
            .or_default()
            .entry(det.clone())
            .or_default() += 1;
        print_row(&short(path), &a, expected, &det);
        if std::env::var("LYRA_DUMP").is_ok() {
            let s = &a.avg_spectrum;
            print!("    HF dB:");
            for (f, d) in s.freqs_hz.iter().zip(s.db.iter()) {
                if *f >= 15_000.0 {
                    print!(" {:.1}k={:.0}", f / 1000.0, d);
                }
            }
            println!(" | rolloff={:.1} dB/kHz", a.rolloff_db_per_khz);
        }
    }

    // Extra (unlabelled) files.
    for p in args.iter().skip(1) {
        let path = PathBuf::from(p);
        match analyze(&path, AnalyzeOptions::fast(), None) {
            Ok(a) => {
                let det = a.verdict.clone();
                print_row(&short(&path), &a, "?", &det);
                println!("    reason: {}", a.reason);
            }
            Err(e) => println!("{:<34} ERROR {e}", short(&path)),
        }
    }

    println!("\nElapsed {:.1}s", t0.elapsed().as_secs_f64());
    println!("\nConfusion matrix (rows = expected, cols = detected):");
    let labels = [
        "genuine",
        "upsampled",
        "bitPadded",
        "lossyTranscode",
        "unknown",
    ];
    print!("{:<16}", "");
    for l in labels {
        print!("{l:>15}");
    }
    println!();
    for exp in labels {
        if let Some(row) = confusion.get(exp) {
            print!("{exp:<16}");
            for det in labels {
                print!("{:>15}", row.get(det).copied().unwrap_or(0));
            }
            println!();
        }
    }

    if !misses.is_empty() {
        println!("\nMisses:");
        for m in &misses {
            println!("  - {m}");
        }
    }
    let pct = if total > 0 {
        100.0 * correct as f64 / total as f64
    } else {
        0.0
    };
    println!("\nAccuracy: {correct}/{total} = {pct:.1}%");
}

fn print_row(name: &str, a: &lyra_analysis::Analysis, expected: &str, detected: &str) {
    let eff = a.effective_bits.map_or("-".to_string(), |b| b.to_string());
    let dr = a.dr.map_or("-".to_string(), |d| format!("{d:.1}"));
    let lufs = a
        .integrated_lufs
        .map_or("-".to_string(), |l| format!("{l:.1}"));
    let flag = if expected != "?" && expected != detected {
        " <<<"
    } else {
        ""
    };
    println!(
        "{:<34} {:>7.1} {:>7.1} {:>5} {:>6} {:>7} {:>6.1} {:>5}  {:<14} {:<14}{}",
        name,
        a.cutoff_hz / 1000.0,
        a.nyquist_hz / 1000.0,
        eff,
        dr,
        lufs,
        a.true_peak_dbtp,
        a.analysis_ms,
        expected,
        detected,
        flag
    );
}

fn short(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}
