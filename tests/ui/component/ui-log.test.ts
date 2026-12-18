import { describe, it, expect, vi, beforeEach } from "vitest";

const invoke = vi.fn((..._a: unknown[]) => Promise.resolve());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const w = window as unknown as Record<string, unknown>;

describe("uiLog", () => {
  beforeEach(() => {
    invoke.mockClear();
    vi.resetModules(); // `inTauri` is read when the module loads
  });

  it("does nothing outside Tauri and never throws", async () => {
    const saved = w.__TAURI_INTERNALS__;
    delete w.__TAURI_INTERNALS__;
    const { uiLog } = await import("../../../src/uiLog");
    expect(() => uiLog("error", "x", { a: 1 })).not.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    if (saved !== undefined) w.__TAURI_INTERNALS__ = saved;
  });

  it("sends level, event and detail to ui_log inside Tauri, and survives a rejected call", async () => {
    w.__TAURI_INTERNALS__ = {};
    invoke.mockImplementationOnce(() => Promise.reject(new Error("boom")));
    const { uiLog } = await import("../../../src/uiLog");
    expect(() => uiLog("warn", "window.fit", { w: 1 })).not.toThrow();
    expect(invoke).toHaveBeenCalledWith("ui_log", { level: "warn", event: "window.fit", detail: { w: 1 } });
  });
});
