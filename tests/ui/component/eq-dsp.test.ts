// ADR-018 — the shared EQ maths (src/eq-dsp.ts) and the AutoEQ parser
// (src/eq-presets.ts). These mirror the Rust `lyra-eq` crate, so the curve the UI
// draws equals what the engine applies; the magnitude assertions match the Rust
// unit tests (peak gain at centre within 0.1 dB, shelves reach their gain).
import { describe, it, expect } from "vitest";
import {
  designBiquad,
  magnitudeDb,
  configMagnitudeDb,
  cascadePeakGainDb,
  autoHeadroomDb,
  flatConfig,
  GRAPHIC_FREQS,
  type EqConfig,
} from "../../../src/eq-dsp";
import { parseParametricEq, BUILTIN_PRESETS } from "../../../src/eq-presets";

const FS = 48000;

describe("eq-dsp magnitude maths (mirrors lyra-eq)", () => {
  it("a peaking filter's gain at its centre equals its dB", () => {
    for (const [f, g, q] of [
      [1000, 6, 1],
      [100, -4, 2],
      [8000, 10, 0.7],
    ] as const) {
      const c = designBiquad("peak", f, g, q, FS);
      expect(Math.abs(magnitudeDb(c, f, FS) - g)).toBeLessThan(0.1);
    }
  });

  it("a peak is flat far from its centre", () => {
    const c = designBiquad("peak", 1000, 9, 2, FS);
    expect(Math.abs(magnitudeDb(c, 20, FS))).toBeLessThan(0.3);
    expect(Math.abs(magnitudeDb(c, 20000, FS))).toBeLessThan(0.3);
  });

  it("shelves reach their gain in-band and are flat out-of-band", () => {
    const ls = designBiquad("lowShelf", 200, 6, 0.7, FS);
    expect(Math.abs(magnitudeDb(ls, 20, FS) - 6)).toBeLessThan(0.5);
    expect(Math.abs(magnitudeDb(ls, 20000, FS))).toBeLessThan(0.5);
    const hs = designBiquad("highShelf", 5000, -5, 0.7, FS);
    expect(Math.abs(magnitudeDb(hs, 20000, FS) + 5)).toBeLessThan(0.5);
    expect(Math.abs(magnitudeDb(hs, 50, FS))).toBeLessThan(0.5);
  });

  it("a graphic band config sums to the band gain at the band centre", () => {
    const cfg: EqConfig = { ...flatConfig(), enabled: true };
    cfg.graphicGainsDb[5] = 6; // 1 kHz
    expect(Math.abs(configMagnitudeDb(cfg, GRAPHIC_FREQS[5]) - 6)).toBeLessThan(0.1);
  });

  it("auto-headroom equals the negative of the cascade peak boost", () => {
    const cfg: EqConfig = { ...flatConfig(), enabled: true, autoHeadroom: true };
    cfg.graphicGainsDb[0] = 8;
    cfg.graphicGainsDb[9] = 6;
    const peak = cascadePeakGainDb(cfg);
    expect(peak).toBeGreaterThan(5);
    expect(Math.abs(autoHeadroomDb(cfg) + peak)).toBeLessThan(1e-6);
  });
});

describe("presets + AutoEQ parser", () => {
  it("has the five built-in presets with ten bands each", () => {
    expect(BUILTIN_PRESETS.map((p) => p.id)).toEqual(["flat", "bass", "vocal", "classical", "latenight"]);
    for (const p of BUILTIN_PRESETS) expect(p.gains).toHaveLength(10);
  });

  it("parses an AutoEQ ParametricEq.txt into preamp + filters", () => {
    const text = [
      "Preamp: -6.4 dB",
      "Filter 1: ON PK Fc 105 Hz Gain 2.0 dB Q 0.70",
      "Filter 2: ON LSC Fc 105 Hz Gain 3.5 dB Q 0.70",
      "Filter 3: ON HSC Fc 10000 Hz Gain -1.0 dB Q 0.70",
      "Filter 4: OFF PK Fc 2000 Hz Gain 1.0 dB Q 1.00",
    ].join("\n");
    const r = parseParametricEq(text);
    expect(r).not.toBeNull();
    expect(r!.preampDb).toBeCloseTo(-6.4, 3);
    expect(r!.filters).toHaveLength(4);
    expect(r!.filters[0]).toMatchObject({ kind: "peak", freq: 105, gainDb: 2, q: 0.7, enabled: true });
    expect(r!.filters[1].kind).toBe("lowShelf");
    expect(r!.filters[2].kind).toBe("highShelf");
    expect(r!.filters[3].enabled).toBe(false);
  });

  it("returns null for text with no parseable filters", () => {
    expect(parseParametricEq("not an eq file\njust words")).toBeNull();
  });
});
