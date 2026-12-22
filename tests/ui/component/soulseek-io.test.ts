// Task 6 (silver-ui-001): every function of the real Soulseek backend seam sends the
// right Tauri command + arguments and passes results / errors through unchanged.
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => ({
  invoke: vi.fn(async (_cmd: string, _args?: Record<string, unknown>): Promise<unknown> => null),
  listen: vi.fn(async (_ch: string, _cb: (e: { payload: unknown }) => void): Promise<() => void> => () => {}),
  pick: vi.fn(async (_o: Record<string, unknown>): Promise<unknown> => null),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: h.listen }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: h.pick }));

import { realSlskIo } from "../../../src/features/soulseek/io";

beforeEach(() => {
  h.invoke.mockReset().mockResolvedValue(null);
  h.listen.mockReset().mockResolvedValue(() => {});
  h.pick.mockReset().mockResolvedValue(null);
});

describe("realSlskIo command mapping", () => {
  it("status / disable / transfers / imports / libraryRoots / clearFinished call their commands without arguments", async () => {
    h.invoke.mockResolvedValueOnce({ enabled: true });
    await expect(realSlskIo.status()).resolves.toEqual({ enabled: true });
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_status", undefined);

    await realSlskIo.disable();
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_disable", undefined);

    h.invoke.mockResolvedValueOnce({ transfers: [] });
    await expect(realSlskIo.transfers!()).resolves.toEqual({ transfers: [] });
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_transfers", undefined);

    h.invoke.mockResolvedValueOnce([{ path: "p", username: "u", filename: "f" }]);
    await expect(realSlskIo.imports!()).resolves.toHaveLength(1);
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_imports", undefined);

    h.invoke.mockResolvedValueOnce(["C:\\Music"]);
    await expect(realSlskIo.libraryRoots()).resolves.toEqual(["C:\\Music"]);
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_library_roots", undefined);

    h.invoke.mockResolvedValueOnce(3);
    await expect(realSlskIo.clearFinished()).resolves.toBe(3);
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_clear_finished", undefined);
  });

  it("enable passes the config under `cfg` (and undefined when none)", async () => {
    await realSlskIo.enable({ webPort: 5031, downloadsDir: "D:\\dl", shares: ["E:\\m"] });
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_enable", { cfg: { webPort: 5031, downloadsDir: "D:\\dl", shares: ["E:\\m"] } });
    await realSlskIo.enable();
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_enable", { cfg: undefined });
  });

  it("setCredentials sends username and password under their own keys", async () => {
    await realSlskIo.setCredentials("hoai", "pw");
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_set_credentials", { username: "hoai", password: "pw" });
  });

  it("search, setSearchFilters, download, cancel and openFolder map their arguments", async () => {
    h.invoke.mockResolvedValueOnce("s9");
    await expect(realSlskIo.search("bill evans", { formats: ["flac"] })).resolves.toBe("s9");
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_search", { query: "bill evans", filters: { formats: ["flac"] } });

    await realSlskIo.setSearchFilters("s9", { losslessOnly: true });
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_set_search_filters", { id: "s9", filters: { losslessOnly: true } });

    h.invoke.mockResolvedValueOnce(["t1"]);
    await expect(realSlskIo.download("peer", [{ filename: "a.flac", size: 5 }])).resolves.toEqual(["t1"]);
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_download", { user: "peer", files: [{ filename: "a.flac", size: 5 }] });

    await realSlskIo.cancel("t1");
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_cancel", { id: "t1" });

    await realSlskIo.openFolder!("D:\\dl\\a.flac");
    expect(h.invoke).toHaveBeenLastCalledWith("soulseek_open_folder", { path: "D:\\dl\\a.flac" });
  });

  it("a rejected command propagates to the caller (the UI decides how to show it)", async () => {
    h.invoke.mockRejectedValueOnce("slskd not running");
    await expect(realSlskIo.search("x")).rejects.toBe("slskd not running");
    h.invoke.mockRejectedValueOnce(new Error("denied"));
    await expect(realSlskIo.setCredentials("u", "p")).rejects.toThrow("denied");
  });
});

describe("realSlskIo.listen / pickFolder", () => {
  it("listen unwraps the event payload for the callback and returns the unsubscribe fn", async () => {
    const unsub = vi.fn();
    let handler!: (e: { payload: unknown }) => void;
    h.listen.mockImplementationOnce(async (_ch, cb) => { handler = cb; return unsub; });
    const got: unknown[] = [];
    const un = await realSlskIo.listen<{ n: number }>("soulseek://transfer", (p) => got.push(p));
    expect(h.listen).toHaveBeenCalledWith("soulseek://transfer", expect.any(Function));
    handler({ payload: { n: 7 } });
    expect(got).toEqual([{ n: 7 }]);
    expect(un).toBe(unsub);
  });

  it("pickFolder opens a single-directory dialog with the title and returns the path", async () => {
    h.pick.mockResolvedValueOnce("D:\\Music");
    await expect(realSlskIo.pickFolder("Pick")).resolves.toBe("D:\\Music");
    expect(h.pick).toHaveBeenLastCalledWith({ directory: true, multiple: false, title: "Pick" });
  });

  it("pickFolder returns null when cancelled or when the dialog yields a non-string", async () => {
    h.pick.mockResolvedValueOnce(null);
    await expect(realSlskIo.pickFolder("Pick")).resolves.toBeNull();
    h.pick.mockResolvedValueOnce(["a", "b"]);
    await expect(realSlskIo.pickFolder("Pick")).resolves.toBeNull();
  });
});
