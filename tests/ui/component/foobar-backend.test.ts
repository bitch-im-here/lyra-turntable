// FoobarBackend (useFoobarBackend): the Beefweb client hook. A fake Beefweb server sits behind the
// mocked @tauri-apps/plugin-http fetch (inTauri is true in tests), so every request the hook makes
// is recorded with its method, path and JSON body. Timers are fake: the hook polls every second.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";

const h = vi.hoisted(() => ({ fetch: vi.fn(), invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: h.fetch }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));

import { useFoobarBackend } from "../../../src/entities/playback/FoobarBackend";

type Call = { method: string; path: string; body: unknown };
type Srv = {
  down: boolean;
  artOk: boolean;
  player: Record<string, unknown>;
  playlists: Array<{ id: string; title: string; isCurrent: boolean; itemCount: number }>;
  items: Record<string, string[][]>;
  fail: Set<string>;
  created: string;
};

const BASE = "http://fb";
let srv: Srv;
let calls: Call[];

const activeItem = (over: Record<string, unknown> = {}) => ({
  playlistId: "p1",
  index: 0,
  position: 12.5,
  duration: 200,
  columns: ["Artist", "Song", "Album", "200", "C:/m/song.flac"],
  ...over,
});

const makeSrv = (): Srv => ({
  down: false,
  artOk: true,
  fail: new Set(),
  created: "newpl",
  player: {
    info: { version: "2.1.4", pluginVersion: "0.9" },
    playbackState: "stopped",
    activeItem: activeItem(),
    volume: { type: "db", min: -100, max: 0, value: -20 },
  },
  playlists: [
    { id: "p1", title: "Mix", isCurrent: true, itemCount: 2 },
    { id: "p 2", title: "Other", isCurrent: false, itemCount: 1 },
  ],
  items: {
    p1: [
      ["A", "One", "Alb", "10", "C:/m/1.flac"],
      ["B", "Two", "Alb", "20", "C:/m/2.flac"],
    ],
    "p 2": [["C", "Three", "Alb", "30", "C:/m/3.flac"]],
  },
});

const resp = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  blob: async () => new Blob(["art"]),
});

function route(method: string, path: string, body: unknown): ReturnType<typeof resp> {
  const key = `${method} ${path}`;
  if (srv.fail.has(key)) return resp(500, null);
  if (method === "GET" && path === "/player") return resp(200, { player: srv.player });
  if (method === "GET" && path === "/artwork/current") return srv.artOk ? resp(200, null) : resp(404, null);
  if (method === "GET" && path === "/playlists") return resp(200, { playlists: srv.playlists });
  const m = /^\/playlists\/(.+)\/items\/0:2000$/.exec(path);
  if (method === "GET" && m) {
    const id = decodeURIComponent(m[1]);
    return resp(200, { playlistItems: { items: (srv.items[id] || []).map((columns) => ({ columns })) } });
  }
  if (method === "POST" && path === "/playlists") {
    const cur = (body as { current: string }).current;
    srv.playlists = srv.playlists.map((p) => ({ ...p, isCurrent: p.id === cur }));
    return resp(204, null);
  }
  if (method === "POST" && path === "/playlists/add") {
    const t = (body as { title: string }).title;
    srv.playlists = [...srv.playlists, { id: srv.created, title: t, isCurrent: false, itemCount: 0 }];
    srv.items[srv.created] = [];
    return resp(200, { id: srv.created });
  }
  return resp(204, null);
}

beforeEach(() => {
  vi.useFakeTimers();
  srv = makeSrv();
  calls = [];
  h.invoke.mockReset();
  h.invoke.mockResolvedValue([0, 0]);
  h.fetch.mockReset();
  h.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (srv.down) throw new TypeError("fetch failed");
    const rest = url.slice(BASE.length);
    const [pathAndApi] = rest.split("?");
    const path = pathAndApi.replace(/^\/api/, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    if (method !== "GET") calls.push({ method, path, body });
    return route(method, path, body);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flush = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

async function mount(meter = true) {
  const r = renderHook(() => useFoobarBackend(BASE, meter));
  await flush(0);
  return r;
}

const posts = (path: string) => calls.filter((c) => c.method === "POST" && c.path === path);

describe("connection state and polling", () => {
  it("is connected and reports foobar2000 + Beefweb versions from /api/player", async () => {
    const { result } = await mount();
    expect(result.current.connected).toBe(true);
    expect(result.current.status).toBe("foobar2000 2.1.4 · Beefweb 0.9");
    expect(result.current.duration).toBe(200);
    expect(result.current.position).toBe(12.5);
  });

  it("shows the waiting status when fetch rejects, and recovers when foobar2000 comes back", async () => {
    srv.down = true;
    const { result } = await mount();
    expect(result.current.connected).toBe(false);
    expect(result.current.status).toBe("Waiting for foobar2000 + Beefweb at http://fb");
    expect(result.current.track).toBeNull();

    srv.down = false;
    await flush(1000);
    expect(result.current.connected).toBe(true);
    expect(result.current.status).toBe("foobar2000 2.1.4 · Beefweb 0.9");
  });

  it("treats an HTTP 500 from /api/player as not connected", async () => {
    srv.fail.add("GET /player");
    const { result } = await mount();
    expect(result.current.connected).toBe(false);
    expect(result.current.status).toContain("Waiting for foobar2000 + Beefweb");
  });

  it("stops polling after unmount", async () => {
    const { unmount } = await mount();
    const before = h.fetch.mock.calls.length;
    unmount();
    await flush(5000);
    expect(h.fetch.mock.calls.length).toBe(before);
  });

  it("reloads playlists and the selected list every third tick, not every tick", async () => {
    await mount();
    const listCalls = () => h.fetch.mock.calls.filter((c) => String(c[0]).includes("/api/playlists?") || String(c[0]).endsWith("/api/playlists")).length;
    const afterFirst = listCalls();
    expect(afterFirst).toBe(1);
    await flush(1000); // tick 2
    await flush(1000); // tick 3
    expect(listCalls()).toBe(afterFirst);
    await flush(1000); // tick 4 -> refresh again
    expect(listCalls()).toBe(afterFirst + 1);
  });
});

describe("track, list and volume mapping", () => {
  it("maps the active item and the playlist rows to tracks", async () => {
    const { result } = await mount();
    expect(result.current.track).toEqual({
      artist: "Artist",
      title: "Song",
      album: "Album",
      length: 200,
      key: "p1:0:Song",
      path: "C:/m/song.flac",
    });
    expect(result.current.list.map((t) => [t.title, t.length, t.key])).toEqual([
      ["One", 10, "p1:0"],
      ["Two", 20, "p1:1"],
    ]);
  });

  it("blanks a '?' artist and an album equal to the title; keeps real values", async () => {
    srv.player.activeItem = activeItem({ columns: ["?", "Same", "Same", "90", "C:/m/x.flac"] });
    const { result } = await mount();
    expect(result.current.track?.artist).toBe("");
    expect(result.current.track?.album).toBe("");
    expect(result.current.track?.length).toBe(90);
  });

  it("blanks a '?' album and falls back to the file name for a missing title", async () => {
    srv.items.p1 = [["A", "", "?", "abc", "C:/m/untitled.flac"], ["", "", "", "", ""]];
    const { result } = await mount();
    expect(result.current.list[0]).toMatchObject({ title: "C:/m/untitled.flac", album: "", length: 0, path: "C:/m/untitled.flac" });
    expect(result.current.list[1]).toMatchObject({ title: "Unknown title", artist: "", path: undefined });
  });

  it("normalizes decomposed Vietnamese text to NFC", async () => {
    const nfd = "Yến".normalize("NFD");
    srv.player.activeItem = activeItem({ columns: [nfd, nfd, "", "5", "C:/m/y.flac"] });
    const { result } = await mount();
    expect(result.current.track?.title).toBe("Yến");
    expect(result.current.track?.artist).toBe("Yến");
  });

  it("has no track when nothing is active", async () => {
    srv.player.activeItem = { index: -1 };
    const { result } = await mount();
    expect(result.current.track).toBeNull();
    expect(result.current.position).toBe(0);
  });

  it("maps a dB volume (-20 dB) to 10^(-20/40)", async () => {
    const { result } = await mount();
    expect(result.current.volume).toBeCloseTo(Math.pow(10, -20 / 40), 6);
  });

  it("maps a linear volume range to 0..1", async () => {
    srv.player.volume = { type: "linear", min: 0, max: 100, value: 25 };
    const { result } = await mount();
    expect(result.current.volume).toBeCloseTo(0.25, 6);
  });

  it("setVolume(0) posts the range minimum; setVolume(1) posts 0 dB", async () => {
    const { result } = await mount();
    await act(async () => {
      result.current.setVolume(0);
    });
    await flush(0);
    expect(posts("/player").at(-1)?.body).toEqual({ volume: -100 });
    expect(result.current.volume).toBe(0);
    await act(async () => {
      result.current.setVolume(1);
    });
    await flush(0);
    expect(posts("/player").at(-1)?.body).toEqual({ volume: 0 });
  });

  it("setVolume on a linear range posts min + v * (max - min)", async () => {
    srv.player.volume = { type: "linear", min: 10, max: 110, value: 10 };
    const { result } = await mount();
    await act(async () => {
      result.current.setVolume(0.5);
    });
    await flush(0);
    expect(posts("/player").at(-1)?.body).toEqual({ volume: 60 });
  });
});

describe("transport and playlist commands", () => {
  it("playPause / next / prev post the Beefweb endpoints", async () => {
    const { result } = await mount();
    await act(async () => {
      result.current.playPause();
      result.current.next();
      result.current.prev();
    });
    await flush(0);
    expect(posts("/player/play-pause")).toHaveLength(1);
    expect(posts("/player/next")).toHaveLength(1);
    expect(posts("/player/previous")).toHaveLength(1);
  });

  it("seek updates the position immediately and posts {position}", async () => {
    const { result } = await mount();
    await act(async () => {
      result.current.seek(42);
    });
    expect(result.current.position).toBe(42);
    await flush(0);
    expect(posts("/player").at(-1)?.body).toEqual({ position: 42 });
  });

  it("a failing POST is swallowed (no throw, no stuck state)", async () => {
    srv.fail.add("POST /player/next");
    const { result } = await mount();
    await act(async () => {
      result.current.next();
    });
    await flush(0);
    expect(posts("/player/next")).toHaveLength(1);
    expect(result.current.connected).toBe(true);
  });

  it("playAt posts /player/play/<encoded selected id>/<index>", async () => {
    srv.playlists = [{ id: "p 2", title: "Other", isCurrent: true, itemCount: 1 }];
    const { result } = await mount();
    expect(result.current.selected).toBe("p 2");
    await act(async () => {
      result.current.playAt(3);
    });
    await flush(0);
    expect(posts("/player/play/p%202/3")).toHaveLength(1);
  });

  it("playAt does nothing when no playlist is selected", async () => {
    srv.playlists = [];
    const { result } = await mount();
    expect(result.current.selected).toBeNull();
    await act(async () => {
      result.current.playAt(0);
    });
    await flush(0);
    expect(calls.filter((c) => c.path.startsWith("/player/play/"))).toHaveLength(0);
  });

  it("playIn posts to the given playlist, not the selected one", async () => {
    const { result } = await mount();
    await act(async () => {
      result.current.playIn!("p 2", 1);
    });
    await flush(0);
    expect(posts("/player/play/p%202/1")).toHaveLength(1);
  });

  it("selectPlaylist posts {current:id} and then loads that playlist's items", async () => {
    const { result } = await mount();
    await act(async () => {
      await result.current.selectPlaylist("p 2");
    });
    expect(posts("/playlists").at(-1)?.body).toEqual({ current: "p 2" });
    expect(result.current.selected).toBe("p 2");
    expect(result.current.list.map((t) => t.title)).toEqual(["Three"]);
    const getList = h.fetch.mock.calls.map((c) => String(c[0])).findLast((u) => u.includes("/items/0:2000"));
    expect(getList).toContain("/playlists/p%202/items/0:2000");
  });

  it("removeItems posts the indices to the selected playlist and reloads", async () => {
    const { result } = await mount();
    srv.items.p1 = [srv.items.p1[1]];
    await act(async () => {
      await result.current.removeItems([0]);
    });
    expect(posts("/playlists/p1/items/remove")[0].body).toEqual({ items: [0] });
    expect(result.current.list.map((t) => t.title)).toEqual(["Two"]);
  });

  it("clearPlaylist posts clear for the selected playlist and reloads", async () => {
    const { result } = await mount();
    srv.items.p1 = [];
    await act(async () => {
      await result.current.clearPlaylist();
    });
    expect(posts("/playlists/p1/clear")).toHaveLength(1);
    expect(result.current.list).toEqual([]);
  });

  it("removeItems and clearPlaylist are no-ops without a selection", async () => {
    srv.playlists = [];
    const { result } = await mount();
    await act(async () => {
      await result.current.removeItems([0]);
      await result.current.clearPlaylist();
    });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("newPlaylist posts title + setCurrent and returns the created id", async () => {
    const { result } = await mount();
    let id: string | null = null;
    await act(async () => {
      id = await result.current.newPlaylist("Fresh");
    });
    expect(id).toBe("newpl");
    expect(posts("/playlists/add")[0].body).toEqual({ title: "Fresh", setCurrent: true });
    expect(result.current.playlists.map((p) => p.title)).toContain("Fresh");
  });

  it("newPlaylist falls back to the current selection when the request fails", async () => {
    srv.fail.add("POST /playlists/add");
    const { result } = await mount();
    let id: string | null = null;
    await act(async () => {
      id = await result.current.newPlaylist("Nope");
    });
    expect(id).toBe("p1");
  });
});

describe("ensureDefault, waitForItems and clearById", () => {
  it("ensureDefault returns the existing Default Playlist without creating one", async () => {
    srv.playlists.push({ id: "d1", title: "Default Playlist", isCurrent: false, itemCount: 4 });
    const { result } = await mount();
    let r: unknown;
    await act(async () => {
      r = await result.current.ensureDefault();
    });
    expect(r).toEqual({ id: "d1", count: 4 });
    expect(posts("/playlists/add")).toHaveLength(0);
  });

  it("ensureDefault creates 'Default Playlist' (not made current) when missing", async () => {
    const { result } = await mount();
    let r: unknown;
    await act(async () => {
      r = await result.current.ensureDefault();
    });
    expect(posts("/playlists/add")[0].body).toEqual({ title: "Default Playlist", setCurrent: false });
    expect(r).toEqual({ id: "newpl", count: 0 });
  });

  it("ensureDefault returns null when the playlist cannot be created", async () => {
    srv.fail.add("POST /playlists/add");
    const { result } = await mount();
    let r: unknown = "unset";
    await act(async () => {
      r = await result.current.ensureDefault();
    });
    expect(r).toBeNull();
  });

  it("waitForItems resolves true as soon as the playlist has enough items", async () => {
    const { result } = await mount();
    let ok = false;
    await act(async () => {
      ok = await result.current.waitForItems(2);
    });
    expect(ok).toBe(true);
  });

  it("waitForItems polls until the count arrives, then reloads the list", async () => {
    const { result } = await mount();
    let done: boolean | null = null;
    await act(async () => {
      void result.current.waitForItems(3, 5000).then((v) => (done = v));
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(done).toBeNull();
    srv.playlists[0].itemCount = 3;
    srv.items.p1.push(["D", "Four", "Alb", "5", "C:/m/4.flac"]);
    await flush(300);
    expect(done).toBe(true);
    expect(result.current.list).toHaveLength(3);
  });

  it("waitForItems returns false after the timeout", async () => {
    const { result } = await mount();
    let done: boolean | null = null;
    await act(async () => {
      void result.current.waitForItems(99, 1000).then((v) => (done = v));
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(done).toBe(false);
  });

  it("waitForItems returns false when nothing is selected", async () => {
    srv.playlists = [];
    const { result } = await mount();
    let done: boolean | null = null;
    await act(async () => {
      void result.current.waitForItems(1, 600).then((v) => (done = v));
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(done).toBe(false);
  });

  it("clearById clears that playlist and reloads only when it is the selected one", async () => {
    const { result } = await mount();
    const itemGets = () => h.fetch.mock.calls.filter((c) => String(c[0]).includes("/items/0:2000")).length;
    const base = itemGets();
    await act(async () => {
      await result.current.clearById!("p 2");
    });
    expect(posts("/playlists/p%202/clear")).toHaveLength(1);
    expect(itemGets()).toBe(base);
    srv.items.p1 = [];
    await act(async () => {
      await result.current.clearById!("p1");
    });
    expect(posts("/playlists/p1/clear")).toHaveLength(1);
    expect(itemGets()).toBe(base + 1);
    expect(result.current.list).toEqual([]);
  });
});

describe("current index and playing playlist", () => {
  it("current is the active index when the playing playlist is the selected one", async () => {
    srv.player.activeItem = activeItem({ index: 1 });
    const { result } = await mount();
    expect(result.current.current).toBe(1);
    expect(result.current.playingPlaylist).toBe("p1");
  });

  it("current is -1 when the playing playlist is not the selected one", async () => {
    srv.player.activeItem = activeItem({ playlistId: "p 2", index: 0 });
    const { result } = await mount();
    expect(result.current.selected).toBe("p1");
    expect(result.current.current).toBe(-1);
    expect(result.current.playingPlaylist).toBe("p 2");
  });
});

describe("artwork", () => {
  let n = 0;
  let create: ReturnType<typeof vi.fn>;
  let revoke: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    n = 0;
    create = vi.fn(() => `blob:art-${++n}`);
    revoke = vi.fn();
    vi.stubGlobal("URL", Object.assign(function () {}, { createObjectURL: create, revokeObjectURL: revoke }));
  });

  it("turns the artwork blob into an object URL", async () => {
    const { result } = await mount();
    expect(create).toHaveBeenCalledTimes(1);
    expect(result.current.art).toBe("blob:art-1");
    expect(revoke).not.toHaveBeenCalled();
  });

  it("revokes the previous object URL when the track changes", async () => {
    const { result } = await mount();
    srv.player.activeItem = activeItem({ index: 1, columns: ["B", "Two", "Alb", "20", "C:/m/2.flac"] });
    await flush(1000);
    expect(create).toHaveBeenCalledTimes(2);
    expect(revoke).toHaveBeenCalledWith("blob:art-1");
    expect(result.current.art).toBe("blob:art-2");
  });

  it("does not refetch artwork while the same track keeps playing", async () => {
    await mount();
    await flush(3000);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("has no art when the artwork request is not ok", async () => {
    srv.artOk = false;
    const { result } = await mount();
    expect(create).not.toHaveBeenCalled();
    expect(result.current.art).toBeNull();
  });

  it("hides the art when nothing is playing", async () => {
    const { result } = await mount();
    expect(result.current.art).toBe("blob:art-1");
    srv.player.activeItem = { index: -1 };
    await flush(1000);
    expect(result.current.art).toBeNull();
  });
});

describe("level meter polling", () => {
  const meterCalls = () => h.invoke.mock.calls.filter((c) => c[0] === "endpoint_meter_get").length;

  it("does not poll the meter while stopped", async () => {
    const { result } = await mount();
    await flush(500);
    expect(meterCalls()).toBe(0);
    expect(result.current.level).toBeNull();
  });

  it("polls endpoint_meter_get while playing and clamps peaks to 0..1", async () => {
    srv.player.playbackState = "playing";
    h.invoke.mockResolvedValue([1.5, -0.25]);
    const { result } = await mount();
    await flush(0);
    expect(result.current.level).toEqual({ peakL: 1, peakR: 0, rmsL: 1, rmsR: 0 });
    const before = meterCalls();
    await flush(200);
    expect(meterCalls()).toBeGreaterThan(before);
  });

  it("mirrors the left peak to the right when only one channel is reported", async () => {
    srv.player.playbackState = "playing";
    h.invoke.mockResolvedValue([0.4]);
    const { result } = await mount();
    await flush(0);
    expect(result.current.level).toEqual({ peakL: 0.4, peakR: 0.4, rmsL: 0.4, rmsR: 0.4 });
  });

  it("treats non-finite peaks as silence", async () => {
    srv.player.playbackState = "playing";
    h.invoke.mockResolvedValue([Number.NaN, Number.NaN]);
    const { result } = await mount();
    await flush(0);
    expect(result.current.level).toEqual({ peakL: 0, peakR: 0, rmsL: 0, rmsR: 0 });
  });

  it("survives a failing meter call and keeps polling", async () => {
    srv.player.playbackState = "playing";
    h.invoke.mockRejectedValueOnce(new Error("boom")).mockResolvedValue([0.5, 0.5]);
    const { result } = await mount();
    await flush(100);
    expect(result.current.level).toEqual({ peakL: 0.5, peakR: 0.5, rmsL: 0.5, rmsR: 0.5 });
  });

  it("stops polling and clears the level when playback stops", async () => {
    srv.player.playbackState = "playing";
    h.invoke.mockResolvedValue([0.5, 0.5]);
    const { result } = await mount();
    await flush(0);
    expect(result.current.level).not.toBeNull();
    srv.player.playbackState = "paused";
    await flush(1000);
    expect(result.current.level).toBeNull();
    const before = meterCalls();
    await flush(500);
    expect(meterCalls()).toBe(before);
  });

  it("does not poll when the meter is disabled", async () => {
    srv.player.playbackState = "playing";
    const { result } = await mount(false);
    await flush(300);
    expect(meterCalls()).toBe(0);
    expect(result.current.level).toBeNull();
  });
});
