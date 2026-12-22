//! `lyra-fuzz` — fallback mutation fuzzer for Lyra's untrusted-input parsers.
//!
//! cargo-fuzz/libFuzzer needs nightly + a sanitizer runtime that is not reliable
//! on the MSVC target, so this is the CLAUDE.md-sanctioned fallback: deterministic
//! xorshift mutation of a seed corpus in a tight release-mode loop. Panics are
//! caught with [`std::panic::catch_unwind`]; hangs are caught with a per-iteration
//! watchdog thread (the parse runs on a worker, the main thread waits with a
//! timeout). Any crashing/hanging input is written out as a reproducer.
//!
//! Targets: `dsf`, `dff` (lyra-dsd header + decode), `cue`, `m3u`, `fplite`,
//! `fpl`, `tags` (lyra-library). Each target runs for `--seconds` wall-clock.
//!
//! Usage: `lyra-fuzz --target <t> --seconds <n> --out <dir> [--repo <root>]`
//! No audio device is opened; safe to run unattended in parallel with device tests.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum Target {
    Dsf,
    Dff,
    Cue,
    M3u,
    Fplite,
    Fpl,
    Tags,
}

impl Target {
    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "dsf" => Target::Dsf,
            "dff" => Target::Dff,
            "cue" => Target::Cue,
            "m3u" => Target::M3u,
            "fplite" => Target::Fplite,
            "fpl" => Target::Fpl,
            "tags" => Target::Tags,
            _ => return None,
        })
    }
    fn name(self) -> &'static str {
        match self {
            Target::Dsf => "dsf",
            Target::Dff => "dff",
            Target::Cue => "cue",
            Target::M3u => "m3u",
            Target::Fplite => "fplite",
            Target::Fpl => "fpl",
            Target::Tags => "tags",
        }
    }
    /// A file extension so the parsers that sniff by extension behave naturally.
    fn ext(self) -> &'static str {
        match self {
            Target::Dsf => "dsf",
            Target::Dff => "dff",
            Target::Cue => "cue",
            Target::M3u => "m3u",
            Target::Fplite => "fplite",
            Target::Fpl => "fpl",
            Target::Tags => "flac",
        }
    }
}

/// Last panic message captured by the hook (single parse in flight at a time).
static LAST_PANIC: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn main() {
    // Side mode: `lyra-fuzz canon-prefix <dsf/dff> <maxBytes>` prints the SHA-256 of
    // the decoder's MSB-first-canonical DSD stream over the first <maxBytes> bytes
    // (used by the H-DoP payload proof: DoP carries whole PCM frames, so the final
    // sub-frame remainder of the source is not packed — compare over the carried
    // prefix, not the whole file).
    {
        let a: Vec<String> = std::env::args().collect();
        if a.len() >= 2 && a[1] == "canon-prefix" {
            canon_prefix(&a[2], a[3].parse().expect("maxBytes"));
            return;
        }
    }
    let mut target: Option<Target> = None;
    let mut seconds: u64 = 1800;
    let mut out_dir = PathBuf::from("target/cc-runs/long-tests-001/fuzz");
    let mut repo = PathBuf::from(".");
    let mut timeout_ms: u64 = 10_000;

    let args: Vec<String> = std::env::args().collect();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--target" => {
                i += 1;
                target = Target::parse(&args[i]);
            }
            "--seconds" => {
                i += 1;
                seconds = args[i].parse().expect("seconds");
            }
            "--out" => {
                i += 1;
                out_dir = PathBuf::from(&args[i]);
            }
            "--repo" => {
                i += 1;
                repo = PathBuf::from(&args[i]);
            }
            "--timeout-ms" => {
                i += 1;
                timeout_ms = args[i].parse().expect("timeout-ms");
            }
            other => panic!("unknown arg {other}"),
        }
        i += 1;
    }
    let target = target.expect("--target required");

    // Capture panic messages quietly instead of spamming stderr for every
    // expected-reject input (only genuine panics reach the hook via catch_unwind).
    LAST_PANIC.get_or_init(|| Mutex::new(None));
    std::panic::set_hook(Box::new(|info| {
        let msg = match info.payload().downcast_ref::<&str>() {
            Some(s) => (*s).to_string(),
            None => match info.payload().downcast_ref::<String>() {
                Some(s) => s.clone(),
                None => "<non-string panic>".to_string(),
            },
        };
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_default();
        if let Some(m) = LAST_PANIC.get() {
            *m.lock().unwrap() = Some(format!("{msg}  @ {loc}"));
        }
    }));

    fs::create_dir_all(&out_dir).expect("create out dir");
    let work_path = out_dir.join(format!("_work_{}.{}", target.name(), target.ext()));

    let seeds = load_seeds(target, &repo);
    if seeds.is_empty() {
        eprintln!(
            "[{}] NO SEEDS found — generating synthetic seeds only",
            target.name()
        );
    }
    let seeds = if seeds.is_empty() {
        vec![synth_seed(target)]
    } else {
        seeds
    };
    let total_seed_bytes: usize = seeds.iter().map(|s| s.len()).sum();
    println!(
        "[{}] {} seed(s), {} bytes total, running {}s, hang-timeout {}ms",
        target.name(),
        seeds.len(),
        total_seed_bytes,
        seconds,
        timeout_ms
    );

    let mut rng: u64 = 0x9E37_79B9_7F4A_7C15 ^ (target as u64).wrapping_mul(0x1000_0001);
    let deadline = Instant::now() + Duration::from_secs(seconds);
    let mut iters: u64 = 0;
    let mut crashes: u64 = 0;
    let mut hangs: u64 = 0;
    let mut errors_ok: u64 = 0; // parser returned Err (expected, healthy)
    let start = Instant::now();
    let mut last_report = Instant::now();

    while Instant::now() < deadline {
        iters += 1;
        let base = &seeds[(next(&mut rng) as usize) % seeds.len()];
        let mutated = mutate(base, &mut rng);
        if fs::write(&work_path, &mutated).is_err() {
            continue;
        }

        let wp = work_path.clone();
        let (tx, rx) = mpsc::channel::<ParseOutcome>();
        let handle = thread::Builder::new()
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let _ = tx.send(run_parse(target, &wp));
            })
            .expect("spawn worker");

        match rx.recv_timeout(Duration::from_millis(timeout_ms)) {
            Ok(ParseOutcome::Ok) => {
                let _ = handle.join();
            }
            Ok(ParseOutcome::Err) => {
                errors_ok += 1;
                let _ = handle.join();
            }
            Ok(ParseOutcome::Panic(msg)) => {
                crashes += 1;
                let repro = out_dir.join(format!(
                    "crash-{}-{:03}.{}",
                    target.name(),
                    crashes,
                    target.ext()
                ));
                let _ = fs::write(&repro, &mutated);
                let note = out_dir.join(format!("crash-{}-{:03}.txt", target.name(), crashes));
                let _ = fs::write(
                    &note,
                    format!(
                        "target={}\niter={}\npanic={}\nrepro={}\nbytes={}\n",
                        target.name(),
                        iters,
                        msg,
                        repro.display(),
                        mutated.len()
                    ),
                );
                eprintln!("[{}] CRASH #{crashes} iter={iters}: {msg}", target.name());
                let _ = handle.join();
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                hangs += 1;
                let repro = out_dir.join(format!(
                    "hang-{}-{:03}.{}",
                    target.name(),
                    hangs,
                    target.ext()
                ));
                let _ = fs::write(&repro, &mutated);
                let note = out_dir.join(format!("hang-{}-{:03}.txt", target.name(), hangs));
                let _ = fs::write(
                    &note,
                    format!(
                        "target={}\niter={}\nHANG > {}ms\nrepro={}\nbytes={}\n",
                        target.name(),
                        iters,
                        timeout_ms,
                        repro.display(),
                        mutated.len()
                    ),
                );
                eprintln!(
                    "[{}] HANG #{hangs} iter={iters} (> {timeout_ms}ms) — leaking worker, stopping target",
                    target.name()
                );
                // Cannot safely kill the stuck thread; record and stop this target.
                break;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                // Worker died without sending (should not happen with catch_unwind).
                crashes += 1;
                eprintln!("[{}] worker disconnected iter={iters}", target.name());
            }
        }

        if last_report.elapsed() >= Duration::from_secs(60) {
            let el = start.elapsed().as_secs_f64();
            println!(
                "[{}] {}s: {} iters ({:.0}/s), crashes={}, hangs={}, rejects={}",
                target.name(),
                el as u64,
                iters,
                iters as f64 / el,
                crashes,
                hangs,
                errors_ok
            );
            last_report = Instant::now();
        }
    }

    let _ = fs::remove_file(&work_path);
    let el = start.elapsed().as_secs_f64();
    println!(
        "RESULT target={} iters={} rate={:.0}/s crashes={} hangs={} rejects={} elapsed={:.1}s",
        target.name(),
        iters,
        iters as f64 / el.max(0.001),
        crashes,
        hangs,
        errors_ok,
        el
    );
}

/// Decode a DSF/DFF and print the SHA-256 of its MSB-first canonical DSD bytes,
/// limited to the first `max_bytes` (the DoP-carried prefix). Mirrors
/// `lyra-probe dsd hash`'s canonicalisation exactly.
fn canon_prefix(path: &str, max_bytes: u64) {
    use sha2::{Digest, Sha256};
    let p = Path::new(path);
    let mut dec = lyra_dsd::open(p).expect("open dsd");
    let spec = match dec.spec() {
        lyra_core::StreamSpec::Dsd(s) => s,
        _ => panic!("not dsd"),
    };
    let mut canon = Sha256::new();
    let mut emitted: u64 = 0;
    let mut buf: Vec<u8> = Vec::new();
    'outer: loop {
        buf.clear();
        let frames = dec.read(&mut buf).expect("read");
        if frames == 0 {
            break;
        }
        for &b in &buf {
            if emitted >= max_bytes {
                break 'outer;
            }
            let c = if spec.msb_first { b } else { b.reverse_bits() };
            canon.update([c]);
            emitted += 1;
        }
    }
    println!(
        "{{\"canonPrefixSha256\":\"{}\",\"bytes\":{}}}",
        hex::encode(canon.finalize()),
        emitted
    );
}

enum ParseOutcome {
    Ok,
    Err,
    Panic(String),
}

/// Run one parse under catch_unwind; map panic → captured message.
fn run_parse(target: Target, path: &Path) -> ParseOutcome {
    if let Some(m) = LAST_PANIC.get() {
        *m.lock().unwrap() = None;
    }
    let res = std::panic::catch_unwind(|| parse_once(target, path));
    match res {
        Ok(Ok(())) => ParseOutcome::Ok,
        Ok(Err(())) => ParseOutcome::Err,
        Err(_) => {
            let msg = LAST_PANIC
                .get()
                .and_then(|m| m.lock().unwrap().clone())
                .unwrap_or_else(|| "<panic>".to_string());
            ParseOutcome::Panic(msg)
        }
    }
}

/// Call the real parser for `target`. Returns Err for any *handled* error (that is
/// the healthy path); a panic unwinds and is caught by the caller.
fn parse_once(target: Target, path: &Path) -> Result<(), ()> {
    match target {
        Target::Dsf | Target::Dff => {
            // Header parse + a bounded number of decode reads (exercise the data path).
            match lyra_dsd::probe(path) {
                Ok(_) => {}
                Err(_) => return Err(()),
            }
            match lyra_dsd::open(path) {
                Ok(mut dec) => {
                    let mut buf = Vec::with_capacity(64 * 1024);
                    for _ in 0..64 {
                        buf.clear();
                        match dec.read(&mut buf) {
                            Ok(0) => break,
                            Ok(_) => {}
                            Err(_) => return Err(()),
                        }
                    }
                    Ok(())
                }
                Err(_) => Err(()),
            }
        }
        Target::Cue => match lyra_library::parse_cue(path) {
            Ok(_) => Ok(()),
            Err(_) => Err(()),
        },
        Target::M3u => {
            let mut store = match lyra_library::Playlists::open(Path::new(":memory:")) {
                Ok(s) => s,
                Err(_) => return Err(()),
            };
            match store.import_m3u(path) {
                Ok(_) => Ok(()),
                Err(_) => Err(()),
            }
        }
        Target::Fplite => {
            let mut store = match lyra_library::Playlists::open(Path::new(":memory:")) {
                Ok(s) => s,
                Err(_) => return Err(()),
            };
            match store.import_fplite(path) {
                Ok(_) => Ok(()),
                Err(_) => Err(()),
            }
        }
        Target::Fpl => {
            let mut store = match lyra_library::Playlists::open(Path::new(":memory:")) {
                Ok(s) => s,
                Err(_) => return Err(()),
            };
            match store.import_fpl(path) {
                Ok(_) => Ok(()),
                Err(_) => Err(()),
            }
        }
        Target::Tags => match lyra_library::read_tags(path) {
            Ok(_) => Ok(()),
            Err(_) => Err(()),
        },
    }
}

// --- seeds -----------------------------------------------------------------

const MAX_SEED: usize = 128 * 1024;

fn load_seeds(target: Target, repo: &Path) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let push_file = |p: &Path, out: &mut Vec<Vec<u8>>| {
        if let Ok(mut b) = fs::read(p) {
            if b.len() > MAX_SEED {
                b.truncate(MAX_SEED);
            }
            if !b.is_empty() {
                out.push(b);
            }
        }
    };
    match target {
        Target::Dsf => {
            if let Ok(rd) = fs::read_dir(repo.join("target/corpus-synth/dsf")) {
                for e in rd.flatten() {
                    push_file(&e.path(), &mut out);
                }
            }
        }
        Target::Dff => {
            for p in dff_corpus_paths() {
                push_file(Path::new(&p), &mut out);
            }
        }
        Target::Cue => {
            push_file(
                &repo.join("target/corpus-synth/gapless/gapless_whole.cue"),
                &mut out,
            );
            out.push(synth_seed(Target::Cue));
        }
        Target::M3u => out.push(synth_seed(Target::M3u)),
        Target::Fplite => out.push(synth_seed(Target::Fplite)),
        Target::Fpl => {
            out.push(synth_seed(Target::Fpl));
            // a second, longer blob
            let mut v = synth_seed(Target::Fpl);
            v.extend_from_slice(&[0u8; 256]);
            out.push(v);
        }
        Target::Tags => {
            let dirs = [
                "target/corpus-synth/formats/16-44",
                "target/corpus-synth/formats/24-96",
                "target/corpus-synth/gapless",
                "target/corpus-synth/robustness",
            ];
            for d in dirs {
                if let Ok(rd) = fs::read_dir(repo.join(d)) {
                    for e in rd.flatten() {
                        let p = e.path();
                        if p.extension().map(|x| x != "cue").unwrap_or(false) {
                            push_file(&p, &mut out);
                        }
                    }
                }
            }
        }
    }
    out
}

/// The two DSD64 DFF files in the read-only corpus (used read-only as seeds).
fn dff_corpus_paths() -> Vec<String> {
    vec![
        r"C:\SoulSeek_Music\complete\Gavin Newsom\Ultimate Sound Test @ 192kHz 24bit FLAC + DSD 2.8MHz 1bit DSF\Beethoven Sonate 32 - Maestoso 2L49SACD_tr1_DSD_stereo.dff".to_string(),
        r"C:\SoulSeek_Music\complete\qiman88\Czech Phil Plays STUDIO GHIBLI ____ [2005]\1-01 - 1st movement The Legend of Ashitaka.dff".to_string(),
    ]
}

fn synth_seed(target: Target) -> Vec<u8> {
    match target {
        Target::Cue => b"REM GENRE Test\nPERFORMER \"A\"\nTITLE \"T\"\nFILE \"x.flac\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"One\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 00 00:11:50\n    INDEX 01 00:12:00\n".to_vec(),
        Target::M3u => b"#EXTM3U\n#EXTINF:123,Artist - Title\nx.flac\n#EXTINF:0,Second\n../y.flac\n".to_vec(),
        Target::Fplite => b"file://C:\\music\\a.flac\nfile://C:\\music\\b%20c.flac\n# comment\nfile://C:\\music\\d.flac\n".to_vec(),
        // foobar2000 classic .fpl is undocumented binary; seed with a plausible blob.
        Target::Fpl => {
            let mut v = Vec::new();
            v.extend_from_slice(&[0xE1, 0xA0, 0x9C, 0x91]); // observed-style magic guess
            v.extend_from_slice(&(2u32).to_le_bytes());
            v.extend_from_slice(b"file://C:\\music\\a.flac\0");
            v.extend_from_slice(b"file://C:\\music\\b.flac\0");
            v
        }
        _ => vec![0u8; 64],
    }
}

// --- mutation --------------------------------------------------------------

#[inline]
fn next(rng: &mut u64) -> u64 {
    // xorshift64*
    let mut x = *rng;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    *rng = x;
    x.wrapping_mul(0x2545_F491_4F6C_DD1D)
}

fn mutate(base: &[u8], rng: &mut u64) -> Vec<u8> {
    let mut buf = base.to_vec();
    if buf.is_empty() {
        buf.push(0);
    }
    let ops = 1 + (next(rng) % 8) as usize;
    for _ in 0..ops {
        if buf.is_empty() {
            buf.push((next(rng) & 0xFF) as u8);
            continue;
        }
        match next(rng) % 8 {
            0 => {
                // single bit flip
                let pos = (next(rng) as usize) % buf.len();
                let bit = (next(rng) % 8) as u8;
                buf[pos] ^= 1 << bit;
            }
            1 => {
                // random byte
                let pos = (next(rng) as usize) % buf.len();
                buf[pos] = (next(rng) & 0xFF) as u8;
            }
            2 => {
                // burst overwrite (favour the header region)
                let len = 1 + (next(rng) % 16) as usize;
                let pos = (next(rng) as usize) % buf.len();
                for k in 0..len {
                    if pos + k < buf.len() {
                        buf[pos + k] = (next(rng) & 0xFF) as u8;
                    }
                }
            }
            3 => {
                // truncate
                let newlen = 1 + (next(rng) as usize) % buf.len();
                buf.truncate(newlen);
            }
            4 => {
                // extend with random bytes
                let len = 1 + (next(rng) % 64) as usize;
                for _ in 0..len {
                    buf.push((next(rng) & 0xFF) as u8);
                }
            }
            5 => {
                // zero a region
                let len = 1 + (next(rng) % 32) as usize;
                let pos = (next(rng) as usize) % buf.len();
                for k in 0..len {
                    if pos + k < buf.len() {
                        buf[pos + k] = 0;
                    }
                }
            }
            6 => {
                // 0xFF a region (big lengths / counts)
                let len = 1 + (next(rng) % 32) as usize;
                let pos = (next(rng) as usize) % buf.len();
                for k in 0..len {
                    if pos + k < buf.len() {
                        buf[pos + k] = 0xFF;
                    }
                }
            }
            _ => {
                // insert bytes in the middle
                let pos = (next(rng) as usize) % buf.len();
                let b = (next(rng) & 0xFF) as u8;
                buf.insert(pos, b);
            }
        }
    }
    // keep working inputs small so iterations stay fast and header-focused
    if buf.len() > MAX_SEED {
        buf.truncate(MAX_SEED);
    }
    buf
}
