//! Opt-in underrun diagnostics (branch `diag/underrun`, task diag-underrun-001).
//!
//! Enabled only when the environment variable `LYRA_DIAG` names a CSV path; when
//! unset the whole facility is a single relaxed atomic load plus a branch, so the
//! real-time feeder loop pays essentially nothing (no allocation, no formatting, no
//! syscalls) in normal builds — the diagnosis must not perturb the thing it measures.
//!
//! # Design (RT rules, PLAN §5)
//! Producers — the MMCSS "Pro Audio" feeder thread **and** the (non-RT) decode
//! worker thread — only ever push a fixed-size [`Rec`] into a **preallocated,
//! lock-free bounded MPSC queue** (a Vyukov ring). `push` is wait-free bounded: a
//! relaxed load, one CAS on the enqueue cursor, a `Copy` write into an owned cell,
//! and a release store — no allocation, no locks, no I/O. On a full ring it drops
//! the record and bumps a counter rather than blocking the render thread.
//! A single **non-RT writer thread** drains the queue and formats CSV to the file.
//! Thus nothing on the RT path ever allocates, locks, or does I/O (the task's
//! explicit constraint: "preallocated ring, drained by a non-RT thread").
//!
//! # What is recorded
//! * `OPEN` — device period (ms), buffer frames, bytes/frame.
//! * `START` — `IAudioClient::Start()` returned.
//! * `ITER` — one feeder iteration: ring level (bytes), available device frames,
//!   frames pulled, bytes actually from the ring, raw underrun flag, grace-suppressed
//!   flag, grace remaining, current flush-ack generation, and the engine **intent**
//!   (playing / paused / stopped / opening / transition) the worker last published.
//! * `FIRST_PUSH` — first feeder iteration that pulled real (non-silence) bytes.
//! * `FLUSH_ACK` — the feeder serviced a flush generation (drained the ring).
//! * `FLUSH_REQ` — the owner (worker) requested a flush generation.
//! * `PRIME_START` / `PRIME_END` — the worker's synchronous ring prime window.
//! * `PROBE_START` / `PROBE_END` — a synchronous `lyra_output::probe` on the worker
//!   (the DSD load path runs two; this times each — task H4).
//! * `LOAD_START` / `LOAD_END` — the worker's track-load span.
//! * `INTENT` — the worker published a new engine intent.

use std::cell::UnsafeCell;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, Instant};

// --- record kinds ----------------------------------------------------------

/// Device opened: `a` = period ms, `b` = buffer frames, `frames` = bytes/frame.
pub const OPEN: u16 = 1;
/// `IAudioClient::Start()` returned.
pub const START: u16 = 2;
/// One feeder render-loop iteration (the per-period record).
pub const ITER: u16 = 3;
/// First feeder iteration that pulled real bytes from the ring.
pub const FIRST_PUSH: u16 = 4;
/// Owner requested a flush generation (`a` = generation).
pub const FLUSH_REQ: u16 = 5;
/// Feeder serviced a flush generation (`a` = generation).
pub const FLUSH_ACK: u16 = 6;
/// Worker synchronous ring-prime started (`a` = target frames).
pub const PRIME_START: u16 = 7;
/// Worker synchronous ring-prime finished (`a` = buffered-ahead frames, `b` = produced).
pub const PRIME_END: u16 = 8;
/// A synchronous `lyra_output::probe` started (`a` = probe ordinal within the load).
pub const PROBE_START: u16 = 9;
/// A synchronous `lyra_output::probe` finished (`a` = probe ordinal).
pub const PROBE_END: u16 = 10;
/// Worker track-load started (`a` = 1 when DSD, else 0).
pub const LOAD_START: u16 = 11;
/// Worker track-load finished.
pub const LOAD_END: u16 = 12;
/// Worker published a new engine intent (`intent` field carries it).
pub const INTENT: u16 = 13;

// --- engine intent codes (published by the worker, read by the feeder) -----

/// Unknown / not yet set.
pub const INTENT_NONE: u8 = 0;
/// Steady playback.
pub const INTENT_PLAYING: u8 = 1;
/// Paused (device open, ring draining, no refill).
pub const INTENT_PAUSED: u8 = 2;
/// Stopped (device open, ring flushed, no refill).
pub const INTENT_STOPPED: u8 = 3;
/// A device open / track load is in progress.
pub const INTENT_OPENING: u8 = 4;
/// A seek / skip / spec-change transition is in progress.
pub const INTENT_TRANSITION: u8 = 5;

/// A fixed-size diagnostic record. `Copy` so the producer never allocates.
#[derive(Clone, Copy)]
pub struct Rec {
    pub t_us: u64,
    pub kind: u16,
    pub intent: u8,
    pub underrun: u8,
    pub suppressed: u8,
    pub ring_bytes: u64,
    pub avail: u32,
    pub frames: u32,
    pub from_ring: u32,
    pub grace: u32,
    pub a: u64,
    pub b: u64,
}

impl Rec {
    const fn zeroed() -> Self {
        Rec {
            t_us: 0,
            kind: 0,
            intent: 0,
            underrun: 0,
            suppressed: 0,
            ring_bytes: 0,
            avail: 0,
            frames: 0,
            from_ring: 0,
            grace: 0,
            a: 0,
            b: 0,
        }
    }
}

// --- lock-free bounded MPSC ring (Vyukov) ----------------------------------

struct Cell {
    seq: AtomicUsize,
    rec: UnsafeCell<Rec>,
}

/// Bounded multi-producer / single-consumer queue. Capacity is a power of two.
struct Queue {
    buf: Box<[Cell]>,
    mask: usize,
    enqueue: AtomicUsize,
    dequeue: AtomicUsize,
    dropped: AtomicU64,
}

// SAFETY: access to each `rec` cell is published/acquired through `seq`, so only one
// thread ever touches a given cell's data at a time (the standard Vyukov invariant).
unsafe impl Sync for Queue {}
unsafe impl Send for Queue {}

impl Queue {
    fn with_capacity(cap_pow2: usize) -> Self {
        assert!(cap_pow2.is_power_of_two());
        let mut v = Vec::with_capacity(cap_pow2);
        for i in 0..cap_pow2 {
            v.push(Cell {
                seq: AtomicUsize::new(i),
                rec: UnsafeCell::new(Rec::zeroed()),
            });
        }
        Queue {
            buf: v.into_boxed_slice(),
            mask: cap_pow2 - 1,
            enqueue: AtomicUsize::new(0),
            dequeue: AtomicUsize::new(0),
            dropped: AtomicU64::new(0),
        }
    }

    /// Push one record. Wait-free bounded; drops (and counts) on a full ring.
    /// Legal on the RT feeder thread: no allocation, no locks, no syscalls.
    fn push(&self, rec: Rec) {
        let mut pos = self.enqueue.load(Ordering::Relaxed);
        loop {
            let cell = &self.buf[pos & self.mask];
            let seq = cell.seq.load(Ordering::Acquire);
            let diff = seq as isize - pos as isize;
            if diff == 0 {
                match self.enqueue.compare_exchange_weak(
                    pos,
                    pos + 1,
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                ) {
                    Ok(_) => {
                        // SAFETY: we own this cell until we publish `seq`.
                        unsafe { *cell.rec.get() = rec };
                        cell.seq.store(pos + 1, Ordering::Release);
                        return;
                    }
                    Err(p) => pos = p,
                }
            } else if diff < 0 {
                // Ring full: drop rather than block the render thread.
                self.dropped.fetch_add(1, Ordering::Relaxed);
                return;
            } else {
                pos = self.enqueue.load(Ordering::Relaxed);
            }
        }
    }

    /// Pop one record (single consumer only — the writer thread).
    fn pop(&self) -> Option<Rec> {
        let mut pos = self.dequeue.load(Ordering::Relaxed);
        loop {
            let cell = &self.buf[pos & self.mask];
            let seq = cell.seq.load(Ordering::Acquire);
            let diff = seq as isize - (pos + 1) as isize;
            if diff == 0 {
                match self.dequeue.compare_exchange_weak(
                    pos,
                    pos + 1,
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                ) {
                    Ok(_) => {
                        // SAFETY: we own this cell until we publish `seq`.
                        let rec = unsafe { *cell.rec.get() };
                        cell.seq.store(pos + self.mask + 1, Ordering::Release);
                        return Some(rec);
                    }
                    Err(p) => pos = p,
                }
            } else if diff < 0 {
                return None; // empty
            } else {
                pos = self.dequeue.load(Ordering::Relaxed);
            }
        }
    }
}

// --- global recorder -------------------------------------------------------

struct Diag {
    start: Instant,
    queue: Queue,
    intent: AtomicU8,
}

static ENABLED: AtomicBool = AtomicBool::new(false);
static DIAG: OnceLock<Option<Diag>> = OnceLock::new();

/// Lazily initialise from `LYRA_DIAG`. Safe to call from any thread; the heavy
/// setup (ring allocation, writer thread) happens once. Call it from a non-RT
/// path (`setup_stream`, `Engine::new`) before the RT loop runs so the one-time
/// allocation never lands on the feeder thread.
fn diag() -> Option<&'static Diag> {
    DIAG.get_or_init(|| match std::env::var("LYRA_DIAG") {
        Ok(path) if !path.is_empty() => {
            let d = Diag {
                start: Instant::now(),
                queue: Queue::with_capacity(1 << 17), // 131072 records (~10 MB)
                intent: AtomicU8::new(INTENT_NONE),
            };
            spawn_writer(&path);
            ENABLED.store(true, Ordering::Release);
            Some(d)
        }
        _ => None,
    })
    .as_ref()
}

/// Force initialisation (idempotent). Call once from a non-RT path.
pub fn init() {
    let _ = diag();
}

/// `true` when diagnostics are active (one relaxed load; the hot-path gate).
#[inline]
pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// Publish the engine intent so subsequent feeder `ITER` records are labelled.
/// Cheap; also emits an `INTENT` marker record.
pub fn set_intent(intent: u8) {
    if let Some(d) = diag() {
        d.intent.store(intent, Ordering::Relaxed);
        push_rec(d, make(d, INTENT, 0, 0));
    }
}

#[inline]
fn make(d: &Diag, kind: u16, a: u64, b: u64) -> Rec {
    Rec {
        t_us: d.start.elapsed().as_micros() as u64,
        kind,
        intent: d.intent.load(Ordering::Relaxed),
        underrun: 0,
        suppressed: 0,
        ring_bytes: 0,
        avail: 0,
        frames: 0,
        from_ring: 0,
        grace: 0,
        a,
        b,
    }
}

#[inline]
fn push_rec(d: &Diag, rec: Rec) {
    d.queue.push(rec);
}

/// Record a simple event (`OPEN`, `START`, `FLUSH_*`, `PRIME_*`, `PROBE_*`,
/// `LOAD_*`, `FIRST_PUSH`). `a`/`b` carry kind-specific values (see the constants).
pub fn mark(kind: u16, a: u64, b: u64) {
    if !enabled() {
        return;
    }
    if let Some(d) = diag() {
        push_rec(d, make(d, kind, a, b));
    }
}

/// Record one feeder render-loop iteration. Allocation-free and lock-free: this is
/// the only diagnostic call on the MMCSS "Pro Audio" render thread.
#[inline]
#[allow(clippy::too_many_arguments)]
pub fn iter(
    ring_bytes: u64,
    avail: u32,
    frames: u32,
    from_ring: u32,
    underrun: bool,
    suppressed: bool,
    grace: u32,
    flush_ack: u64,
) {
    if !enabled() {
        return;
    }
    if let Some(d) = diag() {
        let mut r = make(d, ITER, flush_ack, 0);
        r.ring_bytes = ring_bytes;
        r.avail = avail;
        r.frames = frames;
        r.from_ring = from_ring;
        r.underrun = u8::from(underrun);
        r.suppressed = u8::from(suppressed);
        r.grace = grace;
        push_rec(d, r);
    }
}

// --- writer thread ---------------------------------------------------------

fn spawn_writer(path: &str) {
    let path = path.to_string();
    thread::Builder::new()
        .name("lyra-diag-writer".into())
        .spawn(move || {
            let file = match File::create(&path) {
                Ok(f) => f,
                Err(e) => {
                    applog::applog!(warn, CRT_OUT, 1, "LYRA_DIAG file cannot be created", P2("path", &path), P2("error", e.to_string()));
                    return;
                }
            };
            let mut w = BufWriter::new(file);
            let _ = writeln!(
                w,
                "t_us,kind,intent,ring_bytes,avail_fr,frames,from_ring,underrun,suppressed,grace,a,b"
            );
            // Drain forever; the process exit ends it. Flush each batch so the file
            // is complete even if the run is killed by the --max-seconds cap.
            loop {
                let mut wrote = false;
                // The queue is only reachable once DIAG is initialised, which the
                // enabling thread does before spawning us.
                if let Some(d) = DIAG.get().and_then(|o| o.as_ref()) {
                    while let Some(r) = d.queue.pop() {
                        let _ = writeln!(
                            w,
                            "{},{},{},{},{},{},{},{},{},{},{},{}",
                            r.t_us,
                            kind_name(r.kind),
                            intent_name(r.intent),
                            r.ring_bytes,
                            r.avail,
                            r.frames,
                            r.from_ring,
                            r.underrun,
                            r.suppressed,
                            r.grace,
                            r.a,
                            r.b
                        );
                        wrote = true;
                    }
                }
                let _ = w.flush();
                if !wrote {
                    thread::sleep(Duration::from_millis(5));
                }
            }
        })
        .expect("spawn diag writer");
}

fn kind_name(k: u16) -> &'static str {
    match k {
        OPEN => "OPEN",
        START => "START",
        ITER => "ITER",
        FIRST_PUSH => "FIRST_PUSH",
        FLUSH_REQ => "FLUSH_REQ",
        FLUSH_ACK => "FLUSH_ACK",
        PRIME_START => "PRIME_START",
        PRIME_END => "PRIME_END",
        PROBE_START => "PROBE_START",
        PROBE_END => "PROBE_END",
        LOAD_START => "LOAD_START",
        LOAD_END => "LOAD_END",
        INTENT => "INTENT",
        _ => "?",
    }
}

fn intent_name(i: u8) -> &'static str {
    match i {
        INTENT_PLAYING => "playing",
        INTENT_PAUSED => "paused",
        INTENT_STOPPED => "stopped",
        INTENT_OPENING => "opening",
        INTENT_TRANSITION => "transition",
        _ => "none",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queue_fifo_single_thread() {
        let q = Queue::with_capacity(8);
        for i in 0..5 {
            let mut r = Rec::zeroed();
            r.a = i;
            q.push(r);
        }
        for i in 0..5 {
            assert_eq!(q.pop().unwrap().a, i);
        }
        assert!(q.pop().is_none());
        assert_eq!(q.dropped.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn queue_drops_when_full_not_blocks() {
        let q = Queue::with_capacity(4); // 4 slots
        for i in 0..10 {
            let mut r = Rec::zeroed();
            r.a = i;
            q.push(r); // must never block; extras are dropped
        }
        // Exactly the capacity was retained; the rest were dropped (not blocked).
        let mut got = 0;
        while q.pop().is_some() {
            got += 1;
        }
        assert_eq!(got, 4);
        assert_eq!(q.dropped.load(Ordering::Relaxed), 6);
    }

    #[test]
    fn queue_mpsc_concurrent_producers_lose_nothing() {
        use std::sync::Arc;
        let q = Arc::new(Queue::with_capacity(1 << 14));
        let mut hs = Vec::new();
        for p in 0..2u64 {
            let q = Arc::clone(&q);
            hs.push(std::thread::spawn(move || {
                for i in 0..1000u64 {
                    let mut r = Rec::zeroed();
                    r.a = p;
                    r.b = i;
                    q.push(r);
                }
            }));
        }
        for h in hs {
            h.join().unwrap();
        }
        let mut n = 0;
        while q.pop().is_some() {
            n += 1;
        }
        // Ring is far larger than 2000 records, so nothing is dropped.
        assert_eq!(q.dropped.load(Ordering::Relaxed), 0);
        assert_eq!(n, 2000);
    }

    #[test]
    fn kind_and_intent_names_cover_all_codes() {
        let pairs = [
            (OPEN, "OPEN"),
            (START, "START"),
            (ITER, "ITER"),
            (FIRST_PUSH, "FIRST_PUSH"),
            (FLUSH_REQ, "FLUSH_REQ"),
            (FLUSH_ACK, "FLUSH_ACK"),
            (PRIME_START, "PRIME_START"),
            (PRIME_END, "PRIME_END"),
            (PROBE_START, "PROBE_START"),
            (PROBE_END, "PROBE_END"),
            (LOAD_START, "LOAD_START"),
            (LOAD_END, "LOAD_END"),
            (INTENT, "INTENT"),
            (999, "?"),
        ];
        for (code, name) in pairs {
            assert_eq!(kind_name(code), name);
        }
        assert_eq!(intent_name(INTENT_NONE), "none");
        assert_eq!(intent_name(INTENT_PLAYING), "playing");
        assert_eq!(intent_name(INTENT_PAUSED), "paused");
        assert_eq!(intent_name(INTENT_STOPPED), "stopped");
        assert_eq!(intent_name(INTENT_OPENING), "opening");
        assert_eq!(intent_name(INTENT_TRANSITION), "transition");
        assert_eq!(intent_name(250), "none");
    }

    #[test]
    fn diag_writer_emits_csv_rows_when_env_is_set() {
        let path = std::env::temp_dir().join(format!("lyra_diag_test_{}.csv", std::process::id()));
        let _ = std::fs::remove_file(&path);
        std::env::set_var("LYRA_DIAG", &path);
        init();
        assert!(enabled(), "LYRA_DIAG should enable diagnostics");
        set_intent(INTENT_PLAYING);
        mark(OPEN, 10, 480);
        iter(256, 480, 240, 128, true, false, 3, 7);

        let deadline = Instant::now() + Duration::from_secs(2);
        let mut content = String::new();
        while Instant::now() < deadline {
            if let Ok(s) = std::fs::read_to_string(&path) {
                if s.contains(",ITER,playing,256,480,240,128,1,0,3,7,0") {
                    content = s;
                    break;
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
        std::env::remove_var("LYRA_DIAG");
        let _ = std::fs::remove_file(&path);
        assert!(content.starts_with(
            "t_us,kind,intent,ring_bytes,avail_fr,frames,from_ring,underrun,suppressed,grace,a,b"
        ));
        assert!(
            content.contains(",INTENT,playing,0,0,0,0,0,0,0,0,0"),
            "got:\n{content}"
        );
        assert!(
            content.contains(",OPEN,playing,0,0,0,0,0,0,0,10,480"),
            "got:\n{content}"
        );
        assert!(
            content.contains(",ITER,playing,256,480,240,128,1,0,3,7,0"),
            "got:\n{content}"
        );
    }
}
