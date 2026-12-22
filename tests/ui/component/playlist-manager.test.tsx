// usePlaylistManager — startup default-playlist rules, File-menu actions (open / add /
// load / save), the foobar2000 code path, and the "show downloaded file in library" reveal.
// The Tauri surface (invoke + native dialogs) is mocked; the PlayerBackend is a fake.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import type { MutableRefObject } from "react";
import type { PlayerBackend, Track } from "../../../src/entities/playback";
import { usePlaylistManager, type AskPrompt } from "../../../src/features/playlist/usePlaylistManager";
import { S } from "../../../src/shared/i18n";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  pick: vi.fn(),
  save: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: h.pick, save: h.save }));

type Kind = "foobar" | "native";
const trk = (title: string, path?: string): Track => ({ title, artist: "", album: "", length: 1, key: title, path });

function makePlayer(over: Partial<PlayerBackend> = {}): PlayerBackend {
  return {
    connected: true,
    status: "",
    state: "stopped",
    track: null,
    position: 0,
    duration: 0,
    volume: 1,
    art: null,
    playlists: [
      { id: "mix", title: "Mixtape", isCurrent: true, itemCount: 3 },
      { id: "def", title: "Default Playlist", isCurrent: false, itemCount: 0 },
    ],
    selected: "mix",
    list: [trk("a"), trk("b"), trk("c")],
    current: -1,
    playPause: vi.fn(),
    next: vi.fn(),
    prev: vi.fn(),
    seek: vi.fn(),
    setVolume: vi.fn(),
    playAt: vi.fn(),
    selectPlaylist: vi.fn(async () => {}),
    newPlaylist: vi.fn(async () => "new"),
    removeItems: vi.fn(async () => {}),
    clearPlaylist: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
    waitForItems: vi.fn(async () => true),
    ensureDefault: vi.fn(async () => ({ id: "def", count: 0 })),
    clearById: vi.fn(async () => {}),
    playIn: vi.fn(),
    playRowIn: vi.fn(),
    playingPlaylist: null,
    ...over,
  };
}

type Ctx = {
  p: PlayerBackend;
  say: ReturnType<typeof vi.fn>;
  onAsk: ReturnType<typeof vi.fn>;
  onNavigatePlaylists: ReturnType<typeof vi.fn>;
  onShowList: ReturnType<typeof vi.fn>;
};

function mount(opts: { backend?: Kind; player?: Partial<PlayerBackend>; activePanel?: string; settle?: boolean } = {}) {
  const backend = opts.backend ?? "native";
  const p = makePlayer(opts.player);
  const pRef = { current: p } as MutableRefObject<PlayerBackend>;
  const backendRef = { current: backend } as MutableRefObject<Kind>;
  const ctx: Ctx = { p, say: vi.fn(), onAsk: vi.fn(), onNavigatePlaylists: vi.fn(), onShowList: vi.fn() };
  const props = (over: { backend?: Kind; p?: PlayerBackend; activePanel?: string } = {}) => ({
    backend: over.backend ?? backend,
    backendRef,
    p: over.p ?? p,
    pRef,
    activePanel: over.activePanel ?? opts.activePanel ?? "playlists",
    onNavigatePlaylists: ctx.onNavigatePlaylists as () => void,
    onShowList: ctx.onShowList as () => void,
    onAsk: ctx.onAsk as (a: AskPrompt) => void,
    say: ctx.say as (m: string) => void,
  });
  const hook = renderHook((pr: ReturnType<typeof props>) => usePlaylistManager(pr), { initialProps: props() });
  return { ...ctx, hook, pRef, backendRef, props };
}

/** Wait until the startup effect (ensureDefault -> maybe clear -> refresh) has fully run. */
async function booted(p: PlayerBackend) {
  await waitFor(() => expect(p.ensureDefault).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

const invokes = (cmd: string) => h.invoke.mock.calls.filter((c) => c[0] === cmd);

let touchedAnswer: boolean | null | Error = false;

beforeEach(() => {
  h.invoke.mockReset();
  h.pick.mockReset();
  h.save.mockReset();
  touchedAnswer = false;
  localStorage.clear();
  h.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "default_touched_get") {
      if (touchedAnswer instanceof Error) throw touchedAnswer;
      return touchedAnswer;
    }
    if (cmd === "playlists_add") return { firstRowId: 10, added: 1 };
    return undefined;
  });
});

describe("usePlaylistManager — startup default-playlist rules", () => {
  it("clears the default playlist when the user never touched it, it has tracks and it is not playing", async () => {
    touchedAnswer = false;
    const m = mount({ player: { ensureDefault: vi.fn(async () => ({ id: "def", count: 4 })) } });
    await booted(m.p);
    expect(m.p.clearById).toHaveBeenCalledTimes(1);
    expect(m.p.clearById).toHaveBeenCalledWith("def");
    expect(m.p.refresh).toHaveBeenCalled();
    expect(localStorage.getItem("tt.defaultTouched")).toBe("0");
  });

  it("keeps the default playlist when the user touched it", async () => {
    touchedAnswer = true;
    const m = mount({ player: { ensureDefault: vi.fn(async () => ({ id: "def", count: 4 })) } });
    await booted(m.p);
    expect(m.p.clearById).not.toHaveBeenCalled();
    expect(m.p.refresh).toHaveBeenCalled();
    expect(localStorage.getItem("tt.defaultTouched")).toBe("1");
  });

  it("does not clear an empty default playlist", async () => {
    touchedAnswer = false;
    const m = mount({ player: { ensureDefault: vi.fn(async () => ({ id: "def", count: 0 })) } });
    await booted(m.p);
    expect(m.p.clearById).not.toHaveBeenCalled();
  });

  it("does not clear the default playlist while a track from it is playing", async () => {
    touchedAnswer = false;
    const m = mount({
      player: { ensureDefault: vi.fn(async () => ({ id: "def", count: 4 })), playingPlaylist: "def", state: "playing" },
    });
    await booted(m.p);
    expect(m.p.clearById).not.toHaveBeenCalled();
  });

  it("clears it when the same playlist is only 'playing' in name but the player is stopped", async () => {
    touchedAnswer = false;
    const m = mount({
      player: { ensureDefault: vi.fn(async () => ({ id: "def", count: 2 })), playingPlaylist: "def", state: "stopped" },
    });
    await booted(m.p);
    expect(m.p.clearById).toHaveBeenCalledWith("def");
  });

  it("treats a failed settings read as touched (never deletes on an error)", async () => {
    touchedAnswer = new Error("corrupt settings");
    const m = mount({ player: { ensureDefault: vi.fn(async () => ({ id: "def", count: 4 })) } });
    await booted(m.p);
    expect(m.p.clearById).not.toHaveBeenCalled();
    expect(localStorage.getItem("tt.defaultTouched")).toBe("1");
  });

  it("with no saved flag (null) initialises it from the playlist content and does not clear", async () => {
    touchedAnswer = null;
    const m = mount({ player: { ensureDefault: vi.fn(async () => ({ id: "def", count: 4 })) } });
    await booted(m.p);
    expect(invokes("default_touched_set")).toEqual([["default_touched_set", { touched: true }]]);
    expect(localStorage.getItem("tt.defaultTouched")).toBe("1");
    expect(m.p.clearById).not.toHaveBeenCalled();
  });

  it("with no saved flag and an empty default playlist, stores 'untouched'", async () => {
    touchedAnswer = null;
    const m = mount({ player: { ensureDefault: vi.fn(async () => ({ id: "def", count: 0 })) } });
    await booted(m.p);
    expect(invokes("default_touched_set")).toEqual([["default_touched_set", { touched: false }]]);
    expect(localStorage.getItem("tt.defaultTouched")).toBe("0");
  });

  it("waits for the backend to connect before touching anything", async () => {
    const m = mount({ player: { connected: false } });
    await act(async () => {});
    expect(m.p.ensureDefault).not.toHaveBeenCalled();
    const connected = { ...m.p, connected: true };
    m.pRef.current = connected;
    m.hook.rerender(m.props({ p: connected }));
    await booted(connected);
    expect(connected.ensureDefault).toHaveBeenCalledTimes(1);
  });

  it("runs the startup logic again after switching backend", async () => {
    const m = mount();
    await booted(m.p);
    m.hook.rerender(m.props({ backend: "foobar" }));
    await waitFor(() => expect(m.p.ensureDefault).toHaveBeenCalledTimes(2));
  });
});

describe("usePlaylistManager — open / add actions (native backend)", () => {
  it("open: selects the default playlist, adds the picked files and plays the first new one", async () => {
    h.pick.mockResolvedValue(["C:/m/a.flac", "C:/m/b.flac"]);
    h.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "default_touched_get") return true;
      if (cmd === "playlists_add") return { firstRowId: 50, added: 2 };
      return undefined;
    });
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.open(); });
    expect(h.pick).toHaveBeenCalledWith(expect.objectContaining({ multiple: true, title: "Open music files" }));
    expect(m.p.selectPlaylist).toHaveBeenCalledWith("def");
    expect(invokes("playlists_add")).toEqual([["playlists_add", { id: "def", paths: ["C:/m/a.flac", "C:/m/b.flac"] }]]);
    expect(m.p.playRowIn).toHaveBeenCalledWith("def", 50);
  });

  it("open: a single picked path (string) is wrapped into a list", async () => {
    h.pick.mockResolvedValue("C:/m/one.flac");
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.open(); });
    expect(invokes("playlists_add")[0][1]).toEqual({ id: "def", paths: ["C:/m/one.flac"] });
  });

  it("open: cancelling the dialog does nothing", async () => {
    h.pick.mockResolvedValue(null);
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.open(); });
    expect(invokes("playlists_add")).toHaveLength(0);
    expect(m.p.selectPlaylist).not.toHaveBeenCalled();
    expect(m.p.playIn).not.toHaveBeenCalled();
    expect(m.say).not.toHaveBeenCalled();
  });

  it("open: does not start playback when nothing new was added (firstRowId null)", async () => {
    h.pick.mockResolvedValue(["x.flac"]);
    h.invoke.mockImplementation(async (cmd: string) => (cmd === "playlists_add" ? { firstRowId: null, added: 0 } : cmd === "default_touched_get" ? true : undefined));
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.open(); });
    expect(m.p.playRowIn).not.toHaveBeenCalled();
    expect(m.p.playIn).not.toHaveBeenCalled();
  });

  it("open: when no default playlist exists, says the backend is not ready and adds nothing", async () => {
    h.pick.mockResolvedValue(["x.flac"]);
    const m = mount({ player: { ensureDefault: vi.fn(async () => null) } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.open(); });
    expect(m.say).toHaveBeenCalledWith(S.backendNotReady);
    expect(invokes("playlists_add")).toHaveLength(0);
  });

  it("open: shows the error when playlists_add rejects, and does not play", async () => {
    h.pick.mockResolvedValue(["x.flac"]);
    h.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "playlists_add") throw new Error("disk gone");
      return cmd === "default_touched_get" ? true : undefined;
    });
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.open(); });
    expect(m.say).toHaveBeenCalledWith("Error: disk gone");
    expect(m.p.playIn).not.toHaveBeenCalled();
  });

  it("addFiles: adds to the selected playlist and toasts the count and playlist title", async () => {
    h.pick.mockResolvedValue(["a.flac", "b.flac"]);
    h.invoke.mockImplementation(async (cmd: string) => (cmd === "playlists_add" ? { firstRowId: 30, added: 2 } : cmd === "default_touched_get" ? true : undefined));
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.addFiles(); });
    expect(h.pick).toHaveBeenCalledWith(expect.objectContaining({ multiple: true, title: "Add files to playlist" }));
    expect(invokes("playlists_add")).toEqual([["playlists_add", { id: "mix", paths: ["a.flac", "b.flac"] }]]);
    expect(m.say).toHaveBeenCalledWith("Added 2 item(s) to Mixtape");
    expect(m.p.refresh).toHaveBeenCalled();
    // adding to a non-default playlist must not mark the default playlist touched
    expect(invokes("default_touched_set")).toHaveLength(0);
  });

  it("addFiles: cancelled dialog adds nothing", async () => {
    h.pick.mockResolvedValue(null);
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.addFiles(); });
    expect(invokes("playlists_add")).toHaveLength(0);
    expect(m.say).not.toHaveBeenCalled();
  });

  it("addFiles: an empty selection is ignored", async () => {
    h.pick.mockResolvedValue([]);
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.addFiles(); });
    expect(invokes("playlists_add")).toHaveLength(0);
    expect(m.say).not.toHaveBeenCalled();
  });

  it("addFolder: asks for a directory and toasts the result", async () => {
    h.pick.mockResolvedValue(["C:/Music/Album"]);
    h.invoke.mockImplementation(async (cmd: string) => (cmd === "playlists_add" ? { firstRowId: 10, added: 12 } : cmd === "default_touched_get" ? true : undefined));
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.addFolder(); });
    expect(h.pick).toHaveBeenCalledWith(expect.objectContaining({ directory: true, multiple: true, title: "Add folder to playlist" }));
    expect(invokes("playlists_add")[0][1]).toEqual({ id: "mix", paths: ["C:/Music/Album"] });
    expect(m.say).toHaveBeenCalledWith("Added 12 item(s) to Mixtape");
  });

  it("addFolder: cancelled dialog adds nothing", async () => {
    h.pick.mockResolvedValue(null);
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.addFolder(); });
    expect(invokes("playlists_add")).toHaveLength(0);
  });

  it("adding with no selected playlist says the backend is not ready", async () => {
    const m = mount({ player: { selected: null } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.addPaths(["a.flac"]); });
    expect(m.say).toHaveBeenCalledWith(S.backendNotReady);
    expect(invokes("playlists_add")).toHaveLength(0);
  });

  it("falls back to the word 'playlist' when the selected id is not in the list", async () => {
    const m = mount({ player: { selected: "ghost" } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.addPaths(["a.flac"]); });
    expect(m.say).toHaveBeenCalledWith("Added 1 item(s) to playlist");
  });

  it("shows the error and no 'Added' toast when playlists_add rejects", async () => {
    h.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "playlists_add") throw new Error("boom");
      return cmd === "default_touched_get" ? true : undefined;
    });
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.addPaths(["a.flac"]); });
    expect(m.say).toHaveBeenCalledTimes(1);
    expect(m.say).toHaveBeenCalledWith("Error: boom");
  });

  it("adding to the default playlist marks it touched (persisted)", async () => {
    const m = mount({ player: { selected: "def" } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.addPaths(["a.flac"]); });
    expect(invokes("default_touched_set")).toContainEqual(["default_touched_set", { touched: true }]);
    expect(localStorage.getItem("tt.defaultTouched")).toBe("1");
  });

  it("addPaths([]) is a no-op", async () => {
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.addPaths([]); });
    expect(invokes("playlists_add")).toHaveLength(0);
    expect(m.say).not.toHaveBeenCalled();
  });

  it("openPaths([]) is a no-op", async () => {
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.openPaths([]); });
    expect(m.p.selectPlaylist).not.toHaveBeenCalled();
  });
});

describe("usePlaylistManager — prompts (add location / new playlist)", () => {
  it("addLocation asks for a URL and adds the trimmed value", async () => {
    const m = mount();
    await booted(m.p);
    act(() => { m.hook.result.current.actions.addLocation(); });
    const ask = m.onAsk.mock.calls[0][0] as NonNullable<AskPrompt>;
    expect(ask).toMatchObject({ title: "Add location", value: "https://", ok: "Add" });
    await act(async () => { await ask.done("  http://radio.example/stream.mp3  "); });
    expect(invokes("playlists_add")).toEqual([["playlists_add", { id: "mix", paths: ["http://radio.example/stream.mp3"] }]]);
  });

  it("addLocation with a blank answer adds nothing", async () => {
    const m = mount();
    await booted(m.p);
    act(() => { m.hook.result.current.actions.addLocation(); });
    const ask = m.onAsk.mock.calls[0][0] as NonNullable<AskPrompt>;
    await act(async () => { await ask.done("   "); });
    expect(invokes("playlists_add")).toHaveLength(0);
  });

  it("newPlaylist suggests 'Playlist N+1' and creates it with the trimmed name", async () => {
    const m = mount();
    await booted(m.p);
    act(() => { m.hook.result.current.actions.newPlaylist(); });
    const ask = m.onAsk.mock.calls[0][0] as NonNullable<AskPrompt>;
    expect(ask).toMatchObject({ title: "New playlist", value: "Playlist 3", ok: "Create" });
    await act(async () => { await ask.done("  Road trip "); });
    expect(m.p.newPlaylist).toHaveBeenCalledWith("Road trip");
  });

  it("newPlaylist with a blank name falls back to 'New playlist'", async () => {
    const m = mount();
    await booted(m.p);
    act(() => { m.hook.result.current.actions.newPlaylist(); });
    const ask = m.onAsk.mock.calls[0][0] as NonNullable<AskPrompt>;
    await act(async () => { await ask.done("   "); });
    expect(m.p.newPlaylist).toHaveBeenCalledWith("New playlist");
  });
});

describe("usePlaylistManager — foobar2000 backend path", () => {
  it("addFiles uses fb_add and waits for the new items to appear", async () => {
    h.pick.mockResolvedValue(["a.flac", "b.flac"]);
    const m = mount({ backend: "foobar" });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.addFiles(); });
    expect(invokes("fb_add")).toEqual([["fb_add", { paths: ["a.flac", "b.flac"] }]]);
    expect(invokes("playlists_add")).toHaveLength(0);
    expect(m.p.waitForItems).toHaveBeenCalledWith(4); // 3 existing + 1
    expect(m.say).toHaveBeenCalledWith("Added 2 item(s) to Mixtape");
  });

  it("reports 0 added when the items never show up in foobar2000", async () => {
    h.pick.mockResolvedValue(["a.flac"]);
    const m = mount({ backend: "foobar", player: { waitForItems: vi.fn(async () => false) } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.addFiles(); });
    expect(m.say).toHaveBeenCalledWith("Added 0 item(s) to Mixtape");
  });

  it("open plays the first new item, counted from the default playlist's current size", async () => {
    h.pick.mockResolvedValue(["a.flac", "b.flac"]);
    touchedAnswer = true;
    const m = mount({ backend: "foobar", player: { ensureDefault: vi.fn(async () => ({ id: "def", count: 7 })) } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.open(); });
    expect(invokes("fb_add")).toEqual([["fb_add", { paths: ["a.flac", "b.flac"] }]]);
    expect(m.p.waitForItems).toHaveBeenCalledWith(8);
    expect(m.p.playIn).toHaveBeenCalledWith("def", 7);
  });

  it("open does not play when the items never appear", async () => {
    h.pick.mockResolvedValue(["a.flac"]);
    const m = mount({ backend: "foobar", player: { waitForItems: vi.fn(async () => false) } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.open(); });
    expect(m.p.playIn).not.toHaveBeenCalled();
  });

  it("loadPlaylist offers all playlist formats, creates a playlist named after the file and adds it", async () => {
    h.pick.mockResolvedValue("C:/lists/Road Trip.pls");
    const m = mount({ backend: "foobar" });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.loadPlaylist(); });
    const opts = h.pick.mock.calls[0][0] as { filters: { extensions: string[] }[] };
    expect(opts.filters[0].extensions).toEqual(["m3u", "m3u8", "pls", "fpl", "cue"]);
    expect(m.p.newPlaylist).toHaveBeenCalledWith("Road Trip");
    expect(invokes("fb_add")).toEqual([["fb_add", { paths: ["C:/lists/Road Trip.pls"] }]]);
    expect(invokes("playlists_import_m3u")).toHaveLength(0);
  });

  it("savePlaylist delegates to foobar2000's own command and shows no native dialog", async () => {
    const m = mount({ backend: "foobar" });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.savePlaylist(); });
    expect(invokes("fb_command")).toEqual([["fb_command", { name: "Save playlist..." }]]);
    expect(h.save).not.toHaveBeenCalled();
  });

  it("preferences opens foobar2000 preferences", async () => {
    const m = mount({ backend: "foobar" });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.preferences(); });
    expect(invokes("fb_command")).toEqual([["fb_command", { name: "Preferences" }]]);
  });
});

describe("usePlaylistManager — load / save playlist files (native backend)", () => {
  it("loadPlaylist imports the m3u, selects the new playlist and refreshes (no append)", async () => {
    h.invoke.mockImplementation(async (cmd: string) => (cmd === "playlists_import_m3u" ? "imported" : cmd === "default_touched_get" ? true : undefined));
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.loadPlaylist(); });
    expect(h.pick).not.toHaveBeenCalled();
    expect(invokes("playlists_import_m3u")).toHaveLength(1);
    expect(invokes("playlists_import_m3u")[0][1]).toBeUndefined();
    expect(m.p.selectPlaylist).toHaveBeenCalledWith("imported");
    expect(invokes("playlists_add")).toHaveLength(0);
  });

  it("loadPlaylist ignores a cancelled dialog", async () => {
    h.invoke.mockImplementation(async (cmd: string) => (cmd === "playlists_import_m3u" ? null : cmd === "default_touched_get" ? true : undefined));
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.loadPlaylist(); });
    expect(invokes("playlists_import_m3u")).toHaveLength(1);
    expect(m.p.selectPlaylist).not.toHaveBeenCalled();
    expect(m.say).not.toHaveBeenCalled();
  });

  it("loadPlaylist shows the error when the import fails", async () => {
    h.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "playlists_import_m3u") throw new Error("not a playlist");
      return cmd === "default_touched_get" ? true : undefined;
    });
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.loadPlaylist(); });
    expect(m.say).toHaveBeenCalledWith("Error: not a playlist");
    expect(m.p.selectPlaylist).not.toHaveBeenCalled();
  });

  it("savePlaylist exports the selected playlist to the chosen file and confirms", async () => {
    h.invoke.mockImplementation(async (cmd: string) => (cmd === "playlists_export_m3u" || cmd === "default_touched_get" ? true : undefined));
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.savePlaylist(); });
    expect(h.save).not.toHaveBeenCalled();
    expect(invokes("playlists_export_m3u")).toEqual([["playlists_export_m3u", { id: "mix" }]]);
    expect(m.say).toHaveBeenCalledWith(S.playlistSaved);
  });

  it("savePlaylist cancelled in the native dialog: no toast", async () => {
    h.invoke.mockImplementation(async (cmd: string) => (cmd === "playlists_export_m3u" ? false : cmd === "default_touched_get" ? true : undefined));
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.savePlaylist(); });
    expect(invokes("playlists_export_m3u")).toHaveLength(1);
    expect(m.say).not.toHaveBeenCalled();
  });

  it("savePlaylist with no selected playlist does not even open the dialog", async () => {
    const m = mount({ player: { selected: null } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.savePlaylist(); });
    expect(h.save).not.toHaveBeenCalled();
    expect(invokes("playlists_export_m3u")).toHaveLength(0);
  });

  it("savePlaylist shows the export error instead of 'Playlist saved'", async () => {
    h.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "playlists_export_m3u") throw new Error("Export failed");
      return cmd === "default_touched_get" ? true : undefined;
    });
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.savePlaylist(); });
    expect(m.say).toHaveBeenCalledTimes(1);
    expect(m.say).toHaveBeenCalledWith("Error: Export failed");
  });

  it("quit invokes quit_app", async () => {
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.actions.quit(); });
    expect(invokes("quit_app")).toHaveLength(1);
  });
});

describe("usePlaylistManager — downloads (importDownloadedFile / showDownloadedInLibrary)", () => {
  it("importDownloadedFile adds the file to the default playlist, marks it touched and toasts the stem", async () => {
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.importDownloadedFile("C:\\dl\\Some Song.flac"); });
    expect(invokes("playlists_add")).toEqual([["playlists_add", { id: "def", paths: ["C:\\dl\\Some Song.flac"] }]]);
    expect(invokes("default_touched_set")).toContainEqual(["default_touched_set", { touched: true }]);
    expect(m.say).toHaveBeenCalledWith("Added Some Song to library");
  });

  it("importDownloadedFile ignores an empty path", async () => {
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.importDownloadedFile(""); });
    expect(invokes("playlists_add")).toHaveLength(0);
    expect(m.say).not.toHaveBeenCalled();
  });

  it("importDownloadedFile does nothing when there is no default playlist", async () => {
    const m = mount({ player: { ensureDefault: vi.fn(async () => null) } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.importDownloadedFile("C:/dl/x.flac"); });
    expect(invokes("playlists_add")).toHaveLength(0);
    expect(m.say).not.toHaveBeenCalled();
  });

  const listWithPaths = [trk("one", "C:\\Music\\One.flac"), trk("two", "C:\\Music\\Two.flac"), trk("nopath")];

  it("showDownloadedInLibrary navigates, selects the default playlist and selects the matching row (case/slash-insensitive)", async () => {
    const m = mount({ player: { selected: "mix", list: listWithPaths } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.showDownloadedInLibrary("c:/music/TWO.flac"); });
    expect(m.onNavigatePlaylists).toHaveBeenCalledTimes(1);
    expect(m.onShowList).toHaveBeenCalledTimes(1);
    expect(m.p.selectPlaylist).toHaveBeenCalledWith("def");
    await waitFor(() => expect([...m.hook.result.current.sel]).toEqual([1]));
    expect(m.hook.result.current.anchor.current).toBe(1);
  });

  it("showDownloadedInLibrary does not re-select a playlist that is already selected", async () => {
    const m = mount({ player: { selected: "def", list: listWithPaths } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.showDownloadedInLibrary("C:\\Music\\One.flac"); });
    expect(m.p.selectPlaylist).not.toHaveBeenCalled();
    await waitFor(() => expect([...m.hook.result.current.sel]).toEqual([0]));
  });

  it("waits for the playlists panel to be active before selecting the row", async () => {
    const m = mount({ player: { selected: "def", list: listWithPaths }, activePanel: "settings" });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.showDownloadedInLibrary("C:\\Music\\Two.flac"); });
    expect([...m.hook.result.current.sel]).toEqual([]);
    m.hook.rerender(m.props({ activePanel: "playlists" }));
    await waitFor(() => expect([...m.hook.result.current.sel]).toEqual([1]));
  });

  it("selects nothing when the downloaded file is not in the list", async () => {
    const m = mount({ player: { selected: "def", list: listWithPaths } });
    await booted(m.p);
    await act(async () => { await m.hook.result.current.showDownloadedInLibrary("C:/Music/Missing.flac"); });
    expect([...m.hook.result.current.sel]).toEqual([]);
  });

  it("showDownloadedInLibrary ignores an empty path", async () => {
    const m = mount();
    await booted(m.p);
    await act(async () => { await m.hook.result.current.showDownloadedInLibrary(""); });
    expect(m.onNavigatePlaylists).not.toHaveBeenCalled();
  });
});

describe("usePlaylistManager — clearShown / selIsDefault", () => {
  it("clearing the default playlist marks it untouched again and clears it", async () => {
    const m = mount({ player: { selected: "def" } });
    await booted(m.p);
    expect(m.hook.result.current.selIsDefault).toBe(true);
    act(() => { m.hook.result.current.clearShown(); });
    expect(invokes("default_touched_set")).toContainEqual(["default_touched_set", { touched: false }]);
    expect(localStorage.getItem("tt.defaultTouched")).toBe("0");
    expect(m.p.clearPlaylist).toHaveBeenCalledTimes(1);
  });

  it("clearing another playlist leaves the touched flag alone", async () => {
    const m = mount({ player: { selected: "mix" } });
    await booted(m.p);
    expect(m.hook.result.current.selIsDefault).toBe(false);
    act(() => { m.hook.result.current.clearShown(); });
    expect(invokes("default_touched_set")).toHaveLength(0);
    expect(m.p.clearPlaylist).toHaveBeenCalledTimes(1);
  });

  it("resets the row selection when the selected playlist changes", async () => {
    const m = mount();
    await booted(m.p);
    act(() => { m.hook.result.current.setSel(new Set([1, 2])); m.hook.result.current.anchor.current = 2; });
    expect([...m.hook.result.current.sel]).toEqual([1, 2]);
    const other = { ...m.p, selected: "def" };
    m.pRef.current = other;
    m.hook.rerender(m.props({ p: other }));
    await waitFor(() => expect(m.hook.result.current.sel.size).toBe(0));
    expect(m.hook.result.current.anchor.current).toBe(-1);
  });
});
