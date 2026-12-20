//! Streaming STFT: average spectrum, a downsampled spectrogram matrix, cutoff /
//! bandwidth detection and the lossy brick-wall fingerprint.
//!
//! All spectral measures come from one streaming pass. The signal is downmixed to
//! mono (the mean of the channels) for bandwidth analysis, which is what matters
//! for cutoff/upsampling/lossy detection. Power is accumulated per linear FFT bin
//! for a high-resolution cutoff search, and also aggregated into log-frequency
//! rows/columns for the chart matrices the UI will draw.

use serde::{Deserialize, Serialize};

use crate::fft::Fft;

/// FFT length. 4096 gives ~10.8 Hz bins at 44.1 kHz and ~46.9 Hz at 192 kHz — fine
/// resolution for a cliff search while keeping per-frame cost low.
const FFT_SIZE: usize = 4096;
/// Log-frequency rows in the chart matrices.
const FREQ_ROWS: usize = 128;
/// Target spectrogram columns; time frames are merged down to at most this many.
const MAX_COLS: usize = 240;
/// Lowest frequency shown on the log axis.
const F_LO: f64 = 20.0;

/// The average magnitude spectrum, log-frequency binned, in dB relative to its peak.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvgSpectrum {
    /// Row centre frequencies (Hz), log-spaced `20 Hz … Nyquist`.
    pub freqs_hz: Vec<f32>,
    /// Average level per row (dB, 0 dB at the spectral peak).
    pub db: Vec<f32>,
}

/// A downsampled time × log-frequency spectrogram (dB), for the spectrogram chart.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spectrogram {
    /// Column centre times (seconds).
    pub times_sec: Vec<f32>,
    /// Row centre frequencies (Hz), log-spaced (same grid as [`AvgSpectrum`]).
    pub freqs_hz: Vec<f32>,
    /// Row-major `[col][row]` levels in dB (0 dB at the global spectral peak).
    pub db: Vec<Vec<f32>>,
    /// Minimum dB in the matrix (for colour scaling).
    pub db_min: f32,
    /// Maximum dB in the matrix (always ≈ 0).
    pub db_max: f32,
}

/// The lossy brick-wall fingerprint.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LossyFingerprint {
    /// Whether a steep brick-wall well below Nyquist was found.
    pub detected: bool,
    /// The cliff frequency (Hz), if detected.
    pub shelf_hz: Option<f64>,
    /// Best-guess origin from the cliff frequency (`"mp3"`, `"aac/mp3"`, …).
    pub kind: Option<String>,
    /// 0..1 strength of the fingerprint (steepness × how far below Nyquist).
    pub score: f64,
}

/// The full spectral result handed to the verdict stage and the UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpectralResult {
    /// Average magnitude spectrum (chart + verdict input).
    pub avg_spectrum: AvgSpectrum,
    /// Downsampled spectrogram matrix (chart input).
    pub spectrogram: Spectrogram,
    /// Highest frequency with real content (Hz); `≈ Nyquist` for full-band audio.
    pub cutoff_hz: f64,
    /// Nyquist of the source (Hz).
    pub nyquist_hz: f64,
    /// 0..1 confidence in the cutoff being a real band limit.
    pub cutoff_confidence: f64,
    /// dB-per-kHz fall just above the cutoff (a brick-wall is steep).
    pub rolloff_db_per_khz: f64,
    /// The lossy fingerprint.
    pub lossy: LossyFingerprint,
    /// Number of STFT frames accumulated (0 if the clip was shorter than one window).
    pub frames: u64,
}

/// A running spectrogram column: summed power per row and the frames merged in.
struct Column {
    sum: Vec<f64>,
    count: u32,
}

/// Streaming STFT accumulator.
pub struct Spectral {
    rate: u32,
    fft: Fft,
    re: Vec<f64>,
    im: Vec<f64>,
    carry: Vec<f64>,
    /// Summed power per linear FFT bin (`0..=FFT_SIZE/2`).
    bin_power: Vec<f64>,
    /// Max-hold power per linear FFT bin (the loudest each bin ever reaches). Used
    /// for cutoff/bandwidth, which must reflect the brightest frames, not the mean
    /// (a quiet intro would otherwise read a far-too-low cutoff).
    bin_peak: Vec<f64>,
    frames: u64,
    /// For each linear bin, the log-row it maps to (precomputed).
    row_of_bin: Vec<usize>,
    row_freqs: Vec<f32>,
    columns: Vec<Column>,
    frames_per_col: u32,
    cur: Column,
    hop: usize,
}

impl Spectral {
    /// Create an accumulator for a `rate`-Hz mono-downmixed stream.
    #[must_use]
    pub fn new(rate: u32) -> Self {
        let fft = Fft::new(FFT_SIZE);
        let nyq = rate as f64 / 2.0;
        let nbins = FFT_SIZE / 2 + 1;
        // Log-spaced row edges from F_LO to Nyquist.
        let f_hi = nyq.max(F_LO * 2.0);
        let row_freqs: Vec<f32> = (0..FREQ_ROWS)
            .map(|r| {
                let t = (r as f64 + 0.5) / FREQ_ROWS as f64;
                (F_LO * (f_hi / F_LO).powf(t)) as f32
            })
            .collect();
        // Map each FFT bin to the nearest log row.
        let row_of_bin: Vec<usize> = (0..nbins)
            .map(|b| {
                let f = b as f64 * rate as f64 / FFT_SIZE as f64;
                if f <= F_LO {
                    0
                } else {
                    let t = (f / F_LO).ln() / (f_hi / F_LO).ln();
                    ((t * FREQ_ROWS as f64).floor() as isize).clamp(0, FREQ_ROWS as isize - 1)
                        as usize
                }
            })
            .collect();
        Self {
            rate,
            fft,
            re: vec![0.0; FFT_SIZE],
            im: vec![0.0; FFT_SIZE],
            carry: Vec::with_capacity(FFT_SIZE * 2),
            bin_power: vec![0.0; nbins],
            bin_peak: vec![0.0; nbins],
            frames: 0,
            row_of_bin,
            row_freqs,
            columns: Vec::new(),
            frames_per_col: 1,
            cur: Column {
                sum: vec![0.0; FREQ_ROWS],
                count: 0,
            },
            hop: FFT_SIZE / 2,
        }
    }

    /// Feed one decoded block (per-channel `f64`). Channels are averaged to mono.
    pub fn push(&mut self, chans: &[Vec<f64>]) {
        let n = chans.first().map_or(0, Vec::len);
        let nch = chans.len().max(1) as f64;
        for i in 0..n {
            let mut s = 0.0;
            for c in chans {
                s += c[i];
            }
            self.carry.push(s / nch);
        }
        self.drain();
    }

    /// Process every complete window currently buffered, advancing by `hop`.
    fn drain(&mut self) {
        while self.carry.len() >= FFT_SIZE {
            let frame: Vec<f64> = self.carry[..FFT_SIZE].to_vec();
            self.process_window(&frame);
            self.carry.drain(..self.hop);
        }
    }

    /// Flush a trailing partial window (zero-padded) so very short clips still yield
    /// at least one frame. Call once at end of stream.
    pub fn finish_tail(&mut self) {
        if self.frames == 0 && !self.carry.is_empty() {
            let mut frame = self.carry.clone();
            frame.resize(FFT_SIZE, 0.0);
            self.process_window(&frame);
        }
        if self.cur.count > 0 {
            let col = std::mem::replace(
                &mut self.cur,
                Column {
                    sum: vec![0.0; FREQ_ROWS],
                    count: 0,
                },
            );
            self.columns.push(col);
        }
    }

    fn process_window(&mut self, frame: &[f64]) {
        self.fft.forward_windowed(frame, &mut self.re, &mut self.im);
        let nbins = self.bin_power.len();
        // Per-row power for this frame's spectrogram column.
        let mut row = vec![0.0f64; FREQ_ROWS];
        let mut row_cnt = vec![0u32; FREQ_ROWS];
        for b in 0..nbins {
            let p = self.re[b] * self.re[b] + self.im[b] * self.im[b];
            self.bin_power[b] += p;
            if p > self.bin_peak[b] {
                self.bin_peak[b] = p;
            }
            let r = self.row_of_bin[b];
            row[r] += p;
            row_cnt[r] += 1;
        }
        for r in 0..FREQ_ROWS {
            if row_cnt[r] > 0 {
                self.cur.sum[r] += row[r] / row_cnt[r] as f64;
            }
        }
        self.cur.count += 1;
        self.frames += 1;
        if self.cur.count >= self.frames_per_col {
            let col = std::mem::replace(
                &mut self.cur,
                Column {
                    sum: vec![0.0; FREQ_ROWS],
                    count: 0,
                },
            );
            self.columns.push(col);
            if self.columns.len() >= MAX_COLS * 2 {
                self.merge_columns();
            }
        }
    }

    /// Halve the column count by merging adjacent pairs (keeps memory bounded for a
    /// full-track pass of unknown length).
    fn merge_columns(&mut self) {
        let old = std::mem::take(&mut self.columns);
        let mut merged = Vec::with_capacity(old.len() / 2 + 1);
        let mut it = old.into_iter();
        while let Some(mut a) = it.next() {
            if let Some(b) = it.next() {
                for r in 0..FREQ_ROWS {
                    a.sum[r] += b.sum[r];
                }
                a.count += b.count;
            }
            merged.push(a);
        }
        self.columns = merged;
        self.frames_per_col *= 2;
    }

    /// Finalise all spectral measures. Call after [`Spectral::finish_tail`].
    #[must_use]
    pub fn finish(&self) -> SpectralResult {
        let nyq = self.rate as f64 / 2.0;
        let frames = self.frames.max(1);

        // --- Average spectrum (linear bins), mean power per bin ---
        let avg: Vec<f64> = self.bin_power.iter().map(|&p| p / frames as f64).collect();

        // --- Cutoff / bandwidth from the max-hold spectrum (brightest frames) ---
        let peak_hold = self.bin_peak.iter().cloned().fold(1e-30f64, f64::max);
        let peak_db: Vec<f64> = self
            .bin_peak
            .iter()
            .map(|&p| 10.0 * (p / peak_hold).max(1e-12).log10())
            .collect();
        let (cutoff_hz, rolloff, confidence, body_db) = detect_cutoff(&peak_db, self.rate, nyq);

        // --- Lossy fingerprint ---
        let lossy = fingerprint(cutoff_hz, rolloff, nyq, body_db);

        // --- Log-binned average spectrum for the chart ---
        let avg_rows = self.log_rows_from_bins(&avg);
        let row_peak = avg_rows.iter().cloned().fold(1e-30f64, f64::max);
        let avg_db: Vec<f32> = avg_rows
            .iter()
            .map(|&p| (10.0 * (p / row_peak).max(1e-12).log10()) as f32)
            .collect();

        // --- Spectrogram matrix ---
        let spectrogram = self.build_spectrogram(row_peak);

        SpectralResult {
            avg_spectrum: AvgSpectrum {
                freqs_hz: self.row_freqs.clone(),
                db: avg_db,
            },
            spectrogram,
            cutoff_hz,
            nyquist_hz: nyq,
            cutoff_confidence: confidence,
            rolloff_db_per_khz: rolloff,
            lossy,
            frames: self.frames,
        }
    }

    /// Collapse linear-bin values into the `FREQ_ROWS` log rows (mean per row).
    fn log_rows_from_bins(&self, vals: &[f64]) -> Vec<f64> {
        let mut rows = vec![0.0f64; FREQ_ROWS];
        let mut cnt = vec![0u32; FREQ_ROWS];
        for (b, &v) in vals.iter().enumerate() {
            let r = self.row_of_bin[b];
            rows[r] += v;
            cnt[r] += 1;
        }
        for r in 0..FREQ_ROWS {
            if cnt[r] > 0 {
                rows[r] /= cnt[r] as f64;
            }
        }
        // At low frequencies the log rows are denser than the linear FFT bins, so some
        // rows get NO bin (cnt == 0) and would stay at 0 power → −120 dB in the chart,
        // showing as isolated downward spikes (review-2 #2). Fill those gaps by linear
        // interpolation between the nearest filled rows (and clamp the ends) so the
        // displayed curve is continuous.
        let filled: Vec<usize> = (0..FREQ_ROWS).filter(|&r| cnt[r] > 0).collect();
        if !filled.is_empty() {
            let (first, last) = (filled[0], filled[filled.len() - 1]);
            for r in 0..first {
                rows[r] = rows[first];
            }
            for r in (last + 1)..FREQ_ROWS {
                rows[r] = rows[last];
            }
            for w in filled.windows(2) {
                let (lo, hi) = (w[0], w[1]);
                if hi > lo + 1 {
                    let (vlo, vhi) = (rows[lo], rows[hi]);
                    for (k, row) in rows.iter_mut().enumerate().take(hi).skip(lo + 1) {
                        let t = (k - lo) as f64 / (hi - lo) as f64;
                        *row = vlo + (vhi - vlo) * t;
                    }
                }
            }
        }
        rows
    }

    fn build_spectrogram(&self, row_peak: f64) -> Spectrogram {
        let cols = &self.columns;
        let frame_dt = self.hop as f64 / self.rate as f64;
        let mut db: Vec<Vec<f32>> = Vec::with_capacity(cols.len());
        let mut times = Vec::with_capacity(cols.len());
        let mut acc_frames = 0u64;
        let mut dbmin = f32::INFINITY;
        for col in cols {
            let c = col.count.max(1) as f64;
            let mut v = Vec::with_capacity(FREQ_ROWS);
            for &s in &col.sum {
                let p = s / c;
                let d = (10.0 * (p / row_peak).max(1e-12).log10()) as f32;
                dbmin = dbmin.min(d);
                v.push(d);
            }
            db.push(v);
            let mid = acc_frames as f64 + col.count as f64 / 2.0;
            times.push((mid * frame_dt) as f32);
            acc_frames += col.count as u64;
        }
        if !dbmin.is_finite() {
            dbmin = -120.0;
        }
        Spectrogram {
            times_sec: times,
            freqs_hz: self.row_freqs.clone(),
            db,
            db_min: dbmin,
            db_max: 0.0,
        }
    }
}

/// Classify a lossy origin from the cliff frequency.
fn fingerprint(
    cutoff_hz: f64,
    rolloff_db_per_khz: f64,
    nyq: f64,
    body_db: f64,
) -> LossyFingerprint {
    // A lossy brick-wall sits clearly below Nyquist at a codec-typical frequency
    // (≤ ~20.7 kHz) with a real cliff. `body_db` guards against silent clips.
    let _ = body_db; // (reserved: a future silent-clip guard)
    let steep = rolloff_db_per_khz >= 4.0;
    let below_nyq = cutoff_hz < nyq * 0.985;
    // A lossy brick-wall sits at a codec-typical frequency (≤ ~21.6 kHz); real
    // content above that lives only in genuine hi-res, not behind a lossy codec.
    let codec_band = (12_000.0..=21_600.0).contains(&cutoff_hz);
    let detected = steep && below_nyq && codec_band;
    let kind = if detected {
        Some(
            match cutoff_hz {
                c if c < 16_500.0 => "mp3 (low/mid bitrate)",
                c if c < 18_500.0 => "aac/mp3 (~192 kbps)",
                c if c < 19_800.0 => "aac/mp3 (~256 kbps)",
                _ => "mp3 (~320 kbps)",
            }
            .to_string(),
        )
    } else {
        None
    };
    // Score: how steep and how far below Nyquist.
    let steep_s = (rolloff_db_per_khz / 40.0).clamp(0.0, 1.0);
    let below_s = ((nyq - cutoff_hz) / nyq).clamp(0.0, 1.0);
    let score = if detected {
        (0.5 * steep_s + 0.5 * below_s).clamp(0.0, 1.0)
    } else {
        0.0
    };
    LossyFingerprint {
        detected,
        shelf_hz: if detected { Some(cutoff_hz) } else { None },
        kind,
        score,
    }
}

/// Smooth a dB curve with a centred moving average of half-width `h` bins.
fn smooth(db: &[f64], h: usize) -> Vec<f64> {
    let n = db.len();
    let mut out = vec![0.0; n];
    for (i, o) in out.iter_mut().enumerate() {
        let lo = i.saturating_sub(h);
        let hi = (i + h + 1).min(n);
        *o = db[lo..hi].iter().sum::<f64>() / (hi - lo) as f64;
    }
    out
}

/// Median of a slice (returns `-120` for an empty slice).
fn median(vals: &[f64]) -> f64 {
    if vals.is_empty() {
        return -120.0;
    }
    let mut v = vals.to_vec();
    v.sort_by(f64::total_cmp);
    v[v.len() / 2]
}

/// Detect the content band edge with a **local before/after cliff** test.
///
/// Returns `(cutoff_hz, rolloff_db_per_khz, confidence, body_db)`. For each
/// candidate edge `fc` we compare the median level just below (`[fc−W, fc]`) with
/// the median just above (`[fc, fc+W]`); a band limit shows a sustained local drop.
/// The cutoff is the *highest* `fc` whose drop exceeds `CLIFF`; if none does, the
/// signal is full-band and the cutoff is the Nyquist. This local test is robust to
/// a single dominant bass bin skewing a global, peak-relative threshold (the bug
/// that let high-bitrate transcodes read as full-band, FIX-LOG 2026-12-13).
fn detect_cutoff(lin_db: &[f64], rate: u32, nyq: f64) -> (f64, f64, f64, f64) {
    const STEP_DB: f64 = 10.0; // sharp local fall over STEP_W that marks a brick-wall
    const CLIFF: f64 = 10.0; // the whole region above must sit this far below the plateau
    const STEP_W: f64 = 1_000.0; // Hz window for the local step
    const W: f64 = 2_000.0; // Hz window for the plateau below the knee
    let nbins = lin_db.len();
    let bin_hz = rate as f64 / FFT_SIZE as f64;
    let sm = smooth(lin_db, 2);
    let bin_of = |hz: f64| ((hz / bin_hz).round() as usize).min(nbins - 1);
    let band = |a: f64, b: f64| sm.get(bin_of(a)..=bin_of(b.min(nyq))).unwrap_or_default();
    let med = |a: f64, b: f64| median(band(a, b));
    let sd = |a: f64, b: f64| {
        let s = band(a, b);
        let m = s.iter().sum::<f64>() / s.len().max(1) as f64;
        (s.iter().map(|v| (v - m) * (v - m)).sum::<f64>() / s.len().max(1) as f64).sqrt()
    };

    let body_db = med(1_000.0, nyq * 0.5);

    // A real band edge needs BOTH a sharp *local* step (so a gradual spectral tilt
    // like pink noise is not mistaken for an edge) AND the whole region above sitting
    // well below the plateau (so a local mid-band dip, which recovers above it, is not
    // mistaken for an edge). Scan from just below Nyquist down; take the highest fc.
    let top_fc = nyq - STEP_W;
    let mut edge_fc = nyq;
    let mut found = false;
    let mut plateau = body_db;
    let mut drop_at = 0.0;
    let step = bin_hz.max(10.0);
    let mut fc = top_fc;
    while fc >= 2_000.0 {
        let pre = med(fc - STEP_W, fc);
        let post_local = med(fc, (fc + STEP_W).min(nyq));
        let post_region = med(fc, nyq);
        // The region above a true edge is a flat, low noise floor — not quieter but
        // still structured signal. Require low spread above (rejects a sparse-music
        // false edge). Skip the flatness gate very near Nyquist (too few bins above).
        let flat_above = fc > nyq - 1.5 * STEP_W || sd(fc + STEP_W * 0.5, nyq) <= 7.0;
        if pre - post_local >= STEP_DB && pre - post_region >= CLIFF && flat_above {
            edge_fc = fc;
            plateau = med((fc - W).max(F_LO), fc); // body just below the knee
            drop_at = pre - post_region;
            found = true;
            break;
        }
        fc -= step;
    }

    let cutoff_hz = if !found {
        nyq
    } else {
        // Refine to the −6 dB edge: walk down from the knee until back near the plateau.
        let mut b = bin_of(edge_fc);
        let target = plateau - 6.0;
        while b > bin_of(2_000.0) && sm[b] < target {
            b -= 1;
        }
        (b as f64 * bin_hz).min(nyq)
    };

    let rolloff = if found {
        (drop_at / (STEP_W / 1_000.0)).max(0.0)
    } else {
        0.0
    };
    let full_band = !found || cutoff_hz >= nyq * 0.97;
    let confidence = if full_band {
        0.85
    } else {
        (0.45 + drop_at / 30.0).clamp(0.0, 0.95)
    };
    (cutoff_hz, rolloff, confidence, body_db)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::PI;

    fn run(signal: &[f64], rate: u32) -> SpectralResult {
        let mut s = Spectral::new(rate);
        // Feed as one mono "channel".
        for chunk in signal.chunks(8192) {
            s.push(&[chunk.to_vec()]);
        }
        s.finish_tail();
        s.finish()
    }

    /// White noise band-limited to `fc` by summing many sinusoids below `fc`.
    fn band_limited_noise(rate: u32, secs: f64, fc: f64) -> Vec<f64> {
        let n = (rate as f64 * secs) as usize;
        let mut x = vec![0.0; n];
        // Deterministic pseudo-random partials up to fc.
        let mut seed = 0x1234_5678u64;
        let mut rng = || {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 33) as f64 / (1u64 << 31) as f64
        };
        let partials = 160;
        for _ in 0..partials {
            let f = rng() * fc;
            let ph = rng() * 2.0 * PI;
            let a = 0.5 / (partials as f64).sqrt();
            for (i, xi) in x.iter_mut().enumerate() {
                *xi += a * (2.0 * PI * f * i as f64 / rate as f64 + ph).sin();
            }
        }
        x
    }

    /// Dense white noise (flat spectrum to Nyquist) ⇒ genuinely full-band.
    fn white_noise(rate: u32, secs: f64) -> Vec<f64> {
        let n = (rate as f64 * secs) as usize;
        let mut seed = 0xDEAD_BEEFu64;
        (0..n)
            .map(|_| {
                seed = seed
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                ((seed >> 40) as f64 / (1u64 << 23) as f64 - 1.0) * 0.3
            })
            .collect()
    }

    #[test]
    fn full_band_44k_reads_near_nyquist() {
        let x = white_noise(44_100, 1.5);
        let r = run(&x, 44_100);
        assert!(
            r.cutoff_hz > 21_000.0,
            "cutoff {} should be near Nyquist",
            r.cutoff_hz
        );
        assert!(
            !r.lossy.detected,
            "full-band should not fingerprint as lossy"
        );
    }

    #[test]
    fn brickwall_16k_detected_as_lossy() {
        let x = band_limited_noise(44_100, 1.5, 16_000.0);
        let r = run(&x, 44_100);
        assert!(
            r.cutoff_hz > 14_000.0 && r.cutoff_hz < 18_500.0,
            "cutoff {} near 16k",
            r.cutoff_hz
        );
        assert!(
            r.lossy.detected,
            "steep 16k wall should fingerprint as lossy"
        );
    }

    #[test]
    fn upsampled_22k_in_96k_file_is_band_limited() {
        // Content only to ~21.5 kHz but the file Nyquist is 48 kHz.
        let x = band_limited_noise(96_000, 1.5, 21_500.0);
        let r = run(&x, 96_000);
        assert!(
            r.cutoff_hz < 30_000.0,
            "cutoff {} well below 48k Nyquist",
            r.cutoff_hz
        );
        assert!(r.cutoff_hz > 18_000.0, "cutoff {} near 22k", r.cutoff_hz);
    }

    #[test]
    fn genuine_hires_96k_reads_high_cutoff() {
        let x = band_limited_noise(96_000, 1.5, 44_000.0);
        let r = run(&x, 96_000);
        assert!(
            r.cutoff_hz > 36_000.0,
            "cutoff {} should be high for genuine hi-res",
            r.cutoff_hz
        );
    }

    #[test]
    fn low_passed_6k_lossless_measures_low_cutoff_not_lossy() {
        // A 44.1 kHz lossless signal low-passed to ~6 kHz (review-2 #2 repro): the cutoff
        // reads well below Nyquist and it is NOT fingerprinted as a lossy brick-wall (its
        // edge is below the 12 kHz codec band), so verdict::classify sends it to the
        // inconclusive "band-limited" branch rather than "genuine / full-bandwidth".
        let x = band_limited_noise(44_100, 1.5, 6_000.0);
        let r = run(&x, 44_100);
        assert!(
            r.cutoff_hz < 9_000.0,
            "cutoff {} should be low (~6k)",
            r.cutoff_hz
        );
        assert!(
            !r.lossy.detected,
            "a 6k edge is below the lossy codec band — not a lossy fingerprint"
        );
    }
}

#[cfg(test)]
mod fingerprint_tests {
    use super::{fingerprint, median};

    #[test]
    fn codec_band_cutoffs_map_to_bitrate_labels() {
        let kind = |c: f64| fingerprint(c, 30.0, 22_050.0, -40.0).kind;
        assert_eq!(kind(16_000.0).as_deref(), Some("mp3 (low/mid bitrate)"));
        assert_eq!(kind(18_000.0).as_deref(), Some("aac/mp3 (~192 kbps)"));
        assert_eq!(kind(19_000.0).as_deref(), Some("aac/mp3 (~256 kbps)"));
        assert_eq!(kind(20_500.0).as_deref(), Some("mp3 (~320 kbps)"));
        // A gentle slope, or an edge at Nyquist, is not a lossy cliff.
        let gentle = fingerprint(19_000.0, 1.0, 22_050.0, -40.0);
        assert!(!gentle.detected && gentle.kind.is_none() && gentle.score == 0.0);
        assert!(!fingerprint(22_000.0, 30.0, 22_050.0, -40.0).detected);
        assert_eq!(median(&[]), -120.0);
        assert_eq!(median(&[3.0, 1.0, 2.0]), 2.0);
    }
}
