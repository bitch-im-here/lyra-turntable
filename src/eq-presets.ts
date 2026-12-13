// Built-in graphic-EQ presets and the AutoEQ `ParametricEq.txt` importer.
//
// AutoEQ profiles are NOT bundled: the AutoEQ code is MIT, but its result files are
// derived from third-party headphone measurements (oratory1990, crinacle, …) with
// mixed, often non-redistributable licences. Per Lyra's privacy/licence rules we
// ship none and let the user import their own `ParametricEq.txt` (AutoEQ's own
// export format), which is parsed here into parametric filters.

import type { EqConfig, EqFilter, FilterType } from "./eq-dsp";
import { GRAPHIC_BANDS } from "./eq-dsp";

export type Preset = { id: string; label: string; gains: number[] };

// Ten-band gains (31 Hz … 16 kHz), in dB. Illustrative, musically sensible curves.
export const BUILTIN_PRESETS: Preset[] = [
  { id: "flat", label: "Flat", gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { id: "bass", label: "Bass boost", gains: [6, 5, 4, 2, 0.5, 0, 0, 0, 0, 0] },
  { id: "vocal", label: "Vocal", gains: [-2, -1.5, -1, 1, 2.5, 3, 2.5, 1, 0, -1] },
  { id: "classical", label: "Classical", gains: [3, 2.5, 1.5, 0, 0, 0, -1, -1.5, 1.5, 2.5] },
  { id: "latenight", label: "Late night", gains: [-6, -5, -3, -1, 1, 2, 1, 0, -2, -4] },
];

export function presetById(id: string): Preset | undefined {
  return BUILTIN_PRESETS.find((p) => p.id === id);
}

// --- custom presets (saved via "Save as…"), persisted in localStorage -----------

const CUSTOM_KEY = "tt.eqPresets";

export function loadCustomPresets(): Preset[] {
  try {
    const raw = localStorage.getItem(CUSTOM_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? (arr as Preset[]) : [];
  } catch {
    return [];
  }
}

export function saveCustomPreset(label: string, gains: number[]): Preset {
  const id = "custom:" + label.toLowerCase().replace(/\s+/g, "-") + ":" + Date.now().toString(36);
  const preset: Preset = { id, label, gains: gains.slice(0, GRAPHIC_BANDS) };
  const all = loadCustomPresets().filter((p) => p.label !== label);
  all.push(preset);
  try {
    localStorage.setItem(CUSTOM_KEY, JSON.stringify(all));
  } catch {
    /* storage unavailable */
  }
  return preset;
}

// --- AutoEQ ParametricEq.txt parser --------------------------------------------

const KIND_MAP: Record<string, FilterType> = {
  PK: "peak",
  LSC: "lowShelf",
  HSC: "highShelf",
  LP: "lowPass",
  LPQ: "lowPass",
  HP: "highPass",
  HPQ: "highPass",
};

export type AutoEqResult = { preampDb: number; filters: EqFilter[] };

/**
 * Parse AutoEQ `ParametricEq.txt` text into a preamp + parametric filters.
 *
 * Example lines:
 *   Preamp: -6.4 dB
 *   Filter 1: ON PK Fc 105 Hz Gain 2.0 dB Q 0.70
 *
 * Unknown filter types and malformed lines are skipped. Returns `null` if nothing
 * parseable was found (so the caller can show "profile not found / unreadable").
 */
export function parseParametricEq(text: string): AutoEqResult | null {
  let preampDb = 0;
  const filters: EqFilter[] = [];
  for (const line of text.split(/\r?\n/)) {
    const pre = line.match(/^\s*Preamp:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
    if (pre) {
      preampDb = parseFloat(pre[1]);
      continue;
    }
    const m = line.match(
      /^\s*Filter\s+\d+:\s*(ON|OFF)\s+([A-Z]+)\s+Fc\s+(-?\d+(?:\.\d+)?)\s*Hz(?:\s+Gain\s+(-?\d+(?:\.\d+)?)\s*dB)?(?:\s+Q\s+(-?\d+(?:\.\d+)?))?/i,
    );
    if (!m) continue;
    const kind = KIND_MAP[m[2].toUpperCase()];
    if (!kind) continue;
    filters.push({
      kind,
      enabled: m[1].toUpperCase() === "ON",
      freq: parseFloat(m[3]),
      gainDb: m[4] != null ? parseFloat(m[4]) : 0,
      q: m[5] != null ? parseFloat(m[5]) : 0.7,
    });
  }
  if (filters.length === 0 && preampDb === 0) return null;
  return { preampDb, filters };
}

/** Apply a parsed AutoEQ result to a config (switches to parametric mode). */
export function applyAutoEq(cfg: EqConfig, result: AutoEqResult): EqConfig {
  return { ...cfg, mode: "parametric", filters: result.filters, preampDb: result.preampDb, preset: "autoeq" };
}
