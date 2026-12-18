import { describe, expect, it } from "vitest";
import {
  DEFAULT_WIN_H,
  DEFAULT_WIN_W,
  LAYOUT,
  computeDynamicWindowSize,
  stageSize,
  windowWidthForHeight,
} from "../../../src/app/windowSizing";

const FULL = stageSize({ right: true });

describe("computeDynamicWindowSize", () => {
  it("leaves ~200px vertical clearance top and bottom on 1920×1080 @ 100%", () => {
    const s = computeDynamicWindowSize({ workWidth: 1920, workHeight: 1032, scaleFactor: 1 });
    expect(s.height).toBeGreaterThanOrEqual(610);
    expect(s.height).toBeLessThanOrEqual(650);
    // ~200px top + ~200px bottom inside the 1032px work area
    expect(1032 - s.height).toBeCloseTo(400, -1);
    const scale = (s.height - LAYOUT.titlebar) / FULL.h;
    expect(s.width).toBe(Math.round((FULL.w + LAYOUT.pad * 2) * scale));
  });

  it("shrinks cleanly with ~200 physical px clearance on HiDPI 1920×1200 @ 150%", () => {
    // 1920x1200 @ 1.5 -> ~1280x752 logical work area
    const s = computeDynamicWindowSize({ workWidth: 1920, workHeight: 1128, scaleFactor: 1.5 });
    const physHeight = s.height * 1.5;
    expect(physHeight).toBeLessThan(820);
    expect(1128 - physHeight).toBeGreaterThanOrEqual(360);
    expect(s.height).toBeLessThan(DEFAULT_WIN_H);
  });

  it("scales up proportionally on large 2560×1440 / 4K monitors instead of staying tiny", () => {
    const qhd = computeDynamicWindowSize({ workWidth: 2560, workHeight: 1392, scaleFactor: 1 });
    expect(qhd.height).toBeGreaterThan(900);
    expect(qhd.width).toBeGreaterThan(1150);
    expect(1392 - qhd.height).toBeGreaterThanOrEqual(400);

    const uhd = computeDynamicWindowSize({ workWidth: 3840, workHeight: 2088, scaleFactor: 1.5 });
    expect(uhd.height).toBeGreaterThan(900);
    expect(uhd.width).toBeGreaterThan(1150);
  });

  it("scales width and outer padding strictly proportionally at any height", () => {
    const sm = computeDynamicWindowSize({ workWidth: 1600, workHeight: 900, scaleFactor: 1 });
    const lg = computeDynamicWindowSize({ workWidth: 2560, workHeight: 1440, scaleFactor: 1 });
    const scaleSm = (sm.height - LAYOUT.titlebar) / FULL.h;
    const scaleLg = (lg.height - LAYOUT.titlebar) / FULL.h;
    expect(Math.abs(sm.width / scaleSm - lg.width / scaleLg)).toBeLessThan(1.5);
  });

  it("respects narrow portrait monitors without horizontal overflow", () => {
    const portrait = computeDynamicWindowSize({ workWidth: 720, workHeight: 1200, scaleFactor: 1 });
    expect(portrait.width).toBeLessThanOrEqual(Math.floor(720 * 0.88));
    expect(portrait.height).toBeGreaterThan(400);
  });

  it("falls back to default size when monitor dimensions are unavailable", () => {
    expect(computeDynamicWindowSize({ workWidth: 0, workHeight: 0, scaleFactor: 1 })).toEqual({
      width: DEFAULT_WIN_W,
      height: DEFAULT_WIN_H,
    });
  });

  it("shrinks collapsed solo-deck width tightly while keeping height constant", () => {
    const openW = windowWidthForHeight(600, true);
    const closedW = windowWidthForHeight(600, false);
    expect(closedW).toBeLessThan(openW - 250);
    expect(closedW).toBeGreaterThan(400);
    const closedMon = computeDynamicWindowSize({ workWidth: 1920, workHeight: 1032, scaleFactor: 1 }, false);
    expect(closedMon.width).toBeLessThan(computeDynamicWindowSize({ workWidth: 1920, workHeight: 1032, scaleFactor: 1 }, true).width);
  });
});
