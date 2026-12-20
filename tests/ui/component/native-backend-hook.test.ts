// NativeBackend (useNativeBackend): the Lyra Engine hook. Tauri is faked at the module edge:
// `invoke` routes to an in-memory playlist store + engine, and `listen("engine://event")` hands
// the test the handler so engine events can be emitted inside act(). Timers are fake because the
// device-return path polls engine_status with 80 ms sleeps.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";

type Handler = (e: { payload: unknown }) => void;
const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  unlisten: vi.fn(),
  handlers: [] as Array<(e: { payload: unknown }) => void>,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: h.listen }));

import { useNativeBackend } from "../../../src/entities/playback/NativeBackend";

type Cmd = { type: string; [k: string]: unknown };
type Row = { rowId: number; path: string; loopCount: number; available: boolean };
type Store = {
  lists: Record<string, Row[]>;
  nextRowId: number;
  fresh: boolean;
  sendRejects: boolean;
  running: boolean;
  statuses: Array<{ state: string }>;
  startRejects: boolean;
};
let store: Store;

const mkRows = (startId: number, paths: string[]): Row[] =>
  paths.map((path, i) => ({ rowId: startId + i, path, loopCount: 1, available: true }));

const resetStore = (): Store => ({
  lists: {
    a: mkRows(101, ["a1.flac", "a2.flac", "a3.flac"]),
    b: mkRows(201, ["b1.flac", "b2.flac"]),
  },
  nextRowId: 300,
  fresh: true,
  sendRejects: false,
  running: true,
  statuses: [],
  startRejects: false,
});

const pathsOf = (id: string) => store.lists[id].map((r) => r.path);
const rowIdOf = (id: string, index: number) => store.lists[id][index].rowId;
const dto = (id: string) =>
  store.lists[id].map((r) => ({ title: r.path, artist: "", album: "", length: 60, key: r.path, loopCount: r.loopCount, rowId: r.rowId, available: r.available }));

async function fakeInvoke(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
  switch (cmd) {
    case "engine_send":
      if (store.sendRejects) throw new Error("engine down");
      return store.fresh;
    case "engine_running":
      return store.running;
    case "engine_start":
      if (store.startRejects) throw new Error("start failed");
      return null;
    case "engine_status":
      return store.statuses.shift() ?? { state: "playing" };
    case "endpoint_volume_get":
      return 0.8;
    case "endpoint_volume_set":
    case "ui_log":
      return null;
    case "playlists_set_loop": {
      const id = args.id as string;
      const row = store.lists[id]?.find((r) => r.rowId === (args.rowId as number));
      if (!row) return false;
      row.loopCount = args.loopCount as number;
      return true;
    }
    case "artwork_read":
      return args.path === "a2.flac" ? "data:image/png;base64,AAAA" : null;
    case "playlists_list":
      return Object.keys(store.lists).map((id) => ({ id, title: id === "a" ? "Alpha" : "Beta", isCurrent: false, itemCount: store.lists[id].length }));
    case "playlists_items":
      return dto(args.id as string);
    case "playlists_queue": {
      const rows = (store.lists[args.id as string] ?? []).filter((r) => r.available);
      return {
        rowIds: rows.map((r) => r.rowId),
        paths: rows.map((r) => r.path),
        loops: rows.map((r) => r.loopCount),
      };
    }
    case "playlists_remove": {
      const drop = new Set(args.rowIds as number[]);
      const id = args.id as string;
      store.lists[id] = store.lists[id].filter((r) => !drop.has(r.rowId));
      return null;
    }
    case "playlists_reorder": {
      const id = args.id as string;
      const arr = [...store.lists[id]];
      const from = arr.findIndex((r) => r.rowId === (args.rowId as number));
      if (from < 0) return null;
      const [it] = arr.splice(from, 1);
      const before = args.beforeRowId as number | null;
      const to = before == null ? arr.length : arr.findIndex((r) => r.rowId === before);
      arr.splice(to < 0 ? arr.length : to, 0, it);
      store.lists[id] = arr;
      return null;
    }
    case "playlists_reorder_list": {
      const byId = new Map(store.lists[args.id as string].map((r) => [r.rowId, r]));
      store.lists[args.id as string] = (args.rowIds as number[]).map((rid) => byId.get(rid)!).filter(Boolean);
      return null;
    }
    default:
      return null;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  store = resetStore();
  h.handlers.length = 0;
  h.unlisten.mockReset();
  h.invoke.mockReset();
  h.invoke.mockImplementation(fakeInvoke);
  h.listen.mockReset();
  h.listen.mockImplementation(async (_name: string, cb: Handler) => {
    h.handlers.push(cb);
    return h.unlisten;
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const flush = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

async function mount() {
  const r = renderHook(() => useNativeBackend());
  await flush(0);
  return r;
}

const emit = async (payload: unknown) => {
  await act(async () => {
    for (const fn of h.handlers) fn({ payload });
  });
};

const cmds = (from = 0): Cmd[] =>
  h.invoke.mock.calls
    .slice(from)
    .filter((c) => c[0] === "engine_send")
    .map((c) => c[1].cmd as Cmd);
const mark = () => h.invoke.mock.calls.length;
const named = (from: number, name: string) => h.invoke.mock.calls.slice(from).filter((c) => c[0] === name).map((c) => c[1]);

type Api = ReturnType<typeof useNativeBackend>;
const call = async (r: { current: Api }, fn: (api: Api) => unknown) => {
  await act(async () => {
    await fn(r.current);
    await vi.advanceTimersByTimeAsync(0);
  });
};

describe("transport: play / next / prev / pause", () => {
  it("loads the first playlist on mount and marks the engine connected", async () => {
    const { result } = await mount();
    expect(result.current.connected).toBe(true);
    expect(result.current.selected).toBe("a");
    expect(result.current.list.map((t) => t.path)).toEqual(pathsOf("a"));
  });

  it("playAt sends setQueue, setQueueLoops and playAt for the selected playlist", async () => {
    const { result } = await mount();
    const m = mark();
    await call(result, (a) => a.playAt(1));
    expect(cmds(m)).toEqual([
      { type: "setQueue", paths: pathsOf("a") },
      { type: "setQueueLoops", loops: [1, 1, 1] },
      { type: "playAt", index: 1 },
    ]);
    expect(result.current.current).toBe(1);
    expect(result.current.playingPlaylist).toBe("a");
  });

  it("playPause from stopped sends play and starts the selected playlist at 0", async () => {
    const { result } = await mount();
    const m = mark();
    await call(result, (a) => a.playPause());
    expect(cmds(m)[0]).toEqual({ type: "play" });
    expect(cmds(m).at(-1)).toEqual({ type: "playAt", index: 0 });
  });

  it("next advances one row and re-queues; at the last row it stays on the last row", async () => {
    const { result } = await mount();
    await call(result, (a) => a.playAt(1));
    const m = mark();
    await call(result, (a) => a.next());
    expect(cmds(m)[0]).toEqual({ type: "next" });
    expect(cmds(m).at(-1)).toEqual({ type: "playAt", index: 2 });
    expect(cmds(m).some((c) => c.type === "setQueue")).toBe(true);
    const m2 = mark();
    await call(result, (a) => a.next());
    expect(cmds(m2).at(-1)).toEqual({ type: "playAt", index: 2 });
    expect(result.current.current).toBe(2);
  });

  it("prev goes back one row; at the first row it stays on row 0", async () => {
    const { result } = await mount();
    await call(result, (a) => a.playAt(1));
    const m = mark();
    await call(result, (a) => a.prev());
    expect(cmds(m).at(-1)).toEqual({ type: "playAt", index: 0 });
    const m2 = mark();
    await call(result, (a) => a.prev());
    expect(cmds(m2).at(-1)).toEqual({ type: "playAt", index: 0 });
    expect(result.current.current).toBe(0);
  });

  it("does nothing when the engine reports the command was not fresh", async () => {
    const { result } = await mount();
    store.fresh = false;
    const m = mark();
    await call(result, (a) => a.next());
    expect(cmds(m)).toEqual([{ type: "next" }]);
    expect(result.current.current).toBe(-1);
  });

  it("pause sets the state to stopped when the engine reports fresh", async () => {
    const { result } = await mount();
    await call(result, (a) => a.playAt(0));
    await emit({ kind: "state", state: "playing" });
    expect(result.current.state).toBe("playing");
    const m = mark();
    await call(result, (a) => a.playPause());
    expect(cmds(m)).toEqual([{ type: "pause" }]);
    expect(result.current.state).toBe("stopped");
  });

  it("pause leaves the state alone when the engine does not report fresh", async () => {
    const { result } = await mount();
    await emit({ kind: "state", state: "playing" });
    store.fresh = false;
    await call(result, (a) => a.playPause());
    expect(result.current.state).toBe("playing");
  });

  it("an engine_send rejection neither throws nor changes the queue; send failures are logged", async () => {
    const { result } = await mount();
    store.sendRejects = true;
    const m = mark();
    await call(result, (a) => a.next());
    expect(result.current.current).toBe(-1);
    await call(result, (a) => a.seek(12));
    expect(result.current.position).toBe(12);
    const logs = named(m, "ui_log") as Array<{ level: string; event: string; detail: { cmd: string } }>;
    expect(logs).toContainEqual(expect.objectContaining({ level: "error", event: "engine.send_failed", detail: expect.objectContaining({ cmd: "seek" }) }));
  });

  it("seek updates the position and sends seek", async () => {
    const { result } = await mount();
    const m = mark();
    await call(result, (a) => a.seek(33.5));
    expect(result.current.position).toBe(33.5);
    expect(cmds(m)).toEqual([{ type: "seek", seconds: 33.5 }]);
  });

  it("an empty playlist is never queued", async () => {
    store.lists.a = [];
    const { result } = await mount();
    const m = mark();
    await call(result, (a) => a.playAt(0));
    expect(cmds(m)).toEqual([]);
    expect(result.current.current).toBe(-1);
  });

  it("starting a looped track shows the pass counter for the playing playlist", async () => {
    store.lists.a[1].loopCount = 3;
    const { result } = await mount();
    await call(result, (a) => a.playAt(1));
    expect(result.current.loopPass).toEqual({ index: 1, pass: 1, total: 3 });
    expect(cmds().find((c) => c.type === "setQueueLoops")).toEqual({ type: "setQueueLoops", loops: [1, 3, 1] });
  });
});

describe("engine events", () => {
  it("state, position, track: updates the UI, loads artwork and follows the playing row", async () => {
    const { result } = await mount();
    await call(result, (a) => a.playAt(0));
    await emit({ kind: "state", state: "playing" });
    await emit({ kind: "position", frame: 0, seconds: 7.25 });
    await emit({ kind: "track", path: "a2.flac", title: "Second", artist: "Ann", album: "LP", durationSeconds: 61 });
    await flush(0);
    expect(result.current.state).toBe("playing");
    expect(result.current.position).toBe(7.25);
    expect(result.current.duration).toBe(61);
    expect(result.current.track).toMatchObject({ title: "Second", artist: "Ann", album: "LP", path: "a2.flac" });
    expect(result.current.current).toBe(1);
    expect(result.current.art).toBe("data:image/png;base64,AAAA");
    expect(named(0, "artwork_read")).toContainEqual({ path: "a2.flac" });
  });

  it("a new track without artwork clears the art; the same path is not re-read", async () => {
    const { result } = await mount();
    await emit({ kind: "track", path: "a2.flac", title: "Second", durationSeconds: 5 });
    await flush(0);
    await emit({ kind: "track", path: "a2.flac", title: "Second", durationSeconds: 5 });
    await flush(0);
    expect(named(0, "artwork_read")).toHaveLength(1);
    await emit({ kind: "track", path: "a3.flac", title: "Third", durationSeconds: 5 });
    await flush(0);
    expect(result.current.art).toBeNull();
  });

  it("state stopped clears the level meter and the loop pass", async () => {
    store.lists.a[0].loopCount = 2;
    const { result } = await mount();
    await call(result, (a) => a.playAt(0));
    await emit({ kind: "meter", peakL: 0.5, peakR: 0.25, rmsL: 0.1, rmsR: 0.05 });
    expect(result.current.level).toEqual({ peakL: 0.5, peakR: 0.25, rmsL: 0.1, rmsR: 0.05 });
    expect(result.current.loopPass).not.toBeNull();
    await emit({ kind: "state", state: "stopped" });
    expect(result.current.level).toBeNull();
    expect(result.current.loopPass).toBeNull();
  });

  it("underrun events update the counter", async () => {
    const { result } = await mount();
    await emit({ kind: "underrun", count: 3 });
    expect(result.current.underruns).toBe(3);
  });

  it("format event sets the badge, the bit-perfect flag and the status text", async () => {
    const { result } = await mount();
    await emit({ kind: "format", sourceDesc: "s", deviceDesc: "d", bitPerfect: true, badge: "FLAC 24/96 → 24/96 ✓" });
    expect(result.current.format).toBe("FLAC 24/96 → 24/96 ✓");
    expect(result.current.bitPerfect).toBe(true);
    expect(result.current.status).toBe("Lyra Engine · FLAC 24/96 → 24/96 ✓");
    await emit({ kind: "format", sourceDesc: "s", deviceDesc: "d", bitPerfect: false, badge: "MP3 → 24/48" });
    expect(result.current.bitPerfect).toBe(false);
  });

  it("loopPass events set the counter only when there is more than one pass", async () => {
    const { result } = await mount();
    await call(result, (a) => a.playAt(0));
    await emit({ kind: "loopPass", index: 0, pass: 2, total: 4 });
    expect(result.current.loopPass).toEqual({ index: 0, pass: 2, total: 4 });
    await emit({ kind: "loopPass", index: 0, pass: 1, total: 1 });
    expect(result.current.loopPass).toBeNull();
  });

  it("the loop pass is hidden when another playlist is selected", async () => {
    const { result } = await mount();
    await call(result, (a) => a.playAt(0));
    await emit({ kind: "loopPass", index: 0, pass: 2, total: 4 });
    await call(result, (a) => a.selectPlaylist("b"));
    expect(result.current.loopPass).toBeNull();
    expect(result.current.current).toBe(-1);
  });

  it("deviceFallback and deviceOpened update the notice, status and open device", async () => {
    const { result } = await mount();
    await emit({ kind: "deviceFallback", message: "Fell back to shared mode" });
    expect(result.current.status).toBe("Fell back to shared mode");
    expect(result.current.lastNotice).toEqual({ message: "Fell back to shared mode", seq: 1 });
    await emit({ kind: "deviceOpened", deviceId: "dev9", deviceName: "My DAC" });
    expect(result.current.openDevice).toEqual({ id: "dev9", name: "My DAC" });
  });

  it("a device error stops playback with a friendly message and counts lastError.seq", async () => {
    const { result } = await mount();
    await emit({ kind: "state", state: "playing" });
    await emit({ kind: "meter", peakL: 1, peakR: 1, rmsL: 1, rmsR: 1 });
    await emit({ kind: "error", message: "device error: no Render endpoint with id {0.0.0.00000000}.{abc}" });
    expect(result.current.state).toBe("stopped");
    expect(result.current.level).toBeNull();
    expect(result.current.status).toBe("The selected audio device is no longer available.");
    expect(result.current.lastError).toEqual({ message: "The selected audio device is no longer available.", seq: 1 });
    await emit({ kind: "error", message: "device error: no Render endpoint with id {x}" });
    expect(result.current.lastError?.seq).toBe(2);
  });

  it("a non-device error shows its message but keeps playing", async () => {
    const { result } = await mount();
    await emit({ kind: "state", state: "playing" });
    await emit({ kind: "error", message: "i/o error: Access is denied. (os error 5)" });
    expect(result.current.state).toBe("playing");
    expect(result.current.lastError?.message).toContain("access denied");
    expect(result.current.lastError?.message).not.toContain("os error");
  });
});

describe("device loss and return", () => {
  const settings = { deviceId: "dev9", mode: "shared", dsdMode: "dop" };

  it("deviceLost while playing pauses and raises a notice", async () => {
    const { result } = await mount();
    await emit({ kind: "state", state: "playing" });
    await emit({ kind: "deviceLost", message: "DAC unplugged" });
    expect(result.current.state).toBe("paused");
    expect(result.current.status).toBe("DAC unplugged");
    expect(result.current.lastNotice).toEqual({ message: "DAC unplugged", seq: 1 });
  });

  it("deviceLost while stopped changes no state", async () => {
    const { result } = await mount();
    await emit({ kind: "deviceLost", message: "DAC unplugged" });
    expect(result.current.state).toBe("stopped");
    expect(result.current.lastNotice?.message).toBe("DAC unplugged");
  });

  it("deviceLost after a manual pause keeps the state; the next play reopens the output with the saved settings", async () => {
    localStorage.setItem("tt.settings", JSON.stringify(settings));
    const { result } = await mount();
    await call(result, (a) => a.playAt(1));
    await emit({ kind: "state", state: "playing" });
    await call(result, (a) => a.playPause()); // manual pause
    expect(result.current.state).toBe("stopped");
    await emit({ kind: "deviceLost", message: "DAC unplugged" });
    expect(result.current.state).toBe("stopped");

    const m = mark();
    await call(result, (a) => a.playPause()); // resume -> must reopen, not just send "play"
    await flush(0);
    expect(named(m, "engine_start")).toEqual([{ config: { deviceId: "dev9", mode: "shared", dsdMode: "dop" } }]);
    expect(cmds(m).map((c) => c.type)).toEqual(["setQueue", "setQueueLoops", "playAt"]);
    expect(cmds(m).at(-1)).toEqual({ type: "playAt", index: 1 });
    expect(cmds(m).some((c) => c.type === "play")).toBe(false);
  });

  it("deviceReturned after an auto-pause reopens, re-queues, plays and seeks back once the engine is playing", async () => {
    localStorage.setItem("tt.settings", JSON.stringify(settings));
    const { result } = await mount();
    await call(result, (a) => a.playAt(1));
    await emit({ kind: "state", state: "playing" });
    await emit({ kind: "position", frame: 0, seconds: 42.5 });
    await emit({ kind: "deviceLost", message: "DAC unplugged" });
    expect(result.current.state).toBe("paused");

    store.statuses = [{ state: "starting" }, { state: "playing" }];
    const m = mark();
    await emit({ kind: "deviceReturned", message: "DAC is back" });
    await flush(400);
    const labels = h.invoke.mock.calls
      .slice(m)
      .map((c) => (c[0] === "engine_send" ? `send:${(c[1].cmd as Cmd).type}` : c[0]))
      .filter((l) => ["engine_running", "engine_start", "send:setQueue", "send:setQueueLoops", "send:playAt", "engine_status", "send:seek"].includes(l));
    expect(labels).toEqual(["engine_running", "engine_start", "send:setQueue", "send:setQueueLoops", "send:playAt", "engine_status", "engine_status", "send:seek"]);
    expect(cmds(m).find((c) => c.type === "playAt")).toEqual({ type: "playAt", index: 1 });
    expect(cmds(m).at(-1)).toEqual({ type: "seek", seconds: 42.5 });
    expect(named(m, "engine_start")[0]).toEqual({ config: { deviceId: "dev9", mode: "shared", dsdMode: "dop" } });
    expect(result.current.lastNotice?.message).toBe("DAC is back");
  });

  it("deviceReturned without a prior interruption restarts the output but does not resume playback", async () => {
    const { result } = await mount();
    await call(result, (a) => a.playAt(1));
    const m = mark();
    await emit({ kind: "deviceReturned", message: "DAC is back" });
    await flush(0);
    expect(named(m, "engine_start")).toHaveLength(1);
    expect(cmds(m)).toEqual([]);
  });

  it("deviceReturned does not start the engine when it is not running", async () => {
    store.running = false;
    await mount();
    const m = mark();
    await emit({ kind: "deviceReturned", message: "DAC is back" });
    await flush(0);
    expect(named(m, "engine_start")).toEqual([]);
  });

  it("reopenOutput(config) starts the engine with exactly that config and survives a start failure", async () => {
    const { result } = await mount();
    const cfg = { deviceId: "x", mode: "exclusive", dsdMode: "auto" };
    const m = mark();
    await call(result, (a) => a.reopenOutput!(cfg));
    expect(named(m, "engine_start")).toEqual([{ config: cfg }]);
    store.startRejects = true;
    const m2 = mark();
    await call(result, (a) => a.reopenOutput!(cfg));
    const logs = named(m2, "ui_log") as Array<{ event: string }>;
    expect(logs.map((l) => l.event)).toContain("engine.start_failed");
  });

  it("reopenOutput with no config normalizes an unknown mode to exclusive and defaults dsdMode to auto", async () => {
    localStorage.setItem("tt.settings", JSON.stringify({ deviceId: "d", mode: "weird" }));
    const { result } = await mount();
    const m = mark();
    await call(result, (a) => a.reopenOutput!());
    expect(named(m, "engine_start")).toEqual([{ config: { deviceId: "d", mode: "exclusive", dsdMode: "auto" } }]);
  });
});

describe("playlist edits while a track plays", () => {
  const playing = async (index: number) => {
    const r = await mount();
    await call(r.result, (a) => a.playAt(index));
    await emit({ kind: "state", state: "playing" });
    return r;
  };

  // indexAfterMove branches: [a1,a2,a3] with the playing row at `playIdx`, move(from,to).
  it.each([
    { name: "the moved row itself", playIdx: 0, from: 0, to: 2, paths: ["a2.flac", "a3.flac", "a1.flac"], expected: 2 },
    { name: "a row between from and to, moving down", playIdx: 1, from: 0, to: 2, paths: ["a2.flac", "a3.flac", "a1.flac"], expected: 0 },
    { name: "a row between to and from, moving up", playIdx: 1, from: 2, to: 0, paths: ["a3.flac", "a1.flac", "a2.flac"], expected: 2 },
    { name: "a row outside the moved range", playIdx: 0, from: 1, to: 2, paths: ["a1.flac", "a3.flac", "a2.flac"], expected: 0 },
  ])("moveItem($from -> $to) with $name playing: syncQueueOrder carries currentIndex $expected", async ({ playIdx, from, to, paths, expected }) => {
    const { result } = await playing(playIdx);
    const m = mark();
    await call(result, (a) => a.moveItem!(from, to));
    expect(cmds(m).filter((c) => c.type === "syncQueueOrder")).toEqual([{ type: "syncQueueOrder", paths, loops: [1, 1, 1], currentIndex: expected }]);
    expect(result.current.current).toBe(expected);
    expect(result.current.list.map((t) => t.path)).toEqual(paths);
  });

  it("moveItem on a playlist that is not the playing one sends nothing to the engine", async () => {
    const { result } = await playing(0);
    await call(result, (a) => a.selectPlaylist("b"));
    const m = mark();
    await call(result, (a) => a.moveItem!(0, 1));
    expect(cmds(m)).toEqual([]);
    expect(pathsOf("b")).toEqual(["b2.flac", "b1.flac"]);
  });

  it("moveItem with from === to is a no-op", async () => {
    const { result } = await playing(0);
    const m = mark();
    await call(result, (a) => a.moveItem!(1, 1));
    expect(named(m, "playlists_reorder")).toEqual([]);
  });

  it("sortItems maps the playing row through the new order", async () => {
    const { result } = await playing(0);
    const m = mark();
    await call(result, (a) => a.sortItems!([2, 0, 1]));
    expect(cmds(m).filter((c) => c.type === "syncQueueOrder")).toEqual([
      { type: "syncQueueOrder", paths: ["a3.flac", "a1.flac", "a2.flac"], loops: [1, 1, 1], currentIndex: 1 },
    ]);
    expect(result.current.current).toBe(1);
    expect(result.current.list.map((t) => t.path)).toEqual(["a3.flac", "a1.flac", "a2.flac"]);
  });

  it("sortItems keeps the loop pass on the row that follows the track", async () => {
    store.lists.a[0].loopCount = 3;
    const { result } = await playing(0);
    expect(result.current.loopPass).toEqual({ index: 0, pass: 1, total: 3 });
    await call(result, (a) => a.sortItems!([2, 1, 0]));
    expect(result.current.loopPass?.index).toBe(2);
  });

  it("sortItems after the playing track was removed only refreshes the loops", async () => {
    const { result } = await playing(1);
    await call(result, (a) => a.removeItems([1]));
    expect(result.current.state).toBe("stopped");
    const m = mark();
    await call(result, (a) => a.sortItems!([1, 0]));
    expect(cmds(m).filter((c) => c.type === "syncQueueOrder")).toEqual([]);
    expect(cmds(m)).toContainEqual({ type: "setQueueLoops", loops: [1, 1] });
  });

  it("removing the playing track stops playback, clears the track and sends updateQueue", async () => {
    const { result } = await playing(1);
    await emit({ kind: "track", path: "a2.flac", title: "Second", durationSeconds: 60 });
    await emit({ kind: "position", frame: 0, seconds: 9 });
    expect(result.current.track).not.toBeNull();
    const m = mark();
    await call(result, (a) => a.removeItems([1]));
    expect(result.current.state).toBe("stopped");
    expect(result.current.track).toBeNull();
    expect(result.current.position).toBe(0);
    expect(result.current.duration).toBe(0);
    expect(result.current.art).toBeNull();
    expect(result.current.current).toBe(-1);
    expect(cmds(m)).toEqual([{ type: "updateQueue", paths: ["a1.flac", "a3.flac"] }]);
  });

  it("removing a row above the playing track keeps playing and the index follows the track", async () => {
    const { result } = await playing(2);
    const m = mark();
    await call(result, (a) => a.removeItems([0]));
    expect(result.current.state).toBe("playing");
    expect(result.current.current).toBe(1);
    expect(cmds(m)).toEqual([{ type: "updateQueue", paths: ["a2.flac", "a3.flac"] }]);
  });

  it("after the playing track is removed, play restarts from the queue and ignores a stale pause", async () => {
    const { result } = await playing(1);
    await call(result, (a) => a.removeItems([1]));
    const m = mark();
    await call(result, (a) => a.playPause());
    expect(cmds(m)[0]).toEqual({ type: "play" });
    expect(cmds(m).at(-1)).toEqual({ type: "playAt", index: 0 });
  });
});

describe("track loop and volume", () => {
  it.each([
    { given: 500, expected: 99 },
    { given: 0, expected: 1 },
    { given: -4, expected: 1 },
    { given: 2.6, expected: 3 },
    { given: Number.NaN, expected: 1 },
  ])("setTrackLoop($given) is clamped to $expected and sent for the playing playlist", async ({ given, expected }) => {
    const { result } = await mount();
    await call(result, (a) => a.playAt(0));
    const targetRowId = rowIdOf("a", 1);
    const m = mark();
    await call(result, (a) => a.setTrackLoop!(1, given));
    expect(named(m, "playlists_set_loop")).toEqual([{ id: "a", rowId: targetRowId, loopCount: expected }]);
    expect(cmds(m)).toEqual([{ type: "setTrackLoop", index: 1, loops: expected }]);
    expect(result.current.list[1].loopCount).toBe(expected);
  });

  it("setTrackLoop on a playlist that is not playing saves the loop but sends no engine command", async () => {
    const { result } = await mount();
    await call(result, (a) => a.playAt(0));
    await call(result, (a) => a.selectPlaylist("b"));
    const targetRowId = rowIdOf("b", 0);
    const m = mark();
    await call(result, (a) => a.setTrackLoop!(0, 4));
    expect(named(m, "playlists_set_loop")).toEqual([{ id: "b", rowId: targetRowId, loopCount: 4 }]);
    expect(cmds(m)).toEqual([]);
  });

  it("reads the device volume on connect", async () => {
    localStorage.setItem("tt.settings", JSON.stringify({ deviceId: "dev9" }));
    const { result } = await mount();
    expect(named(0, "endpoint_volume_get")).toContainEqual({ deviceId: "dev9" });
    expect(result.current.volume).toBe(0.8);
  });

  it("setVolume updates the knob value and sets the mirrored device's endpoint volume", async () => {
    localStorage.setItem("tt.settings", JSON.stringify({ deviceId: "dev9" }));
    const { result } = await mount();
    const m = mark();
    await call(result, (a) => a.setVolume(0.4));
    expect(result.current.volume).toBe(0.4);
    expect(named(m, "endpoint_volume_set")).toEqual([{ deviceId: "dev9", level: 0.4 }]);
  });

  it("setVolume targets the default device (null) when no device is saved", async () => {
    const { result } = await mount();
    const m = mark();
    await call(result, (a) => a.setVolume(0.1));
    expect(named(m, "endpoint_volume_set")).toEqual([{ deviceId: null, level: 0.1 }]);
  });
});

describe("listener lifecycle", () => {
  it("unsubscribes from engine events on unmount and ignores events after it", async () => {
    const { result, unmount } = await mount();
    unmount();
    expect(h.unlisten).toHaveBeenCalledTimes(1);
    await emit({ kind: "underrun", count: 9 });
    expect(result.current.underruns).toBe(0);
  });

  it("unsubscribes even when the hook unmounts before listen() resolves", async () => {
    const { unmount } = renderHook(() => useNativeBackend());
    unmount();
    await flush(0);
    expect(h.unlisten).toHaveBeenCalledTimes(1);
  });
});
