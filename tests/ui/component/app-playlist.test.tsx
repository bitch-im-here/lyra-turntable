// P8.3b — full-app integration (src/App.tsx) on the native backend, with the whole
// Tauri surface mocked. Covers every control a user touches and the 0.4.1 fixes:
//   * playlist card: click / Ctrl-click / Shift-click select, double-click & Enter
//     play, Delete & the row × remove, drag-to-reorder -> playlists_reorder (fix #4)
//   * transport keys (play/pause/next/prev) -> engine_send
//   * volume knob -> endpoint_volume_set (fix #3, end-to-end through the backend)
//   * seek bar -> engine_send seek
//   * File menu (English items), sidebar toggle, playlist selector dropdown
//   * no Vietnamese anywhere in the rendered app (fix #1)
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within, act } from "@testing-library/react";

type Dto = { title: string; artist: string; album: string; length: number; key: string; loopCount?: number; rowId?: number; available?: boolean };

const h = vi.hoisted(() => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const listeners: Record<string, Array<(e: { event: string; payload: unknown }) => void>> = {};
  let settings = { backend: "native", deviceId: "dev1", mode: "exclusive", dsdMode: "auto" };
  // Rows carry a stable id like the Rust store (never reused), and unavailable rows
  // (drive gone, network location) are listed without a path and left out of the queue.
  let nextRow = 1;
  const mk = (t: string): Dto => ({ title: t, artist: "", album: "", length: 123, key: t, loopCount: 1, rowId: nextRow++, available: true });
  let playlists = [
    { id: "mix", title: "Mixtape", isCurrent: true, itemCount: 3 },
    { id: "def", title: "Default Playlist", isCurrent: false, itemCount: 0 },
  ];
  const items: Record<string, Dto[]> = {
    mix: [mk("Alpha Track"), mk("Bravo Song"), mk("Charlie Tune")],
    def: [],
  };
  let endpointVolume = 0.5;
  // ux-005 #3: cached quality verdicts for the playlist-row pills. Keyed by the mocked
  // track key (mk() uses the title as the key). Empty by default so existing tests see
  // no pills; the verdict-pill test seeds it before rendering.
  let verdicts: { path: string; verdict: string; reason: string }[] = [];
  const readTouched = vi.fn(async () => false);
  // fix-ux-003 B4: folder path -> the audio files inside it, so playlists_add expands
  // it (a folder is never added as one item). nextPick = what the file/folder dialog
  // returns. Mirrors the Rust expand_paths contract.
  const folders: Record<string, string[]> = {};
  let nextPick: string[] | string | null = null;
  const expand = (paths: string[]): string[] => {
    const out: string[] = [];
    for (const p of paths) { if (folders[p]) out.push(...folders[p]); else out.push(p); }
    return out;
  };

  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case "default_touched_get": return readTouched();
      case "settings_get": return settings;
      case "settings_set": settings = { ...settings, ...args.settings as Partial<typeof settings> }; return null;
      case "engine_running": return true;
      case "devices": return [];
      case "take_pending": return [];
      case "artwork_read": return null;
      case "playlists_list": return playlists.map((p) => ({ ...p, itemCount: items[p.id]?.length ?? 0 }));
      case "playlists_queue": {
        const queue = (items[args.id as string] ?? []).filter((t) => t.available !== false);
        return { rowIds: queue.map((t) => t.rowId), paths: queue.map((t) => t.key), loops: queue.map((t) => t.loopCount ?? 1) };
      }
      case "playlists_items": return (items[args.id as string] ?? []).map((t) => (t.available === false ? { ...t, key: "" } : t));
      case "playlists_export_m3u":
        if (nextPick === null) return false;
        if (nextPick === "failed.m3u8") throw new Error("Export failed");
        return true;
      case "playlists_import_m3u": {
        if (nextPick === null) return null;
        playlists = [...playlists, { id: "import", title: "Album", isCurrent: false, itemCount: 1 }];
        items.import = [mk("Imported.flac")];
        return "import";
      }
      case "playlists_create": {
        const id = "pl" + (playlists.length + 1);
        playlists = [...playlists, { id, title: args.title as string, isCurrent: false, itemCount: 0 }];
        items[id] = [];
        return id;
      }
      case "playlists_reorder": {
        const a = items[args.id as string] ?? [];
        const from = a.findIndex((t) => t.rowId === args.rowId);
        if (from < 0 || args.beforeRowId === args.rowId) return false;
        const [moved] = a.splice(from, 1);
        const to = args.beforeRowId == null ? a.length : a.findIndex((t) => t.rowId === args.beforeRowId);
        if (to < 0) { a.splice(from, 0, moved); return false; }
        a.splice(to, 0, moved);
        return true;
      }
      case "playlists_reorder_list": {
        const a = items[args.id as string] ?? [];
        const ids = args.rowIds as number[];
        const byId = new Map(a.map((t) => [t.rowId, t]));
        if (ids.length !== a.length || new Set(ids).size !== ids.length || ids.some((r) => !byId.has(r))) return false;
        items[args.id as string] = ids.map((r) => byId.get(r)!);
        return true;
      }
      case "playlists_set_loop": {
        const a = items[args.id as string] ?? [];
        const i = a.findIndex((t) => t.rowId === args.rowId);
        if (i < 0) return false;
        a[i] = { ...a[i], loopCount: Math.max(1, Math.min(99, Math.round((args.loopCount as number) || 1))) };
        return true;
      }
      case "playlists_remove": {
        const ids = new Set(args.rowIds as number[]);
        const before = items[args.id as string] ?? [];
        items[args.id as string] = before.filter((t) => !ids.has(t.rowId!));
        return before.length - items[args.id as string].length;
      }
      case "playlists_add": {
        const id = args.id as string;
        const list = items[id] ?? (items[id] = []);
        const seen = new Set(list.map((t) => t.key));
        const before = list.length;
        const paths = expand((args.paths as string[]) ?? []);
        for (const p of paths) {
          if (!seen.has(p)) { seen.add(p); list.push(mk(p)); }
        }
        return { firstRowId: paths.length ? list.find((t) => t.key === paths[0])?.rowId ?? null : null, added: list.length - before };
      }
      case "playlists_clear": items[args.id as string] = []; return null;
      case "quality_cached_results": return verdicts;
      case "endpoint_volume_get": return endpointVolume;
      case "endpoint_volume_set": endpointVolume = args.level as number; return null;
      default: return null; // engine_send, engine_shutdown, etc.
    }
  });

  const listen = vi.fn(async (event: string, cb: (e: { event: string; payload: unknown }) => void) => {
    (listeners[event] ||= []).push(cb);
    return () => { listeners[event] = (listeners[event] || []).filter((f) => f !== cb); };
  });
  const emitEngine = (payload: unknown) => {
    for (const cb of listeners["engine://event"] || []) cb({ event: "engine://event", payload });
  };
  const setSize = vi.fn(async () => {});
  const registerFolder = (dir: string, files: string[]) => { folders[dir] = files; };
  const setPick = (v: string[] | string | null) => { nextPick = v; };
  const setVerdicts = (v: { path: string; verdict: string; reason: string }[]) => { verdicts = v; };
  const setItems = (id: string, list: Dto[]) => { items[id] = list.map((d) => ({ available: true, ...d, rowId: d.rowId ?? nextRow++ })); };
  const rowIdOf = (id: string, title: string) => items[id].find((t) => t.title === title)!.rowId!;
  // A change the shown list has not seen yet: a drive goes away, or a row is removed.
  const setAvailable = (id: string, title: string, available: boolean) => {
    items[id] = items[id].map((t) => (t.title === title ? { ...t, available } : t));
  };
  const dropRow = (id: string, title: string) => { items[id] = items[id].filter((t) => t.title !== title); };
  const openDialog = vi.fn(async () => nextPick);
  const reset = () => {
    calls.length = 0;
    for (const k of Object.keys(listeners)) delete listeners[k];
    for (const k of Object.keys(folders)) delete folders[k];
    nextPick = null;
    openDialog.mockClear();
    settings = { backend: "native", deviceId: "dev1", mode: "exclusive", dsdMode: "auto" };
    playlists = [
      { id: "mix", title: "Mixtape", isCurrent: true, itemCount: 3 },
      { id: "def", title: "Default Playlist", isCurrent: false, itemCount: 0 },
    ];
    items.mix = [mk("Alpha Track"), mk("Bravo Song"), mk("Charlie Tune")];
    items.def = [];
    endpointVolume = 0.5;
    verdicts = [];
    setSize.mockClear();
    try { localStorage.clear(); } catch { /* ignore */ }
    // seed the native-backend choice so readBackendSync picks native
    try { localStorage.setItem("tt.settings", JSON.stringify(settings)); } catch { /* ignore */ }
  };
  return { calls, invoke, listen, emitEngine, setSize, reset, registerFolder, setPick, setVerdicts, setItems, rowIdOf, setAvailable, dropRow, openDialog, readTouched };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: h.listen }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setSize: h.setSize,
    setMinSize: vi.fn(async () => {}),
    setPosition: vi.fn(async () => {}),
    setAlwaysOnTop: vi.fn(async () => {}),
    minimize: vi.fn(async () => {}),
    maximize: vi.fn(async () => {}),
    unmaximize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    close: vi.fn(async () => {}),
    startDragging: vi.fn(async () => {}),
    startResizeDragging: vi.fn(async () => {}),
    scaleFactor: vi.fn(async () => 1),
    innerSize: vi.fn(async () => ({ width: 1040, height: 724 })),
    outerPosition: vi.fn(async () => ({ x: 0, y: 0 })),
    onResized: vi.fn(async () => () => {}),
  }),
  LogicalSize: class { constructor(public width: number, public height: number) {} },
  LogicalPosition: class { constructor(public x: number, public y: number) {} },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: h.openDialog, save: h.openDialog }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn(async () => { throw new Error("no beefweb"); }) }));

import App from "../../../src/app/App";

const calledWith = (cmd: string) => h.calls.filter((c) => c.cmd === cmd);
const titles = () => [...document.querySelectorAll(".list > li .t")].map((el) => el.childNodes[0]?.textContent);
const engineSends = () => calledWith("engine_send").map((c) => (c.args as { cmd?: { type?: string } }).cmd?.type);
// Vietnamese precomposed Latin letters (U+00C0..U+1EF9), excluding the two math
// symbols \u00D7 (U+00D7) and \u00F7 (U+00F7) that the app legitimately uses as glyphs.
const VIET = /[\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF]/;

// Stub layout for the playlist rows so the drag-reorder geometry resolves in jsdom.
function layoutRows(rowHeight = 40) {
  const lis = [...document.querySelectorAll(".list > li")] as HTMLElement[];
  lis.forEach((li, i) => {
    li.getBoundingClientRect = () =>
      ({ top: i * rowHeight, bottom: i * rowHeight + rowHeight, height: rowHeight, left: 0, right: 200, width: 200, x: 0, y: i * rowHeight, toJSON() {} }) as DOMRect;
  });
  return lis;
}

async function renderApp() {
  render(<App />);
  // wait for the native backend to connect and the Mixtape to load
  await waitFor(() => expect(document.querySelectorAll(".list > li").length).toBe(3));
  // Then wait for the selection-invalidating inputs to SETTLE before any test
  // interacts. The App clears the row selection whenever `p.selected` or
  // `p.list.length` changes (correct in production). During initial load those
  // settle asynchronously (connect → select "mix" → load 3 items → init refresh),
  // so a click fired right after the rows appear could be wiped by a late reset —
  // the flaky race recorded in FIX-LOG 2026-12-14. The playlist dropdown shows the
  // selected playlist's settled label ("Mixtape · 3") only once `p.selected` AND the
  // item count have committed; past that point neither dependency changes again in
  // these tests, so the reset effect can no longer fire. Waiting on that real
  // settle signal (not a fixed delay) makes every renderApp-based test deterministic.
  await waitFor(() => expect(document.querySelector(".plhead .dd-val")?.textContent).toBe("Mixtape · 3"));
  return layoutRows();
}

describe("App on native backend — every control + 0.4.1 fixes", () => {
  beforeEach(() => h.reset());
  afterEach(() => cleanup());

  it.each([true, false])("clears scratch tracks only after a successful settings read (failure=%s)", async (failed) => {
    await h.invoke("playlists_add", { id: "def", paths: ["keep.flac"] });
    if (failed) h.readTouched.mockRejectedValueOnce(new Error("corrupt settings"));
    await renderApp();
    await waitFor(() => expect(calledWith("playlists_list").length).toBeGreaterThanOrEqual(3));
    expect(calledWith("playlists_clear")).toHaveLength(failed ? 0 : 1);
  });

  it("shows the export error instead of confirming a failed save", async () => {
    await renderApp();
    h.setPick("failed.m3u8");
    fireEvent.click(screen.getByRole("button", { name: /File/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Save playlist/ }));
    expect(await screen.findByText(/Export failed/)).toBeTruthy();
    expect(calledWith("playlists_export_m3u")[0].args).toEqual({ id: "mix" });
    expect(screen.queryByText("Playlist saved")).toBeNull();
  });

  it("keeps the selection on native playlist cancellation and confirms only completed saves", async () => {
    await renderApp();
    for (const name of [/Open playlist/, /Save playlist/]) {
      fireEvent.click(screen.getByRole("button", { name: /File/ }));
      fireEvent.click(await screen.findByRole("menuitem", { name }));
    }
    expect(calledWith("playlists_import_m3u")).toHaveLength(1);
    expect(calledWith("playlists_export_m3u")).toHaveLength(1);
    expect(document.querySelector(".plhead .dd-val")?.textContent).toBe("Mixtape · 3");
    expect(screen.queryByText("Playlist saved")).toBeNull();
    h.setPick("Album.m3u8");
    fireEvent.click(screen.getByRole("button", { name: /File/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Save playlist/ }));
    expect(await screen.findByText("Playlist saved")).toBeTruthy();
    expect(h.openDialog).not.toHaveBeenCalled();
  });

  it("opens M3U contents as the selected playlist", async () => {
    await renderApp();
    h.setPick("Album.m3u8");
    fireEvent.click(screen.getByRole("button", { name: /File/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Open playlist/ }));
    expect(await screen.findByText("Imported.flac")).toBeTruthy();
    expect(calledWith("playlists_import_m3u")[0].args).toEqual({});
    expect(h.openDialog).not.toHaveBeenCalled();
    expect(calledWith("playlists_add")).toHaveLength(0);
  });

  it("requests the native AutoEQ picker", async () => {
    await renderApp();
    h.setPick("ParametricEq.txt");
    fireEvent.click(screen.getByRole("button", { name: /Equalizer/ }));
    fireEvent.click(await screen.findByText("Parametric"));
    fireEvent.click(await screen.findByText(/Import ParametricEq/));
    await waitFor(() => expect(calledWith("eq_read_text")).toHaveLength(1));
    expect(calledWith("eq_read_text")[0].args).toEqual({});
    expect(h.openDialog).not.toHaveBeenCalled();
  });

  it("opens an existing file at its original index without appending it", async () => {
    await renderApp();
    await h.invoke("playlists_add", { id: "def", paths: ["a.flac", "b.flac"] });
    h.setPick(["b.flac"]);
    fireEvent.click(screen.getByRole("button", { name: /File/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Open file/ }));
    await waitFor(() => expect(engineSends()).toContain("playAt"));
    expect(calledWith("engine_send").map(c => c.args.cmd)).toContainEqual({ type: "playAt", index: 1 });
    expect(document.querySelectorAll(".list > li")).toHaveLength(2);
  });

  it("updates the playing queue after removing its next track", async () => {
    const lis = await renderApp();
    fireEvent.doubleClick(lis[0].querySelector("button.row") as HTMLElement);
    await waitFor(() => expect(engineSends()).toContain("playAt"));
    fireEvent.click(lis[1].querySelector("button.rm") as HTMLElement);
    await waitFor(() => expect(calledWith("engine_send").map(c => c.args.cmd)).toContainEqual({
      type: "updateQueue", paths: ["Alpha Track", "Charlie Tune"],
    }));
  });

  it("loads the selected playlist's tracks", async () => {
    const lis = await renderApp();
    expect(lis.map((li) => li.querySelector(".t")?.textContent)).toEqual(["Alpha Track", "Bravo Song", "Charlie Tune"]);
  });

  it("shows a quality verdict pill only on rows with a cached verdict (ux-005 #3)", async () => {
    // Row 0 ("Alpha Track") is cached as a lossy transcode; row 1 as genuine; row 2 has
    // no cached verdict → no pill. Keys are the track titles in this mock.
    h.setVerdicts([
      { path: "Alpha Track", verdict: "lossyTranscode", reason: "MP3 brick-wall at 16.0 kHz re-wrapped as FLAC." },
      { path: "Bravo Song", verdict: "genuine", reason: "Full-bandwidth content to 22.0 kHz." },
    ]);
    const lis = await renderApp();
    // Pills appear on the two analysed rows, never on the third.
    await waitFor(() => expect(lis[0].querySelector(".row-verdict")).not.toBeNull());
    const pill0 = lis[0].querySelector(".row-verdict") as HTMLElement;
    expect(pill0.textContent).toBe("Lossy");
    expect(pill0.getAttribute("title")).toContain("brick-wall");
    expect(pill0.style.background).toBe("rgb(156, 47, 34)"); // lossyTranscode colour #9c2f22
    const pill1 = lis[1].querySelector(".row-verdict") as HTMLElement;
    expect(pill1.textContent).toBe("Lossless");
    expect(pill1.style.background).toBe("rgb(47, 107, 58)"); // genuine colour #2f6b3a
    expect(lis[2].querySelector(".row-verdict")).toBeNull(); // not analysed → no pill
  });

  it("no verdict pill anywhere when nothing is cached (ux-005 #3)", async () => {
    const lis = await renderApp();
    expect(document.querySelectorAll(".row-verdict").length).toBe(0);
    expect(lis.length).toBe(3);
  });

  it("device unplugged mid-play pauses keeping place; replug resumes it (ux-005 #4 cases 1 & 4)", async () => {
    await renderApp();
    await act(async () => h.emitEngine({ kind: "state", state: "playing" }));
    await waitFor(() => expect(document.querySelector("aside.card .kicker")?.textContent).toBe("Now playing"));
    // Case 1: the output device is pulled mid-stream → PAUSE (keep place), friendly toast.
    await act(async () => h.emitEngine({ kind: "deviceLost", message: "Sony Audio was disconnected — playback paused." }));
    await waitFor(() => expect(document.querySelector("aside.card .kicker")?.textContent).toBe("Paused"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/disconnected/i));
    // Case 4: the device returns → the engine re-opens (engine_start) to resume on it.
    h.calls.length = 0;
    await act(async () => h.emitEngine({ kind: "deviceReturned", message: "Sony Audio is back — switching to it." }));
    await waitFor(() => expect(calledWith("engine_start").length).toBeGreaterThan(0));
  });

  it("keeps a manually paused track quiet when its device returns", async () => {
    const rows = await renderApp();
    fireEvent.doubleClick(rows[1].querySelector("button.row") as HTMLElement);
    await waitFor(() => expect(engineSends()).toContain("playAt"));
    await act(async () => h.emitEngine({ kind: "state", state: "playing" }));
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await act(async () => h.emitEngine({ kind: "state", state: "paused" }));
    h.calls.length = 0;
    await act(async () => h.emitEngine({ kind: "deviceLost", message: "Disconnected" }));
    await act(async () => h.emitEngine({ kind: "deviceReturned", message: "Connected" }));
    expect(calledWith("engine_start")).toHaveLength(0);
    expect(engineSends()).not.toContain("playAt");
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await waitFor(() => expect(calledWith("engine_send").some((c) =>
      JSON.stringify(c.args.cmd) === JSON.stringify({ type: "playAt", index: 1 }),
    )).toBe(true));
  });

  it("Play while the device is still gone re-opens on an available device (ux-005 #4 case 2)", async () => {
    await renderApp();
    await act(async () => h.emitEngine({ kind: "state", state: "playing" }));
    await act(async () => h.emitEngine({ kind: "deviceLost", message: "Sony Audio was disconnected — playback paused." }));
    await waitFor(() => expect(document.querySelector("aside.card .kicker")?.textContent).toBe("Paused"));
    // Pressing Play while auto-paused routes through the device re-open (engine_start),
    // which falls back to whatever device is available — not a plain resume on the dead one.
    h.calls.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await waitFor(() => expect(calledWith("engine_start").length).toBeGreaterThan(0));
  });

  it("chosen device plugged in while playing on the fallback switches to it and keeps playing (ux-005 #4 case 3)", async () => {
    await renderApp();
    await act(async () => h.emitEngine({ kind: "state", state: "playing" }));
    // Playing on the fallback (speakers): a start-time fallback notice, still playing.
    await act(async () => h.emitEngine({ kind: "deviceFallback", message: "Sony Audio isn't connected — playing on Speakers." }));
    await waitFor(() => expect(document.querySelector("aside.card .kicker")?.textContent).toBe("Now playing"));
    // The chosen device is plugged in → switch to it (engine re-opens) and KEEP playing.
    h.calls.length = 0;
    await act(async () => h.emitEngine({ kind: "deviceReturned", message: "Sony Audio is back — switching to it." }));
    await waitFor(() => expect(calledWith("engine_start").length).toBeGreaterThan(0));
    expect(document.querySelector("aside.card .kicker")?.textContent).toBe("Now playing");
  });

  it("a start-time device fallback keeps playing (not paused) (ux-005 #4 case 2 at launch)", async () => {
    await renderApp();
    await act(async () => h.emitEngine({ kind: "state", state: "playing" }));
    // deviceFallback (missing at start → playing on default) must NOT pause.
    await act(async () => h.emitEngine({ kind: "deviceFallback", message: "Sony Audio isn't connected — playing on Speakers." }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/playing on/i));
    expect(document.querySelector("aside.card .kicker")?.textContent).toBe("Now playing");
  });

  it("click selects a row; Ctrl-click adds; Shift-click extends a range", async () => {
    const lis = await renderApp();
    const row = (i: number) => lis[i].querySelector("button.row") as HTMLElement;
    fireEvent.click(row(0));
    expect(lis[0].getAttribute("data-sel")).toBe("true");
    fireEvent.click(row(2), { ctrlKey: true });
    expect(lis[2].getAttribute("data-sel")).toBe("true");
    expect(lis[0].getAttribute("data-sel")).toBe("true"); // still selected (additive)
    // shift-click from anchor (row 2) back to row 0 selects the whole range
    fireEvent.click(row(0), { shiftKey: true });
    expect(lis.map((li) => li.getAttribute("data-sel"))).toEqual(["true", "true", "true"]);
  });

  it("double-click plays that track (engine_send playAt)", async () => {
    const lis = await renderApp();
    fireEvent.doubleClick(lis[1].querySelector("button.row") as HTMLElement);
    await waitFor(() => expect(engineSends()).toContain("playAt"));
    const playAt = calledWith("engine_send").find((c) => (c.args as { cmd?: { type?: string; index?: number } }).cmd?.type === "playAt");
    expect((playAt!.args as { cmd: { index: number } }).cmd.index).toBe(1);
    expect(calledWith("playlists_queue")).toHaveLength(1);
  });

  it("Enter on a focused row plays it", async () => {
    const lis = await renderApp();
    fireEvent.click(lis[2].querySelector("button.row") as HTMLElement);
    fireEvent.keyDown(lis[2].querySelector("button.row") as HTMLElement, { key: "Enter" });
    await waitFor(() => expect(engineSends()).toContain("playAt"));
  });

  it("Delete removes the selected rows (playlists_remove)", async () => {
    const lis = await renderApp();
    const bravo = h.rowIdOf("mix", "Bravo Song");
    fireEvent.click(lis[1].querySelector("button.row") as HTMLElement);
    fireEvent.keyDown(document.querySelector(".list") as HTMLElement, { key: "Delete" });
    await waitFor(() => expect(calledWith("playlists_remove").length).toBeGreaterThan(0));
    const rm = calledWith("playlists_remove")[0];
    expect(rm.args).toEqual({ id: "mix", rowIds: [bravo] });
    await waitFor(() => expect(document.querySelectorAll(".list > li").length).toBe(2));
  });

  it("the row × button removes a single track", async () => {
    const lis = await renderApp();
    const alpha = h.rowIdOf("mix", "Alpha Track");
    fireEvent.click(lis[0].querySelector("button.rm") as HTMLElement);
    await waitFor(() => expect(calledWith("playlists_remove").length).toBeGreaterThan(0));
    expect((calledWith("playlists_remove")[0].args as { rowIds: number[] }).rowIds).toEqual([alpha]);
  });

  it("drag reorders a track (playlists_reorder) — fix #4", async () => {
    const lis = await renderApp();
    const [alpha, charlie] = [h.rowIdOf("mix", "Alpha Track"), h.rowIdOf("mix", "Charlie Tune")];
    // drag row 2 up to the top
    fireEvent.pointerDown(lis[2], { button: 0, clientY: 2 * 40 + 5, pointerId: 7 });
    fireEvent.pointerMove(document.querySelector(".list") as HTMLElement, { clientY: 5, pointerId: 7 });
    fireEvent.pointerUp(document.querySelector(".list") as HTMLElement, { pointerId: 7 });
    await waitFor(() => expect(calledWith("playlists_reorder").length).toBeGreaterThan(0));
    expect(calledWith("playlists_reorder")[0].args).toEqual({ id: "mix", rowId: charlie, beforeRowId: alpha });
    await waitFor(() => expect(titles()).toEqual(["Charlie Tune", "Alpha Track", "Bravo Song"]));
  });

  // H-1 (hardening review): the shown list can be older than the store, e.g. a USB
  // drive was unplugged or plugged in after it loaded. Every row action must act on
  // the row the user clicked.
  it("plays the clicked row after a drive vanished under an unrefreshed list (H-1)", async () => {
    const lis = await renderApp();
    h.setAvailable("mix", "Alpha Track", false);
    fireEvent.doubleClick(lis[1].querySelector("button.row") as HTMLElement); // "Bravo Song"
    await waitFor(() => expect(engineSends()).toContain("playAt"));
    const cmds = calledWith("engine_send").map((c) => c.args.cmd);
    expect(cmds).toContainEqual({ type: "setQueue", paths: ["Bravo Song", "Charlie Tune"] });
    expect(cmds).toContainEqual({ type: "playAt", index: 0 });
  });

  it("removes the clicked row when the list changed underneath (H-1)", async () => {
    const lis = await renderApp();
    const bravo = h.rowIdOf("mix", "Bravo Song");
    h.dropRow("mix", "Alpha Track");
    fireEvent.click(lis[1].querySelector("button.rm") as HTMLElement); // × on "Bravo Song"
    await waitFor(() => expect(calledWith("playlists_remove")).toHaveLength(1));
    expect(calledWith("playlists_remove")[0].args).toEqual({ id: "mix", rowIds: [bravo] });
    await waitFor(() => expect(titles()).toEqual(["Charlie Tune"]));
  });

  it("does not play a row that no longer exists and reloads the list (H-1)", async () => {
    const lis = await renderApp();
    h.dropRow("mix", "Bravo Song");
    const loads = calledWith("playlists_items").length;
    fireEvent.doubleClick(lis[1].querySelector("button.row") as HTMLElement);
    await waitFor(() => expect(calledWith("playlists_items").length).toBeGreaterThan(loads));
    await waitFor(() => expect(titles()).toEqual(["Alpha Track", "Charlie Tune"]));
    expect(engineSends()).not.toContain("playAt");
  });

  it("skips an unavailable row at play time and marks the row that plays", async () => {
    h.setItems("mix", [
      { title: "Alpha Track", artist: "", album: "", length: 123, key: "Alpha Track" },
      { title: "Bravo Song", artist: "", album: "", length: 0, key: "Bravo Song", available: false },
      { title: "Charlie Tune", artist: "", album: "", length: 123, key: "Charlie Tune", loopCount: 2 },
    ]);
    const lis = await renderApp();
    fireEvent.doubleClick(lis[1].querySelector("button.row") as HTMLElement); // unavailable "Bravo Song"
    await waitFor(() => expect(engineSends()).toContain("playAt"));
    const cmds = calledWith("engine_send").map((c) => c.args.cmd);
    expect(cmds).toContainEqual({ type: "setQueue", paths: ["Alpha Track", "Charlie Tune"] });
    expect(cmds).toContainEqual({ type: "playAt", index: 1 });
    await act(async () => {
      h.emitEngine({ kind: "track", path: "Charlie Tune", title: "Charlie Tune", artist: "", album: "", durationSeconds: 123 });
      h.emitEngine({ kind: "state", state: "playing" });
      h.emitEngine({ kind: "loopPass", index: 1, pass: 1, total: 2 });
    });
    const current = () => [...document.querySelectorAll(".list > li")].map((li) => li.getAttribute("data-current"));
    await waitFor(() => expect(current()).toEqual(["false", "false", "true"]));
    const charlie = document.querySelectorAll(".list > li")[2] as HTMLElement;
    expect(within(charlie).getByLabelText("Loop pass 1/2").textContent).toBe("1/2");
  });

  it("the volume knob drives the endpoint volume (endpoint_volume_set) — fix #3", async () => {
    await renderApp();
    const knob = screen.getByRole("slider", { name: "Volume" });
    fireEvent.wheel(knob, { deltaY: -100 }); // wheel up
    await waitFor(() => expect(calledWith("endpoint_volume_set").length).toBeGreaterThan(0));
    expect((calledWith("endpoint_volume_set")[0].args as { level: number }).level).toBeGreaterThan(0.5);
  });

  it("transport keys drive the engine (play/pause/next/prev)", async () => {
    await renderApp();
    await act(async () => h.emitEngine({ kind: "state", state: "stopped" }));
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await act(async () => h.emitEngine({ kind: "state", state: "playing" }));
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    await waitFor(() => {
      const t = engineSends();
      expect(t).toContain("play");
      expect(t).toContain("pause");
      expect(t).toContain("next");
      expect(t).toContain("prev");
    });
  });

  it("the seek bar seeks within the track (engine_send seek)", async () => {
    await renderApp();
    await act(async () => {
      h.emitEngine({ kind: "track", path: "C:/m/a.flac", title: "Alpha Track", durationSeconds: 200 });
      h.emitEngine({ kind: "state", state: "playing" });
    });
    const seek = screen.getByRole("slider", { name: "Position in track" });
    await waitFor(() => expect((seek as HTMLInputElement).disabled).toBe(false));
    fireEvent.change(seek, { target: { value: "500" } });
    await waitFor(() => expect(engineSends()).toContain("seek"));
    const s = calledWith("engine_send").find((c) => (c.args as { cmd?: { type?: string } }).cmd?.type === "seek");
    expect((s!.args as { cmd: { seconds: number } }).cmd.seconds).toBeCloseTo(100, 1);
  });

  it("the File menu opens with English items and no Vietnamese", async () => {
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: /File/ }));
    const menu = await screen.findByRole("menu");
    const labels = within(menu).getAllByRole("menuitem").map((m) => m.textContent ?? "");
    expect(labels.some((l) => l.includes("Open file"))).toBe(true);
    expect(labels.some((l) => l.includes("New playlist"))).toBe(true);
    expect(labels.some((l) => l.includes("Save playlist"))).toBe(true);
    expect(labels.some((l) => l.includes("Exit"))).toBe(true);
    // native mode hides the foobar2000 preferences item
    expect(labels.some((l) => l.toLowerCase().includes("preferences"))).toBe(false);
    expect(labels.join(" ").match(VIET)).toBeNull();
  });

  it("the playlist selector dropdown switches the shown playlist", async () => {
    await renderApp();
    const dd = document.querySelector(".plhead .dd .dd-btn") as HTMLElement;
    expect(dd.textContent).toContain("Mixtape");
    fireEvent.click(dd);
    const opt = screen.getByRole("option", { name: /Default Playlist/ });
    fireEvent.click(opt);
    await waitFor(() => expect(document.querySelectorAll(".list > li").length).toBe(0)); // Default is empty
  });

  it("the sidebar drawer toggles (window resize requested)", async () => {
    await renderApp();
    const drawer = screen.getByRole("button", { name: /Hide playlist|Show playlist/ });
    expect(drawer.getAttribute("aria-expanded")).toBe("true"); // starts open
    fireEvent.click(drawer);
    await waitFor(() => expect(drawer.getAttribute("aria-expanded")).toBe("false"));
    await waitFor(() => expect(h.setSize).toHaveBeenCalled());
  });

  it("the whole rendered app contains no Vietnamese (fix #1)", async () => {
    await renderApp();
    // open the File menu and the Settings panel so their text is in the scan too
    fireEvent.click(screen.getByRole("button", { name: /File/ }));
    // menu-001: Settings is now a right panel; several controls are named
    // "Settings" (title-bar ⚙ + menu entry), so click the first and wait for the
    // panel (a region labelled "Settings").
    fireEvent.click(screen.getAllByRole("button", { name: "Settings" })[0]);
    await screen.findByRole("region", { name: "Settings" });
    const text = document.body.textContent ?? "";
    const offenders = [...text].filter((ch) => VIET.test(ch));
    expect(offenders, `Vietnamese chars in UI: ${JSON.stringify(offenders)}`).toEqual([]);
  });

  // ux-006 review-1 (Hoai 2026-12-15 22:01): the window is a FIXED size — zoom is DISABLED.
  // Ctrl +/-/0 and Ctrl+wheel must NOT change the composition scale (and nothing is persisted).
  it("zoom is disabled: Ctrl +/-/0 and Ctrl+wheel do not change the scale (fixed size)", async () => {
    await renderApp();
    const scale = () => document.documentElement.style.getPropertyValue("--ui-scale");
    const before = scale();
    act(() => { fireEvent.keyDown(document.body, { key: "=", ctrlKey: true }); });
    act(() => { fireEvent.keyDown(document.body, { key: "-", ctrlKey: true }); });
    act(() => { fireEvent.keyDown(document.body, { key: "0", ctrlKey: true }); });
    for (let i = 0; i < 6; i++) act(() => { fireEvent.wheel(document.body, { deltaY: -100, ctrlKey: true }); });
    await new Promise((r) => setTimeout(r, 30));
    expect(scale(), "the fit scale must not change on a zoom gesture").toBe(before);
    // No zoom factor is persisted any more.
    expect(localStorage.getItem("tt.zoom")).toBeNull();
    expect(document.documentElement.style.getPropertyValue("--zoom")).toBe("");
  });

  // fix-ux-003 B4/B5/B6: "Add folder…" adds the AUDIO FILES inside the folder (natural
  // order, dedup), never one bogus item named after the folder (which then failed to play
  // with a raw OS error), and the playlist-picker count stays in step with the rows.
  async function addFolderViaMenu(dir: string) {
    h.setPick([dir]);
    fireEvent.click(screen.getByRole("button", { name: /File/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Add folder/ }));
  }

  it("Add folder expands to the files inside it — folder is never a playable item (B4/B5)", async () => {
    await renderApp(); // Mixtape selected, 3 rows
    h.registerFolder("C:/Music/my_agg_music", [
      "C:/Music/my_agg_music/01 - a.flac",
      "C:/Music/my_agg_music/02 - b.flac",
    ]);
    await addFolderViaMenu("C:/Music/my_agg_music");
    // The two files are added; the FOLDER itself is not a row.
    await waitFor(() => expect(document.querySelectorAll(".list > li").length).toBe(5));
    const titles = [...document.querySelectorAll(".list .t")].map((e) => e.textContent ?? "");
    expect(titles.some((t) => t.includes("my_agg_music") && !t.includes("."))).toBe(false);
    expect(titles.some((t) => t.includes("01 - a.flac"))).toBe(true);
    expect(titles.some((t) => t.includes("02 - b.flac"))).toBe(true);
  });

  it("the picker count equals the number of rows after adding a folder (B6)", async () => {
    await renderApp();
    h.registerFolder("C:/Music/album", ["C:/Music/album/1.flac", "C:/Music/album/2.flac", "C:/Music/album/3.flac"]);
    await addFolderViaMenu("C:/Music/album");
    await waitFor(() => expect(document.querySelectorAll(".list > li").length).toBe(6));
    const rows = document.querySelectorAll(".list > li").length;
    const dd = document.querySelector(".plhead .dd .dd-btn") as HTMLElement;
    // The selected playlist's "Title · N" count must match the rows, not a stale 3/0 (B6).
    expect(dd.textContent).toContain(`· ${rows}`);
  });

  it("re-adding the same folder is de-duplicated — no duplicate rows (R15/B4)", async () => {
    await renderApp();
    h.registerFolder("C:/Music/album", ["C:/Music/album/1.flac", "C:/Music/album/2.flac"]);
    await addFolderViaMenu("C:/Music/album");
    await waitFor(() => expect(document.querySelectorAll(".list > li").length).toBe(5));
    await addFolderViaMenu("C:/Music/album"); // add the SAME folder again
    // Give the add+poll a chance; the count must stay 5 (deduped), never grow.
    await new Promise((r) => setTimeout(r, 50));
    expect(document.querySelectorAll(".list > li").length).toBe(5);
  });

  it("sets per-track loop count, persists playlists_set_loop, and sends queue loops + live setTrackLoop", async () => {
    await renderApp();
    const bravoLoop = screen.getByLabelText("Loop count for Bravo Song") as HTMLInputElement;
    expect(bravoLoop.value).toBe("1");

    // Enter loop count 4 and commit with Enter
    fireEvent.change(bravoLoop, { target: { value: "4" } });
    fireEvent.keyDown(bravoLoop, { key: "Enter" });
    fireEvent.blur(bravoLoop);

    const bravo = h.rowIdOf("mix", "Bravo Song");
    await waitFor(() =>
      expect(h.calls.some((c) => c.cmd === "playlists_set_loop" && c.args.rowId === bravo && c.args.loopCount === 4)).toBe(true),
    );
    expect(bravoLoop.value).toBe("4");

    // Playing Bravo Song ships the queue loop counts [1, 4, 1] to the engine
    const bravoRow = document.querySelectorAll(".list > li button.row")[1];
    fireEvent.doubleClick(bravoRow);
    await waitFor(() =>
      expect(
        h.calls.some(
          (c) =>
            c.cmd === "engine_send" &&
            (c.args.cmd as { type?: string; loops?: number[] })?.type === "setQueueLoops" &&
            JSON.stringify((c.args.cmd as { loops?: number[] }).loops) === "[1,4,1]",
        ),
      ).toBe(true),
    );

    // Updating the active track's loop count live pushes setTrackLoop
    fireEvent.change(bravoLoop, { target: { value: "2" } });
    fireEvent.blur(bravoLoop);
    await waitFor(() =>
      expect(
        h.calls.some(
          (c) =>
            c.cmd === "engine_send" &&
            (c.args.cmd as { type?: string; index?: number; loops?: number })?.type === "setTrackLoop" &&
            (c.args.cmd as { index?: number }).index === 1 &&
            (c.args.cmd as { loops?: number }).loops === 2,
        ),
      ).toBe(true),
    );

    // Emit playing + active loopPass 1/2: pill displays 1/2 without a redundant "×", and Up next shows pass 2/2
    await act(async () => {
      h.emitEngine({ kind: "track", path: "Bravo Song", title: "Bravo Song", artist: "", album: "", durationSeconds: 123 });
      h.emitEngine({ kind: "state", state: "playing" });
      h.emitEngine({ kind: "loopPass", index: 1, pass: 1, total: 2 });
    });
    const bravoLi = document.querySelectorAll(".list > li")[1];
    expect(within(bravoLi as HTMLElement).getByLabelText("Loop pass 1/2").textContent).toBe("1/2");
    expect(bravoLi.querySelector(".row-loop-unit")).toBeNull();
    expect(document.querySelector(".np-next")?.textContent).toContain("Up next · Bravo Song (2/2)");
  });

  it("searches playlist tracks by title/artist ignoring case, spaces, and diacritics, and sorts A-Z / Artist cleanly", async () => {
    h.setItems("mix", [
      { title: "First Love", artist: "Joe Hisaishi", album: "Ost Vol.2", length: 257, key: "First Love", loopCount: 1 },
      { title: "Summer", artist: "Wiener Symphoniker", album: "Mládí", length: 236, key: "Summer", loopCount: 3 },
      { title: "夜曲", artist: "周杰伦", album: "11月的肖邦", length: 228, key: "夜曲", loopCount: 1 },
    ]);
    render(<App />);
    await screen.findByText("First Love");

    const searchInput = screen.getByLabelText("Search tracks") as HTMLInputElement;

    // 1. Space- & case-insensitive title match ("firstlove" -> "First Love")
    fireEvent.change(searchInput, { target: { value: "  FIRSTLOVE  " } });
    expect(document.querySelectorAll(".list > li")).toHaveLength(1);
    expect(screen.getByText("First Love")).toBeTruthy();

    // 2. Diacritic-insensitive artist/album match ("mladi" -> "Mládí" / Wiener Symphoniker)
    fireEvent.change(searchInput, { target: { value: "mladi" } });
    expect(document.querySelectorAll(".list > li")).toHaveLength(1);
    expect(screen.getByText("Summer")).toBeTruthy();
    // Double-clicking the filtered row still plays REAL index 1 ("Summer"), not 0!
    fireEvent.doubleClick(document.querySelector(".list > li button.row")!);
    await waitFor(() =>
      expect(
        h.calls.some(
          (c) =>
            c.cmd === "engine_send" &&
            (c.args.cmd as { type?: string; index?: number })?.type === "playAt" &&
            (c.args.cmd as { index?: number }).index === 1,
        ),
      ).toBe(true),
    );

    // 3. CJK artist search + Clear search restores all 3 rows
    fireEvent.change(searchInput, { target: { value: "周杰伦" } });
    expect(document.querySelectorAll(".list > li")).toHaveLength(1);
    expect(screen.getByText("夜曲")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(document.querySelectorAll(".list > li")).toHaveLength(3);

    // 4. Sort Title · Z-A reorders and persists via playlists_reorder_list
    fireEvent.click(screen.getByRole("button", { name: /^Sort playlist/ }));
    fireEvent.click(screen.getByRole("option", { name: "Title · Z–A" }));
    await waitFor(() =>
      expect(h.calls.some((c) => c.cmd === "playlists_reorder_list")).toBe(true),
    );
    await waitFor(() => {
      const titles = [...document.querySelectorAll(".list > li .t")].map((el) => el.childNodes[0]?.textContent);
      expect(titles[0]).toBe("夜曲");
      expect(titles[2]).toBe("First Love");
    });
  });
});
