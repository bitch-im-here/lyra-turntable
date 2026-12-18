// Shared EQ maths for the UI, mirroring `crates/lyra-eq` (RBJ audio-EQ cookbook).
//
// The engine computes the exact same biquad magnitude response in Rust
// (`BiquadCoeffs::design` + `magnitude_db`), so the curve drawn here equals what is
// heard. Keep the two in sync: any coefficient change must be made in both places.
//
// This module is pure (no React, no Tauri) so it can be unit-tested directly.

export type FilterType = "peak" | "lowShelf" | "highShelf" | "lowPass" | "highPass";

export type EqFilter = {
  kind: FilterType;
  freq: number; // Hz
  gainDb: number;
  q: number;
  enabled: boolean;
};

export type EqMode = "graphic" | "parametric";

export type EqConfig = {
  enabled: boolean;
  mode: EqMode;
  graphicGainsDb: number[]; // 10 values
  graphicQ: number;
  filters: EqFilter[];
  preampDb: number;
  autoHeadroom: boolean;
  preset: string;
};

// The ten ISO-octave graphic-EQ centre frequencies (Hz) — matches Rust GRAPHIC_FREQS.
export const GRAPHIC_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const GRAPHIC_BANDS = 10;
export const DEFAULT_GRAPHIC_Q = 1.41;
export const MAX_BAND_DB = 12;
// Sample rate the curve is drawn at (filters below Nyquist look all but identical
// across 44.1/48/96, so a fixed display rate keeps the curve stable track to track).
export const DISPLAY_FS = 48000;

export type Biquad = { b0: number; b1: number; b2: number; a1: number; a2: number };

const IDENTITY: Biquad = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };

/** Design one RBJ-cookbook biquad (normalised so a0 = 1). Mirrors Rust. */
export function designBiquad(kind: FilterType, freq: number, gainDb: number, q: number, fs: number): Biquad {
  if (!(fs > 0)) return IDENTITY;
  const nyq = fs * 0.5;
  const f0 = Math.min(Math.max(freq, 1), nyq * 0.999);
  const qq = Math.max(q, 1e-4);
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * f0) / fs;
  const cw = Math.cos(w0);
  const sw = Math.sin(w0);
  const alpha = sw / (2 * qq);

  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  switch (kind) {
    case "peak":
      b0 = 1 + alpha * A;
      b1 = -2 * cw;
      b2 = 1 - alpha * A;
      a0 = 1 + alpha / A;
      a1 = -2 * cw;
      a2 = 1 - alpha / A;
      break;
    case "lowShelf": {
      const s = 2 * Math.sqrt(A) * alpha;
      b0 = A * (A + 1 - (A - 1) * cw + s);
      b1 = 2 * A * (A - 1 - (A + 1) * cw);
      b2 = A * (A + 1 - (A - 1) * cw - s);
      a0 = A + 1 + (A - 1) * cw + s;
      a1 = -2 * (A - 1 + (A + 1) * cw);
      a2 = A + 1 + (A - 1) * cw - s;
      break;
    }
    case "highShelf": {
      const s = 2 * Math.sqrt(A) * alpha;
      b0 = A * (A + 1 + (A - 1) * cw + s);
      b1 = -2 * A * (A - 1 + (A + 1) * cw);
      b2 = A * (A + 1 + (A - 1) * cw - s);
      a0 = A + 1 - (A - 1) * cw + s;
      a1 = 2 * (A - 1 - (A + 1) * cw);
      a2 = A + 1 - (A - 1) * cw - s;
      break;
    }
    case "lowPass": {
      const b = 1 - cw;
      b0 = b / 2;
      b1 = b;
      b2 = b / 2;
      a0 = 1 + alpha;
      a1 = -2 * cw;
      a2 = 1 - alpha;
      break;
    }
    case "highPass": {
      const b = 1 + cw;
      b0 = b / 2;
      b1 = -b;
      b2 = b / 2;
      a0 = 1 + alpha;
      a1 = -2 * cw;
      a2 = 1 - alpha;
      break;
    }
  }
  if (Math.abs(a0) < 1e-12) return IDENTITY;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/** Magnitude response in dB at `freq` (Hz) for a biquad. Mirrors Rust. */
export function magnitudeDb(c: Biquad, freq: number, fs: number): number {
  const w = (2 * Math.PI * freq) / fs;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  const numRe = c.b0 + c.b1 * cw + c.b2 * c2;
  const numIm = -(c.b1 * sw + c.b2 * s2);
  const denRe = 1 + c.a1 * cw + c.a2 * c2;
  const denIm = -(c.a1 * sw + c.a2 * s2);
  const num = Math.hypot(numRe, numIm);
  const den = Math.hypot(denRe, denIm);
  if (den < 1e-30) return 200;
  const mag = num / den;
  return mag < 1e-10 ? -200 : 20 * Math.log10(mag);
}

/** The active biquad stages for a config (graphic or parametric). */
export function activeStages(cfg: EqConfig, fs: number): Biquad[] {
  if (cfg.mode === "graphic") {
    const out: Biquad[] = [];
    for (let i = 0; i < GRAPHIC_BANDS; i++) {
      const g = cfg.graphicGainsDb[i] ?? 0;
      if (Math.abs(g) > 1e-9) out.push(designBiquad("peak", GRAPHIC_FREQS[i], g, cfg.graphicQ, fs));
    }
    return out;
  }
  return cfg.filters
    .filter((f) => f.enabled && (f.kind === "lowPass" || f.kind === "highPass" || Math.abs(f.gainDb) > 1e-9))
    .map((f) => designBiquad(f.kind, f.freq, f.gainDb, f.q, fs));
}

/** Total EQ magnitude response in dB at `freq` — the sum of every active stage. */
export function configMagnitudeDb(cfg: EqConfig, freq: number, fs = DISPLAY_FS): number {
  return activeStages(cfg, fs).reduce((sum, c) => sum + magnitudeDb(c, freq, fs), 0);
}

/** The cascade's peak magnitude gain in dB over the audio band (headroom meter). */
export function cascadePeakGainDb(cfg: EqConfig, fs = DISPLAY_FS): number {
  const stages = activeStages(cfg, fs);
  if (stages.length === 0) return 0;
  const nyq = fs * 0.5;
  const fLo = Math.min(20, nyq * 0.1);
  const fHi = Math.max(nyq * 0.99, fLo * 1.001);
  let peak = -Infinity;
  const points = 400;
  for (let i = 0; i < points; i++) {
    const t = i / (points - 1);
    const f = fLo * Math.pow(fHi / fLo, t);
    const sum = stages.reduce((s, c) => s + magnitudeDb(c, f, fs), 0);
    if (sum > peak) peak = sum;
  }
  return peak;
}

/** The auto-headroom attenuation (dB, ≤ 0) applied for a config (0 if off/none). */
export function autoHeadroomDb(cfg: EqConfig): number {
  if (!cfg.autoHeadroom) return 0;
  const peak = cascadePeakGainDb(cfg);
  return peak > 0 ? -peak : 0;
}

/** A flat, disabled config (matches the Rust/Tauri default). */
export function flatConfig(): EqConfig {
  return {
    enabled: false,
    mode: "graphic",
    graphicGainsDb: new Array(GRAPHIC_BANDS).fill(0),
    graphicQ: DEFAULT_GRAPHIC_Q,
    filters: [],
    preampDb: 0,
    autoHeadroom: true,
    preset: "flat",
  };
}
