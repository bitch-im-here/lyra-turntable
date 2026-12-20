// Equalizer presets (custom preset persistence) and the less-travelled branches of the
// shared EQ maths: every filter type's response, the degenerate-design guards and the
// headroom switch. Numeric assertions follow the RBJ cookbook.
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  designBiquad,
  magnitudeDb,
  configMagnitudeDb,
  cascadePeakGainDb,
  autoHeadroomDb,
  flatConfig,
  parseParametricEq,
  type EqConfig,
} from "../../../src/features/equalizer";
import { presetById, loadCustomPresets, saveCustomPreset, applyAutoEq } from "../../../src/features/equalizer/eqPresets";

const FS = 48000;

beforeEach(() => {
  localStorage.clear();
});

describe("custom EQ presets (localStorage)", () => {
  it("saveCustomPreset persists the label and gains and returns a custom: id", () => {
    const gains = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const p = saveCustomPreset("My Rock", gains);
    expect(p.id.startsWith("custom:my-rock:")).toBe(true);
    expect(p.label).toBe("My Rock");
    expect(p.gains).toEqual(gains);
    expect(loadCustomPresets()).toEqual([p]);
    expect(JSON.parse(localStorage.getItem("tt.eqPresets")!)).toEqual([p]);
  });

  it("saving the same name overwrites the old preset instead of duplicating it", () => {
    saveCustomPreset("Warm", [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    saveCustomPreset("Other", [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    saveCustomPreset("Warm", [2, 2, 2, 2, 2, 2, 2, 2, 2, 2]);
    const all = loadCustomPresets();
    expect(all.map((p) => p.label)).toEqual(["Other", "Warm"]);
    expect(all.find((p) => p.label === "Warm")!.gains[0]).toBe(2);
  });

  it("truncates gains to the ten graphic bands and copies the array", () => {
    const gains = new Array(14).fill(3);
    const p = saveCustomPreset("Long", gains);
    expect(p.gains).toHaveLength(10);
    gains[0] = 99;
    expect(loadCustomPresets()[0].gains[0]).toBe(3);
  });

  it("presets survive a module reload (read back from localStorage)", async () => {
    const saved = saveCustomPreset("Survivor", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    vi.resetModules();
    const fresh = await import("../../../src/features/equalizer/eqPresets");
    expect(fresh.loadCustomPresets()).toEqual([saved]);
  });

  it("returns [] when storage holds something that is not an array", () => {
    localStorage.setItem("tt.eqPresets", JSON.stringify({ not: "an array" }));
    expect(loadCustomPresets()).toEqual([]);
    localStorage.setItem("tt.eqPresets", "{broken json");
    expect(loadCustomPresets()).toEqual([]);
  });

  it("presetById finds built-ins and returns undefined for unknown ids", () => {
    expect(presetById("bass")!.gains[0]).toBe(6);
    expect(presetById("custom:nope")).toBeUndefined();
  });

  it("applyAutoEq switches to parametric with the parsed preamp and filters", () => {
    const r = parseParametricEq("Preamp: -3.5 dB\nFilter 1: ON LSC Fc 80 Hz Gain 4.0 dB Q 0.70")!;
    const next = applyAutoEq({ ...flatConfig(), mode: "graphic" }, r);
    expect(next.mode).toBe("parametric");
    expect(next.preset).toBe("autoeq");
    expect(next.preampDb).toBe(-3.5);
    expect(next.filters).toEqual([{ kind: "lowShelf", enabled: true, freq: 80, gainDb: 4, q: 0.7 }]);
  });
});

describe("eqDsp filter types and guards", () => {
  it("low-pass is ~unity (0 dB) well below cutoff and -3 dB-ish at cutoff for Q=0.707", () => {
    const c = designBiquad("lowPass", 1000, 0, Math.SQRT1_2, FS);
    expect(magnitudeDb(c, 50, FS)).toBeCloseTo(0, 1);
    expect(magnitudeDb(c, 1000, FS)).toBeCloseTo(-3.01, 1);
    expect(magnitudeDb(c, 10000, FS)).toBeLessThan(-30);
  });

  it("high-pass is ~unity far above cutoff, -3 dB-ish at cutoff and rejects lows", () => {
    const c = designBiquad("highPass", 1000, 0, Math.SQRT1_2, FS);
    expect(magnitudeDb(c, 10000, FS)).toBeCloseTo(0, 1);
    expect(magnitudeDb(c, 1000, FS)).toBeCloseTo(-3.01, 1);
    expect(magnitudeDb(c, 50, FS)).toBeLessThan(-30);
  });

  it("low shelf reaches its gain at DC side and is flat at the top; high shelf is the mirror", () => {
    const lo = designBiquad("lowShelf", 200, 6, 0.707, FS);
    expect(magnitudeDb(lo, 20, FS)).toBeCloseTo(6, 0);
    expect(magnitudeDb(lo, 15000, FS)).toBeCloseTo(0, 0);
    const hi = designBiquad("highShelf", 5000, -6, 0.707, FS);
    expect(magnitudeDb(hi, 20000, FS)).toBeCloseTo(-6, 0);
    expect(magnitudeDb(hi, 100, FS)).toBeCloseTo(0, 0);
  });

  it("a non-positive sample rate designs an identity filter (0 dB everywhere)", () => {
    const c = designBiquad("peak", 1000, 12, 1, 0);
    expect(c).toEqual({ b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 });
    expect(magnitudeDb(c, 1000, FS)).toBeCloseTo(0, 9);
  });

  it("a numerically degenerate design (a0 ~ 0) falls back to identity", () => {
    const c = designBiquad("lowShelf", 1, -1000, 1, 1e9);
    expect(c).toEqual({ b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 });
  });

  it("magnitudeDb reports +200 dB at a pole on the unit circle", () => {
    // 1 - 2z^-1 + z^-2 has a double zero (pole in H) at DC.
    expect(magnitudeDb({ b0: 1, b1: 0, b2: 0, a1: -2, a2: 1 }, 0, FS)).toBe(200);
  });

  it("magnitudeDb floors a zero-output response at -200 dB", () => {
    expect(magnitudeDb({ b0: 0, b1: 0, b2: 0, a1: 0, a2: 0 }, 1000, FS)).toBe(-200);
  });

  it("parametric low/high-pass stages are active even with 0 dB gain; disabled ones are not", () => {
    const cfg: EqConfig = {
      ...flatConfig(),
      mode: "parametric",
      filters: [
        { kind: "highPass", freq: 1000, gainDb: 0, q: 0.707, enabled: true },
        { kind: "peak", freq: 1000, gainDb: 0, q: 1, enabled: true },
      ],
    };
    expect(configMagnitudeDb(cfg, 50)).toBeLessThan(-20);
    const off: EqConfig = { ...cfg, filters: cfg.filters.map((f) => ({ ...f, enabled: false })) };
    expect(configMagnitudeDb(off, 50)).toBe(0);
  });

  it("autoHeadroomDb is 0 when auto headroom is off, and -peak when on", () => {
    const boosted: EqConfig = { ...flatConfig(), graphicGainsDb: [0, 0, 0, 0, 0, 6, 0, 0, 0, 0] };
    const peak = cascadePeakGainDb({ ...boosted, autoHeadroom: true });
    expect(peak).toBeGreaterThan(5.5);
    expect(autoHeadroomDb({ ...boosted, autoHeadroom: false })).toBe(0);
    expect(autoHeadroomDb({ ...boosted, autoHeadroom: true })).toBeCloseTo(-peak, 9);
  });

  it("autoHeadroomDb is 0 for a cut-only (negative-gain) config", () => {
    const cut: EqConfig = { ...flatConfig(), graphicGainsDb: [-6, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
    expect(autoHeadroomDb(cut)).toBe(0);
  });
});
