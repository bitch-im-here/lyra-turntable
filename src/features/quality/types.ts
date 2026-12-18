// TypeScript mirror of the Rust `Analysis` (crates/lyra-analysis, serde camelCase)
// returned by the `quality_analyze_track` / `quality_scan_library` commands
// (src-tauri/src/quality.rs). Kept field-for-field so the quality UI binds the
// real analyzer output. Everything here is read-only on the audio files.

export type AvgSpectrum = { freqsHz: number[]; db: number[] };
export type Spectrogram = { timesSec: number[]; freqsHz: number[]; db: number[][]; dbMin: number; dbMax: number };
export type LossyFingerprint = { detected: boolean; shelfHz: number | null; kind: string | null; score: number };

// The verdict label strings the Rust `Verdict` serializes to.
export type Verdict = "genuine" | "upsampled" | "bitPadded" | "lossyTranscode" | "unknown";

export type Analysis = {
  path: string;
  fileSize: number;
  mtime: number;
  codec: string;
  containerExt: string;
  sampleRate: number;
  channels: number;
  declaredBits: number;
  effectiveBits: number | null;
  durationSeconds: number;
  analyzedSeconds: number;
  fullTrack: boolean;
  spectrogram: Spectrogram;
  avgSpectrum: AvgSpectrum;
  cutoffHz: number;
  cutoffConfidence: number;
  nyquistHz: number;
  rolloffDbPerKhz: number;
  lossy: LossyFingerprint;
  dr: number | null;
  integratedLufs: number | null;
  truePeakDbtp: number;
  samplePeakDbfs: number;
  clippedSamples: number;
  verdict: string;
  verdictConfidence: number;
  reason: string;
  analysisMs: number;
};

// One progress tick from a library scan (`quality://progress`), mirroring the
// Rust `ScanProgress`.
export type ScanProgress = {
  done: number;
  total: number;
  path: string;
  verdict: string;
  finished: boolean;
  cancelled: boolean;
};

// Verdict display metadata: full label, compact tag (for the playlist-row pill, which
// must stay on one line), and the palette slot used by the donut, chips, rulers and the
// playlist pill. Colours match the app's warm palette (same as the Library legend).
export const VERDICTS: { key: Verdict; label: string; tag: string; color: string }[] = [
  { key: "genuine", label: "Verified lossless", tag: "Lossless", color: "#2f6b3a" },
  { key: "upsampled", label: "Upsampled", tag: "Upsampled", color: "#9c6a1e" },
  { key: "lossyTranscode", label: "Lossy transcode", tag: "Lossy", color: "#9c2f22" },
  { key: "bitPadded", label: "Bit-padded", tag: "Bit-padded", color: "#b08400" },
  { key: "unknown", label: "Inconclusive", tag: "Inconclusive", color: "#8a7f72" },
];

export function verdictMeta(v: string): { key: Verdict; label: string; tag: string; color: string } {
  return VERDICTS.find((m) => m.key === v) ?? VERDICTS[VERDICTS.length - 1];
}

/** Format a frequency in Hz as a compact kHz string (e.g. 22050 → "22.1k"). */
export function khz(hz: number): string {
  if (!isFinite(hz) || hz <= 0) return "—";
  const k = hz / 1000;
  return (k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")) + "k";
}
