// ux-008 (Hoai 2026-12-16) — the feature-menu style is no longer a user choice; the app
// always uses the Bottom dock (M2). A legacy `tt.menuStyle` value saved by an older build
// (m1 header bar / m3 side rail) must load with NO error and leave the appearance with just
// the chart styles — the app renders M2 regardless.
import { describe, it, expect, beforeEach } from "vitest";
import { loadAppearance, saveAppearance, DEFAULT_APPEARANCE } from "../../../src/features/settings";

describe("appearance — bottom dock only (ux-008)", () => {
  beforeEach(() => { try { localStorage.clear(); } catch { /* ignore */ } });

  it("has no `menu` field in the defaults", () => {
    expect("menu" in DEFAULT_APPEARANCE).toBe(false);
    expect(DEFAULT_APPEARANCE).toEqual({ trackChart: "a2", libChart: "b1" });
  });

  for (const stored of ["m1", "m3", "m2", "garbage"]) {
    it(`loads with no error when the legacy tt.menuStyle is "${stored}" (renders as M2)`, () => {
      localStorage.setItem("tt.menuStyle", stored);
      let a!: ReturnType<typeof loadAppearance>;
      expect(() => { a = loadAppearance(); }).not.toThrow();
      // The stored menu value is ignored entirely — no `menu` field leaks through.
      expect("menu" in a).toBe(false);
      expect(a.trackChart).toBe("a2");
      expect(a.libChart).toBe("b1");
    });
  }

  it("still persists the chart styles and ignores any menu patch shape", () => {
    saveAppearance({ trackChart: "a3" });
    expect(localStorage.getItem("tt.trackChart")).toBe("a3");
    // Saving never writes the legacy menu key.
    expect(localStorage.getItem("tt.menuStyle")).toBeNull();
    expect(loadAppearance().trackChart).toBe("a3");
  });
});
