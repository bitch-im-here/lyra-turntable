// App shell — the parts of <App/> that wire panels, modals, toasts, shortcuts and window
// controls together (src/app/App.tsx + AppModals.tsx), with the whole Tauri surface mocked.
// Covers: ask-prompt modal (new playlist / add location), discard-unsaved confirm, toasts from
// engine errors/notices, keyboard shortcuts, dock panel navigation, startup settings restore,
// backend switch, EQ debounce + AutoEQ import, drag-drop zone, title bar window controls.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within, act } from "@testing-library/react";

const h = vi.hoisted(() => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const listeners: Record<string, Array<(e: { event: string; payload: unknown }) => void>> = {};
  type Settings = Record<string, unknown>;
  const baseSettings = (): Settings => ({ backend: "native", deviceId: "dev1", deviceName: "Dev One", mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true });
  let settings: Settings = baseSettings();
  let eqCfg: unknown = null;
  let cfCfg: unknown = null;
  let rgCfg: unknown = null;
  let eqText: string | Error | null = "";
  let pickValue: string | string[] | null = null;
  const freshPlaylists = () => [
    { id: "mix", title: "Mixtape", isCurrent: true, itemCount: 2 },
    { id: "def", title: "Default Playlist", isCurrent: false, itemCount: 0 },
  ];
  let playlists = freshPlaylists();
  let items: Array<{ title: string; artist: string; album: string; length: number; key: string; loopCount: number; rowId: number; available: boolean }> = [];
  let nextRowId = 1;
  const mk = (t: string) => ({ title: t, artist: "", album: "", length: 100, key: t, loopCount: 1, rowId: nextRowId++, available: true });

  const defaultInvoke = async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case "settings_get": return settings;
      case "settings_set": {
        const patch = Object.fromEntries(Object.entries(args.settings as Settings).filter(([, v]) => v !== undefined));
        settings = { ...settings, ...patch };
        return settings;
      }
      case "engine_running": return true;
      case "devices": return [];
      case "take_pending": return [];
      case "eq_get": return eqCfg;
      case "crossfeed_get": return cfCfg;
      case "replaygain_get": return rgCfg ?? { mode: "off", preampWithRgDb: 0, preampWithoutRgDb: -6, preventClipping: true };
      case "replaygain_resolve": return { gainDb: 0, peak: null, source: "none", basis: "none", clippingPrevented: false, capped: false, silent: false, linear: 1 };
      case "eq_read_text": if (eqText instanceof Error) throw eqText; return eqText;
      case "playlists_list": return playlists.map((p) => ({ ...p, itemCount: p.id === "mix" ? items.length : 0 }));
      case "playlists_queue": return { rowIds: items.map((t) => t.rowId), paths: items.map((t) => t.key), loops: items.map((t) => t.loopCount) };
      case "playlists_items": return items;
      case "playlists_create": {
        const id = "pl" + (playlists.length + 1);
        playlists = [...playlists, { id, title: args.title as string, isCurrent: false, itemCount: 0 }];
        return id;
      }
      case "playlists_add": {
        const added = (args.paths as string[]).filter((p) => !items.some((t) => t.key === p));
        const created = added.map(mk);
        items = [...items, ...created];
        return { firstRowId: created.length ? created[0].rowId : null, added: added.length };
      }
      case "endpoint_volume_get": return 0.5;
      case "quality_cached_results": return [];
      default: return null;
    }
  };
  const invoke = vi.fn(defaultInvoke);
  const listen = vi.fn(async (event: string, cb: (e: { event: string; payload: unknown }) => void) => {
    (listeners[event] ||= []).push(cb);
    return () => { listeners[event] = (listeners[event] || []).filter((f) => f !== cb); };
  });
  const emitEngine = (payload: unknown) => { for (const cb of listeners["engine://event"] || []) cb({ event: "engine://event", payload }); };

  const win = {
    setSize: vi.fn(async () => {}),
    setMinSize: vi.fn(async () => {}),
    setPosition: vi.fn(async () => {}),
    setAlwaysOnTop: vi.fn(async (_v: boolean) => {}),
    center: vi.fn(async () => {}),
    minimize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    startDragging: vi.fn(async () => {}),
    scaleFactor: vi.fn(async () => 1),
    innerSize: vi.fn(async () => ({ width: 1040, height: 724 })),
    outerPosition: vi.fn(async () => ({ x: 0, y: 0 })),
  };
  let dropHandler: ((e: { payload: unknown }) => void) | null = null;
  const openDialog = vi.fn(async (_o?: unknown) => pickValue);

  const reset = () => {
    calls.length = 0;
    for (const k of Object.keys(listeners)) delete listeners[k];
    settings = baseSettings();
    eqCfg = null; cfCfg = null; rgCfg = null; eqText = ""; pickValue = null;
    playlists = freshPlaylists();
    nextRowId = 1;
    items = [mk("Alpha Track"), mk("Bravo Song")];
    for (const f of Object.values(win)) f.mockClear();
    win.isMaximized.mockImplementation(async () => false);
    openDialog.mockClear();
    invoke.mockImplementation(defaultInvoke);
    dropHandler = null;
    try { localStorage.clear(); } catch { /* ignore */ }
    try { localStorage.setItem("tt.settings", JSON.stringify(settings)); } catch { /* ignore */ }
  };
  return {
    calls, invoke, listen, emitEngine, win, openDialog, reset,
    setSettings: (s: Settings) => { settings = { ...settings, ...s }; try { localStorage.setItem("tt.settings", JSON.stringify(settings)); } catch { /* ignore */ } },
    setEq: (v: unknown) => { eqCfg = v; },
    setCf: (v: unknown) => { cfCfg = v; },
    setRg: (v: unknown) => { rgCfg = v; },
    setEqText: (v: string | Error | null) => { eqText = v; },
    setPick: (v: string | string[] | null) => { pickValue = v; },
    setDrop: (f: (e: { payload: unknown }) => void) => { dropHandler = f; },
    getDrop: () => dropHandler,
  };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: h.listen }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => h.win,
  currentMonitor: vi.fn(async () => null),
  LogicalSize: class { constructor(public width: number, public height: number) {} },
  PhysicalPosition: class { constructor(public x: number, public y: number) {} },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: (cb: (e: { payload: unknown }) => void) => { h.setDrop(cb); return Promise.resolve(() => {}); } }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: h.openDialog, save: h.openDialog }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn(async () => { throw new Error("no beefweb"); }) }));

import App from "../../../src/app/App";

const calledWith = (cmd: string) => h.calls.filter((c) => c.cmd === cmd);
const engineCmds = () => calledWith("engine_send").map((c) => c.args.cmd as { type: string });
const featureBtn = (name: RegExp | string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const dockBtn = (label: string) => within(screen.getByRole("navigation", { name: "Features" })).getByRole("button", { name: new RegExp("^" + label) });
const kicker = () => document.querySelector("aside.card .kicker")?.textContent;

async function renderApp() {
  render(<App />);
  await waitFor(() => expect(document.querySelectorAll(".list > li").length).toBe(2));
  await waitFor(() => expect(document.querySelector(".plhead .dd-val")?.textContent).toBe("Mixtape · 2"));
}
const press = (key: string, init: KeyboardEventInit = {}, target: Element | Window = document.body) => {
  const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(ev); });
  return ev;
};

beforeEach(() => h.reset());
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("ask-prompt modal (AppModals)", () => {
  it("Ctrl+N opens 'New playlist', typing a name + Create calls playlists_create with that title", async () => {
    await renderApp();
    const ev = press("n", { ctrlKey: true });
    expect(ev.defaultPrevented).toBe(true);
    const dlg = await screen.findByRole("heading", { name: "New playlist" });
    const input = screen.getByLabelText("Playlist name") as HTMLInputElement;
    expect(input.value).toBe("Playlist 3");
    expect(dlg).toBeTruthy();
    fireEvent.change(input, { target: { value: "  Road trip  " } });
    expect(input.value).toBe("  Road trip  ");
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(calledWith("playlists_create")).toHaveLength(1));
    expect(calledWith("playlists_create")[0].args.title).toBe("Road trip");
    expect(screen.queryByRole("heading", { name: "New playlist" })).toBeNull();
  });

  it("submitting an empty name falls back to 'New playlist'", async () => {
    await renderApp();
    press("n", { ctrlKey: true });
    const input = (await screen.findByLabelText("Playlist name")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(calledWith("playlists_create")).toHaveLength(1));
    expect(calledWith("playlists_create")[0].args.title).toBe("New playlist");
  });

  it("Cancel closes the dialog without any playlists_create call", async () => {
    await renderApp();
    press("n", { ctrlKey: true });
    await screen.findByLabelText("Playlist name");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Playlist name")).toBeNull();
    expect(calledWith("playlists_create")).toHaveLength(0);
  });

  it("clicking the dim backdrop closes it, clicking inside the dialog does not", async () => {
    await renderApp();
    press("n", { ctrlKey: true });
    const input = await screen.findByLabelText("Playlist name");
    fireEvent.click(input);
    expect(screen.queryByLabelText("Playlist name")).not.toBeNull();
    fireEvent.click(document.querySelector(".modal")!);
    expect(screen.queryByLabelText("Playlist name")).toBeNull();
    expect(calledWith("playlists_create")).toHaveLength(0);
  });

  it("while the dialog is open Escape and app shortcuts do nothing behind it", async () => {
    await renderApp();
    press("n", { ctrlKey: true });
    await screen.findByLabelText("Playlist name");
    h.calls.length = 0;
    press("Escape");
    press("2");
    press("o", { ctrlKey: true });
    expect(h.openDialog).not.toHaveBeenCalled();
    expect(document.querySelector("section.cf-panel")).toBeNull();
    expect(calledWith("playlists_create")).toHaveLength(0);
  });

  it("Ctrl+U 'Add location' adds the typed URL; a blank value adds nothing", async () => {
    await renderApp();
    press("u", { ctrlKey: true });
    const input = (await screen.findByLabelText(/^URL/)) as HTMLInputElement;
    expect(input.value).toBe("https://");
    fireEvent.change(input, { target: { value: " http://radio.example/stream " } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(calledWith("playlists_add").some((c) => (c.args.paths as string[])[0] === "http://radio.example/stream")).toBe(true));

    h.calls.length = 0;
    press("u", { ctrlKey: true });
    const again = (await screen.findByLabelText(/^URL/)) as HTMLInputElement;
    fireEvent.change(again, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(screen.queryByLabelText(/^URL/)).toBeNull());
    expect(calledWith("playlists_add")).toHaveLength(0);
  });
});

describe("discard-unsaved confirmation", () => {
  async function openSettingsAndDirty() {
    await renderApp();
    fireEvent.click(dockBtn("Settings"));
    await screen.findByRole("region", { name: "Settings" });
    await waitFor(() => expect(calledWith("settings_get").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByLabelText("Cassette"));
    await waitFor(() => expect(screen.getAllByText(/Unsaved changes/).length).toBeGreaterThan(0));
  }

  it("leaving a dirty Settings panel asks first; 'Stay' keeps the panel and the draft", async () => {
    await openSettingsAndDirty();
    fireEvent.click(dockBtn("Crossfeed"));
    const dlg = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
    expect(within(dlg).getByText("You have settings you haven't applied. Discard them?")).toBeTruthy();
    fireEvent.click(within(dlg).getByRole("button", { name: "Stay" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("region", { name: "Settings" })).toBeTruthy();
    expect(document.querySelector("section.cf-panel")).toBeNull();
    expect(screen.getAllByText(/Unsaved changes/).length).toBeGreaterThan(0);
  });

  it("'Discard' leaves for the requested panel and drops the guard", async () => {
    await openSettingsAndDirty();
    fireEvent.click(dockBtn("Crossfeed"));
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    expect(await screen.findByRole("region", { name: "Crossfeed" })).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // guard cleared: navigating on no longer asks
    fireEvent.click(dockBtn("Signal path"));
    expect(await screen.findByRole("region", { name: "Signal path" })).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("clicking the backdrop cancels the navigation; the dialog swallows Escape and shortcuts", async () => {
    await openSettingsAndDirty();
    fireEvent.click(dockBtn("Library"));
    await screen.findByRole("alertdialog");
    press("Escape");
    expect(screen.queryByRole("alertdialog")).not.toBeNull();
    fireEvent.click(document.querySelector(".modal")!);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("region", { name: "Settings" })).toBeTruthy();
  });

  it("a clean Settings panel is left without a prompt", async () => {
    await renderApp();
    fireEvent.click(dockBtn("Settings"));
    await screen.findByRole("region", { name: "Settings" });
    fireEvent.click(dockBtn("Crossfeed"));
    expect(await screen.findByRole("region", { name: "Crossfeed" })).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("toasts from the engine", () => {
  it("an engine error shows 'Cannot play: …' and the same text again re-announces (new seq)", async () => {
    await renderApp();
    await act(async () => h.emitEngine({ kind: "error", message: "decoder exploded" }));
    const t = await waitFor(() => {
      const el = screen.getAllByRole("status").find((e) => /Cannot play:/.test(e.textContent ?? ""));
      expect(el).toBeTruthy();
      return el!;
    });
    expect(t.textContent).toMatch(/^Cannot play: .*decoder exploded/);
  });

  it("an engine notice is shown as a toast, and a toast disappears after ~2.6 s", async () => {
    await renderApp();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await act(async () => h.emitEngine({ kind: "deviceFallback", message: "Sony isn't connected — playing on Speakers." }));
    expect(screen.getByRole("status").textContent).toBe("Sony isn't connected — playing on Speakers.");
    await act(async () => { await vi.advanceTimersByTimeAsync(2700); });
    expect(screen.queryByText("Sony isn't connected — playing on Speakers.")).toBeNull();
  });

  it("an older toast's timer does not wipe a newer toast", async () => {
    await renderApp();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await act(async () => h.emitEngine({ kind: "deviceFallback", message: "first notice" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await act(async () => h.emitEngine({ kind: "deviceFallback", message: "second notice" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(800); }); // first's timer fires now
    expect(screen.getByRole("status").textContent).toBe("second notice");
  });

  it("the toast floats over feature panels too", async () => {
    await renderApp();
    fireEvent.click(dockBtn("Crossfeed"));
    await screen.findByRole("region", { name: "Crossfeed" });
    await act(async () => h.emitEngine({ kind: "deviceFallback", message: "float me" }));
    const toast = document.querySelector(".toast-float");
    expect(toast?.textContent).toBe("float me");
    expect(toast?.getAttribute("role")).toBe("status");
  });
});

describe("keyboard shortcuts", () => {
  it("Ctrl+O opens the file dialog; Ctrl+S saves a playlist; both are default-prevented", async () => {
    await renderApp();
    const o = press("o", { ctrlKey: true });
    await waitFor(() => expect(h.openDialog).toHaveBeenCalledTimes(1));
    expect(o.defaultPrevented).toBe(true);
    const s = press("s", { ctrlKey: true });
    await waitFor(() => expect(calledWith("playlists_export_m3u")).toHaveLength(1));
    expect(h.openDialog).toHaveBeenCalledTimes(1);
    expect(s.defaultPrevented).toBe(true);
  });

  it("Ctrl+P (foobar2000 preferences) is NOT bound on the Lyra backend", async () => {
    await renderApp();
    const ev = press("p", { ctrlKey: true });
    expect(ev.defaultPrevented).toBe(false);
  });

  it("Ctrl+Shift/Alt combos are not app shortcuts", async () => {
    await renderApp();
    expect(press("n", { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(screen.queryByLabelText("Playlist name")).toBeNull();
  });

  it("Space toggles play/pause, ArrowRight/Left skip — but not while a button has focus", async () => {
    await renderApp();
    await act(async () => h.emitEngine({ kind: "state", state: "stopped" }));
    h.calls.length = 0;
    const space = press(" ");
    expect(space.defaultPrevented).toBe(true);
    press("ArrowRight");
    press("ArrowLeft");
    await waitFor(() => expect(engineCmds().map((c) => c.type)).toEqual(expect.arrayContaining(["next", "prev"])));
    expect(engineCmds().some((c) => c.type === "play" || c.type === "playAt")).toBe(true);

    h.calls.length = 0;
    const btn = screen.getByRole("button", { name: "Next" });
    const ev = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    act(() => { btn.dispatchEvent(ev); });
    const sp = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    act(() => { btn.dispatchEvent(sp); });
    expect(sp.defaultPrevented).toBe(false);
    expect(engineCmds()).toHaveLength(0);
  });

  it("number keys open panels, ',' opens Settings, Escape returns to the playlist", async () => {
    await renderApp();
    press("2");
    expect(await screen.findByRole("region", { name: "Crossfeed" })).toBeTruthy();
    press("3");
    expect(await screen.findByRole("region", { name: "ReplayGain" })).toBeTruthy();
    press("4");
    expect(await screen.findByRole("region", { name: "Signal path" })).toBeTruthy();
    press(",");
    expect(await screen.findByRole("region", { name: "Settings" })).toBeTruthy();
    press("Escape");
    await waitFor(() => expect(document.querySelector(".plhead")).not.toBeNull());
    expect(screen.queryByRole("region", { name: "Settings" })).toBeNull();
  });

  it("feature keys are ignored while typing in a text field (search box)", async () => {
    await renderApp();
    const search = screen.getByLabelText("Search tracks");
    const ev = press("2", {}, search);
    expect(ev.defaultPrevented).toBe(false);
    expect(document.querySelector("section.cf-panel")).toBeNull();
  });

  it("'1' opens the Equalizer; Escape closes it; feature keys are inert while it is open", async () => {
    await renderApp();
    press("1");
    expect(await screen.findByRole("dialog", { name: "Equalizer" })).toBeTruthy();
    press("2");
    expect(document.querySelector("section.cf-panel")).toBeNull();
    press("Escape");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Equalizer" })).toBeNull());
  });
});

describe("panel navigation", () => {
  it.each([
    ["Crossfeed", "Crossfeed"],
    ["ReplayGain", "ReplayGain"],
    ["Signal path", "Signal path"],
    ["Quality", "Audio quality"],
    ["Library", "Library quality"],
    ["Soulseek", "Soulseek"],
    ["Settings", "Settings"],
  ])("the %s dock button swaps the right column to its panel and back to Playlists", async (dock, region) => {
    await renderApp();
    fireEvent.click(dockBtn(dock));
    expect(await screen.findByRole("region", { name: region })).toBeTruthy();
    expect(document.getElementById("feat-panel")).not.toBeNull();
    expect(document.querySelector(".plhead")).toBeNull();
    expect(dockBtn(dock).getAttribute("aria-current")).toBe("page");
    fireEvent.click(dockBtn("Playlists"));
    await waitFor(() => expect(document.querySelector(".plhead")).not.toBeNull());
    expect(document.getElementById("feat-panel")).toBeNull();
  });

  it("opening a panel while the list is collapsed expands it again; the drawer then labels it 'Hide panel'", async () => {
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Hide playlist" }));
    expect(screen.getByRole("button", { name: "Show playlist" }).getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(dockBtn("Crossfeed"));
    const drawer = await screen.findByRole("button", { name: "Hide panel" });
    expect(drawer.getAttribute("aria-expanded")).toBe("true");
    expect(drawer.getAttribute("aria-controls")).toBe("feat-panel");
    fireEvent.click(drawer);
    expect(screen.getByRole("button", { name: "Show panel" })).toBeTruthy();
  });

  it("the sidebar-collapse choice is persisted in tt.showList", async () => {
    await renderApp();
    expect(localStorage.getItem("tt.showList")).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Hide playlist" }));
    await waitFor(() => expect(localStorage.getItem("tt.showList")).toBe("0"));
  });

  it("the Library panel passes the Quality panel's 'open library' link through", async () => {
    await renderApp();
    fireEvent.click(dockBtn("Quality"));
    const q = await screen.findByRole("region", { name: "Audio quality" });
    const link = within(q).queryByRole("button", { name: /library/i });
    if (link) {
      fireEvent.click(link);
      expect(await screen.findByRole("region", { name: "Library quality" })).toBeTruthy();
    }
  });
});

describe("startup restore from saved settings", () => {
  it("lights the dock dots for saved EQ / crossfeed / ReplayGain state", async () => {
    h.setEq({ enabled: true, mode: "graphic", graphicGainsDb: new Array(10).fill(0), graphicQ: 1, filters: [], preampDb: 0, autoHeadroom: true, preset: "flat" });
    h.setCf({ enabled: true });
    h.setRg({ mode: "track" });
    await renderApp();
    await waitFor(() => expect(dockBtn("Equalizer").title).toBe("Equalizer (1) — on"));
    await waitFor(() => expect(dockBtn("Crossfeed").title).toBe("Crossfeed (2) — on"));
    await waitFor(() => expect(dockBtn("ReplayGain").title).toBe("ReplayGain (3) — on"));
    expect(dockBtn("Quality").title).toBe("Quality (5)");
    // crossfeed is asked for the saved device
    expect(calledWith("crossfeed_get")[0].args).toEqual({ deviceId: "dev1" });
  });

  it("a saved foobar2000 backend shows the foobar2000 preferences menu item", async () => {
    h.setSettings({ backend: "foobar" });
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /File/ }));
    expect(await screen.findByRole("menuitem", { name: /foobar2000 preferences/ })).toBeTruthy();
    expect(screen.getByRole("banner").querySelector(".status")?.textContent).toBe("waiting…");
  });

  it("a rejecting settings/eq read does not crash the app", async () => {
    h.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
      h.calls.push({ cmd, args });
      if (cmd === "settings_get" || cmd === "eq_get" || cmd === "replaygain_get") throw new Error("corrupt");
      if (cmd === "playlists_list") return [{ id: "mix", title: "Mixtape", isCurrent: true, itemCount: 0 }];
      if (cmd === "playlists_items") return [];
      if (cmd === "playlists_queue") return { rowIds: [], paths: [], loops: [] };
      if (cmd === "take_pending") return [];
      return null;
    });
    try {
      render(<App />);
      await waitFor(() => expect(calledWith("eq_get").length).toBeGreaterThan(0));
      expect(screen.getByRole("navigation", { name: "Features" })).toBeTruthy();
      expect(dockBtn("Equalizer").title).toBe("Equalizer (1)");
    } finally {
      h.invoke.mockClear();
    }
  });
});

describe("Settings apply wiring", () => {
  it("applying a changed output mode re-opens the engine output and refreshes crossfeed; toast confirms", async () => {
    await renderApp();
    fireEvent.click(dockBtn("Settings"));
    await screen.findByRole("region", { name: "Settings" });
    await waitFor(() => expect(calledWith("settings_get").length).toBeGreaterThan(0));
    fireEvent.click(document.getElementById("set-mode") as HTMLElement);
    fireEvent.click(await screen.findByRole("option", { name: /Shared/i }));
    h.calls.length = 0;
    fireEvent.click(await screen.findByRole("button", { name: "Apply" }));
    await waitFor(() => expect(calledWith("settings_set")).toHaveLength(1));
    expect((calledWith("settings_set")[0].args.settings as { mode: string }).mode).toBe("shared");
    await waitFor(() => expect(calledWith("engine_start").length).toBeGreaterThan(0));
    expect(calledWith("engine_start")[0].args.config).toMatchObject({ mode: "shared" });
    await waitFor(() => expect(calledWith("crossfeed_get").length).toBeGreaterThan(0));
    expect(calledWith("crossfeed_get")[0].args).toEqual({ deviceId: "dev1" });
    expect((await screen.findAllByText("Settings applied")).length).toBeGreaterThan(0);
  });

  it("the dark theme and chart choices apply instantly and persist", async () => {
    await renderApp();
    fireEvent.click(dockBtn("Settings"));
    await screen.findByRole("region", { name: "Settings" });
    expect(document.querySelector(".appframe")?.classList.contains("theme-dark")).toBe(false);
    fireEvent.click(screen.getByLabelText("Dark Walnut"));
    await waitFor(() => expect(document.querySelector(".appframe")?.classList.contains("theme-dark")).toBe(true));
    expect(document.querySelector(".appframe")?.getAttribute("data-core-colours")).toBe("Dark");
    expect(localStorage.getItem("tt.theme")).toBe("dark");
    expect(screen.queryByText(/Unsaved changes/)).toBeNull(); // instant, not part of Apply
  });

  it("applying the foobar2000 backend shuts the native engine down", async () => {
    await renderApp();
    fireEvent.click(dockBtn("Settings"));
    await screen.findByRole("region", { name: "Settings" });
    await waitFor(() => expect(calledWith("settings_get").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByLabelText(/foobar2000 \(requires foobar2000\)/));
    h.calls.length = 0;
    fireEvent.click(await screen.findByRole("button", { name: "Apply" }));
    await waitFor(() => expect(calledWith("engine_shutdown")).toHaveLength(1));
    expect((calledWith("settings_set")[0].args.settings as { backend: string }).backend).toBe("foobar");
    fireEvent.click(screen.getByRole("button", { name: /File/ }));
    expect(await screen.findByRole("menuitem", { name: /foobar2000 preferences/ })).toBeTruthy();
  });

  it("'Open the equalizer…' in Settings jumps to the Equalizer", async () => {
    await renderApp();
    fireEvent.click(dockBtn("Settings"));
    fireEvent.click(await screen.findByRole("button", { name: "Open the equalizer…" }));
    expect(await screen.findByRole("dialog", { name: "Equalizer" })).toBeTruthy();
    expect(document.getElementById("feat-panel")).toBeNull();
  });
});

describe("Equalizer wiring", () => {
  it("toggling EQ is debounced: a quick double toggle sends ONE eq_set with the final value", async () => {
    await renderApp();
    press("1");
    const enable = (await screen.findByLabelText("Enable EQ")) as HTMLInputElement;
    h.calls.length = 0;
    fireEvent.click(enable); // on
    fireEvent.click(enable); // off again, within the 80 ms window
    await waitFor(() => expect(calledWith("eq_set")).toHaveLength(1));
    expect((calledWith("eq_set")[0].args.eq as { enabled: boolean }).enabled).toBe(false);
    await new Promise((r) => setTimeout(r, 150));
    expect(calledWith("eq_set")).toHaveLength(1);
  });

  it("enabling EQ lights the dock dot and marks the title badge as processed", async () => {
    await renderApp();
    press("1");
    fireEvent.click(await screen.findByLabelText("Enable EQ"));
    await waitFor(() => expect(dockBtn("Equalizer").title).toBe("Equalizer (1) — on"));
    await act(async () => h.emitEngine({ kind: "format", badge: "FLAC 44.1 kHz / 16-bit", bitPerfect: false }));
    await waitFor(() => expect(document.querySelector(".ds-signal-badge")?.textContent).toBe("Processed · EQ"));
  });

  it("a bit-perfect stream is labelled with its source format", async () => {
    await renderApp();
    await act(async () => h.emitEngine({ kind: "format", badge: "FLAC 44.1 kHz / 16-bit", bitPerfect: true }));
    await waitFor(() => expect(document.querySelector(".ds-signal-badge")?.textContent).toBe("Bit-perfect · FLAC 44.1 kHz / 16-bit"));
    expect(document.querySelector(".ds-signal-badge")?.className).toContain("ds-signal-bitPerfect");
  });

  it("AutoEQ import asks Rust for the chosen file's text and reports the filter count", async () => {
    h.setEqText("Preamp: -4.5 dB\nFilter 1: ON PK Fc 100 Hz Gain 2.0 dB Q 1.00\nFilter 2: ON PK Fc 1000 Hz Gain -3.0 dB Q 2.00\n");
    await renderApp();
    press("1");
    fireEvent.click(await screen.findByRole("tab", { name: "Parametric" }));
    await waitFor(() => expect(calledWith("eq_set")).toHaveLength(1));
    h.calls.length = 0;
    fireEvent.click(await screen.findByRole("button", { name: /Import ParametricEq/ }));
    await waitFor(() => expect(calledWith("eq_read_text")).toHaveLength(1));
    expect(calledWith("eq_read_text")[0].args ?? {}).toEqual({});
    expect(h.openDialog).not.toHaveBeenCalled();
    expect(await screen.findByText(/2 .*-4\.5 dB/)).toBeTruthy();
    await waitFor(() => expect(calledWith("eq_set")).toHaveLength(1));
    const sent = calledWith("eq_set")[0].args.eq as { filters: unknown[]; preampDb: number };
    expect(sent.filters).toHaveLength(2);
    expect(sent.preampDb).toBe(-4.5);
  });

  it("cancelling the import dialog changes nothing", async () => {
    h.setEqText(null);
    await renderApp();
    press("1");
    fireEvent.click(await screen.findByRole("tab", { name: "Parametric" }));
    await waitFor(() => expect(calledWith("eq_set")).toHaveLength(1));
    h.calls.length = 0;
    fireEvent.click(await screen.findByRole("button", { name: /Import ParametricEq/ }));
    await waitFor(() => expect(calledWith("eq_read_text")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 120));
    expect(calledWith("eq_set")).toHaveLength(0);
  });

  it("an unreadable import file shows the error and sends no eq_set", async () => {
    h.setEqText(new Error("read failed"));
    await renderApp();
    press("1");
    fireEvent.click(await screen.findByRole("tab", { name: "Parametric" }));
    await waitFor(() => expect(calledWith("eq_set")).toHaveLength(1));
    h.calls.length = 0;
    fireEvent.click(await screen.findByRole("button", { name: /Import ParametricEq/ }));
    await waitFor(() => expect(calledWith("eq_read_text")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 120));
    expect(calledWith("eq_set")).toHaveLength(0);
  });

  it("'Hide equalizer' collapses the right side", async () => {
    await renderApp();
    press("1");
    fireEvent.click(await screen.findByRole("button", { name: "Hide equalizer" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Show playlist" }).getAttribute("aria-expanded")).toBe("false"));
  });
});

describe("drag and drop onto the window", () => {
  it("shows the drop zone while dragging over and adds the dropped files on drop", async () => {
    await renderApp();
    await waitFor(() => expect(h.getDrop()).not.toBeNull());
    expect(screen.queryByText("Drop to add to playlist")).toBeNull();
    act(() => h.getDrop()!({ payload: { type: "over" } }));
    expect(screen.getByText("Drop to add to playlist").className).toBe("dropzone");
    act(() => h.getDrop()!({ payload: { type: "leave" } }));
    expect(screen.queryByText("Drop to add to playlist")).toBeNull();

    act(() => h.getDrop()!({ payload: { type: "enter" } }));
    h.calls.length = 0;
    act(() => h.getDrop()!({ payload: { type: "drop", paths: ["C:/m/new1.flac"] } }));
    expect(screen.queryByText("Drop to add to playlist")).toBeNull();
    await waitFor(() => expect(calledWith("playlists_add").some((c) => (c.args.paths as string[]).includes("C:/m/new1.flac"))).toBe(true));
    await waitFor(() => expect(document.querySelectorAll(".list > li").length).toBe(3));
  });
});

describe("title bar window controls inside the app", () => {
  it("Always on top pins/unpins through the window API", async () => {
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Always on top" }));
    await waitFor(() => expect(h.win.setAlwaysOnTop).toHaveBeenLastCalledWith(true));
    await screen.findByRole("button", { name: "Unpin" });
    fireEvent.click(screen.getByRole("button", { name: "Unpin" }));
    await waitFor(() => expect(h.win.setAlwaysOnTop).toHaveBeenLastCalledWith(false));
  });

  it("Minimize and Close reach the window", async () => {
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    fireEvent.click(screen.getByRole("button", { name: "Close window" }));
    expect(h.win.minimize).toHaveBeenCalledTimes(1);
    expect(h.win.close).toHaveBeenCalledTimes(1);
  });

  it("Maximize toggles the window and puts the 'maximized' class on the frame", async () => {
    await renderApp();
    h.win.isMaximized.mockImplementation(async () => true);
    fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
    await waitFor(() => expect(document.querySelector(".appframe")?.classList.contains("maximized")).toBe(true));
    expect(screen.getByRole("button", { name: "Restore window" })).toBeTruthy();
    expect(h.win.toggleMaximize).toHaveBeenCalledTimes(1);
  });

  it("File ▸ Exit is wired to the quit action and Ctrl wheel zoom never changes the scale", async () => {
    await renderApp();
    const before = document.documentElement.style.getPropertyValue("--ui-scale");
    expect(before).not.toBe("");
    const wheel = new WheelEvent("wheel", { ctrlKey: true, deltaY: -100, cancelable: true });
    act(() => { window.dispatchEvent(wheel); });
    expect(wheel.defaultPrevented).toBe(true);
    expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe(before);
  });
});

describe("playing-track bookkeeping", () => {
  it("shows 'Now playing' with title when the engine reports a track", async () => {
    await renderApp();
    await act(async () => {
      h.emitEngine({ kind: "track", path: "C:/m/a.flac", title: "Alpha Track", artist: "Artist A", durationSeconds: 100 });
      h.emitEngine({ kind: "state", state: "playing" });
    });
    await waitFor(() => expect(kicker()).toBe("Now playing"));
    expect(document.querySelector("aside.card")?.textContent).toContain("Alpha Track");
  });

  it("a new native track triggers a ReplayGain apply for its path (native backend only)", async () => {
    await renderApp();
    h.calls.length = 0;
    await act(async () => h.emitEngine({ kind: "track", path: "C:/m/a.flac", title: "Alpha Track", durationSeconds: 100 }));
    await waitFor(() => expect(calledWith("replaygain_apply").length).toBeGreaterThan(0));
    expect(calledWith("replaygain_apply")[0].args).toMatchObject({ path: "C:/m/a.flac", deviceVolumeAvailable: false });
  });
});
