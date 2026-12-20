// useWindowShell — the frameless-window shell. The window has ONE fixed size: user zoom is
// blocked, the aspect ratio is locked, the startup size is fitted once to the monitor work
// area (shrunk only when that area is small), and the window re-fits only when the right
// panel opens/collapses. Also: frameless drag, "Open with" batching, OS file drops, controls.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

const h = vi.hoisted(() => {
  const win = {
    setSize: vi.fn(async (..._a: unknown[]) => {}),
    setMinSize: vi.fn(async (..._a: unknown[]) => {}),
    setPosition: vi.fn(async (..._a: unknown[]) => {}),
    setAlwaysOnTop: vi.fn(async (..._a: unknown[]) => {}),
    center: vi.fn(async () => {}),
    minimize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    startDragging: vi.fn(async () => {}),
    scaleFactor: vi.fn(async () => 1),
    innerSize: vi.fn(async () => ({ width: 1000, height: 800 })),
    outerPosition: vi.fn(async () => ({ x: 100, y: 50 })),
  };
  const currentMonitor = vi.fn(async (): Promise<unknown> => null);
  const invoke = vi.fn(async (cmd: string, _args?: Record<string, unknown>): Promise<unknown> => (cmd === "take_pending" ? [] : null));
  const eventHandlers: Record<string, (e: { payload: unknown }) => void> = {};
  const unlistenEvent = vi.fn();
  const listen = vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    eventHandlers[name] = cb;
    return unlistenEvent;
  });
  let dropHandler: ((e: { payload: unknown }) => void) | null = null;
  const unlistenDrop = vi.fn();
  const onDragDropEvent = vi.fn((cb: (e: { payload: unknown }) => void) => {
    dropHandler = cb;
    return Promise.resolve(unlistenDrop);
  });
  return { win, currentMonitor, invoke, eventHandlers, unlistenEvent, listen, onDragDropEvent, unlistenDrop, getDrop: () => dropHandler };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: h.listen }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => h.win,
  currentMonitor: h.currentMonitor,
  LogicalSize: class { constructor(public width: number, public height: number) {} },
  PhysicalPosition: class { constructor(public x: number, public y: number) {} },
}));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: h.onDragDropEvent }) }));

import { useWindowShell } from "../../../src/app/useWindowShell";
import {
  DEFAULT_WIN_H,
  DEFAULT_WIN_W,
  LAYOUT,
  MIN_WIN_H,
  computeDynamicWindowSize,
  tightAspectFor,
  windowWidthForHeight,
} from "../../../src/app/windowSizing";

type Opts = { openPaths: (p: string[]) => Promise<void>; addPaths: (p: string[]) => Promise<void>; onDropping: (a: boolean) => void; rightOpen: boolean };
const mkOpts = (o: Partial<Opts> = {}): Opts => ({
  openPaths: vi.fn(async () => {}),
  addPaths: vi.fn(async () => {}),
  onDropping: vi.fn(),
  rightOpen: true,
  ...o,
});
const lastCall = (m: { mock: { calls: unknown[][] } }) => m.mock.calls[m.mock.calls.length - 1];
const size = (m: { mock: { calls: unknown[][] } }) => lastCall(m)[0] as { width: number; height: number };
const flush = async () => { await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); }); };

function mount(o: Partial<Opts> = {}) {
  const opts = mkOpts(o);
  const hook = renderHook((p: Opts) => useWindowShell(p), { initialProps: opts });
  return { opts, ...hook };
}

beforeEach(() => {
  for (const f of Object.values(h.win)) f.mockClear();
  h.win.isMaximized.mockImplementation(async () => false);
  h.win.scaleFactor.mockImplementation(async () => 1);
  h.win.innerSize.mockImplementation(async () => ({ width: 1000, height: 800 }));
  h.win.outerPosition.mockImplementation(async () => ({ x: 100, y: 50 }));
  h.currentMonitor.mockReset();
  h.currentMonitor.mockResolvedValue(null);
  h.invoke.mockClear();
  h.invoke.mockImplementation(async (cmd: string) => (cmd === "take_pending" ? [] : null));
  h.listen.mockClear();
  h.unlistenEvent.mockClear();
  h.unlistenDrop.mockClear();
  h.onDragDropEvent.mockClear();
  for (const k of Object.keys(h.eventHandlers)) delete h.eventHandlers[k];
});
afterEach(() => { vi.useRealTimers(); });

describe("zoom is blocked (fixed window size)", () => {
  it.each([
    ["+", {}], ["=", {}], ["-", {}], ["_", {}], ["0", {}],
    ["x", { code: "NumpadAdd" }], ["x", { code: "NumpadSubtract" }], ["x", { code: "Numpad0" }],
  ])("Ctrl+%s %j is default-prevented", async (key, extra) => {
    mount();
    await flush();
    const ev = new KeyboardEvent("keydown", { key, ctrlKey: true, cancelable: true, ...extra });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });

  it("Cmd (meta) +/- is blocked too", async () => {
    mount();
    await flush();
    const ev = new KeyboardEvent("keydown", { key: "=", metaKey: true, cancelable: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });

  it("other keys are untouched: plain +, Ctrl+A, and AltGr-style Ctrl+Alt+0", async () => {
    mount();
    await flush();
    for (const init of [{ key: "+" }, { key: "a", ctrlKey: true }, { key: "0", ctrlKey: true, altKey: true }]) {
      const ev = new KeyboardEvent("keydown", { cancelable: true, ...init });
      window.dispatchEvent(ev);
      expect(ev.defaultPrevented, JSON.stringify(init)).toBe(false);
    }
  });

  it("Ctrl+wheel (and Cmd+wheel) is prevented; a plain wheel scrolls normally", async () => {
    mount();
    await flush();
    const ctrl = new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, cancelable: true });
    const meta = new WheelEvent("wheel", { deltaY: -100, metaKey: true, cancelable: true });
    const plain = new WheelEvent("wheel", { deltaY: -100, cancelable: true });
    window.dispatchEvent(ctrl);
    window.dispatchEvent(meta);
    window.dispatchEvent(plain);
    expect(ctrl.defaultPrevented).toBe(true);
    expect(meta.defaultPrevented).toBe(true);
    expect(plain.defaultPrevented).toBe(false);
  });

  it("removes its zoom, context-menu and drag listeners on unmount", async () => {
    const { unmount } = mount();
    await flush();
    unmount();
    const key = new KeyboardEvent("keydown", { key: "=", ctrlKey: true, cancelable: true });
    const wheel = new WheelEvent("wheel", { ctrlKey: true, cancelable: true });
    const ctx = new MouseEvent("contextmenu", { cancelable: true });
    window.dispatchEvent(key);
    window.dispatchEvent(wheel);
    window.dispatchEvent(ctx);
    expect(key.defaultPrevented).toBe(false);
    expect(wheel.defaultPrevented).toBe(false);
    expect(ctx.defaultPrevented).toBe(false);
  });

  it("the native context menu is suppressed while mounted", async () => {
    mount();
    await flush();
    const ctx = new MouseEvent("contextmenu", { cancelable: true });
    window.dispatchEvent(ctx);
    expect(ctx.defaultPrevented).toBe(true);
  });
});

describe("startup sizing", () => {
  it("fits the window to the monitor work area once and locks the aspect ratio and minimum size", async () => {
    h.currentMonitor.mockResolvedValue({ workArea: { size: { width: 2560, height: 1400 } }, size: { width: 2560, height: 1440 }, scaleFactor: 1 });
    mount();
    await flush();
    const want = computeDynamicWindowSize({ workWidth: 2560, workHeight: 1400, scaleFactor: 1 }, true);
    expect(size(h.win.setSize)).toMatchObject(want);
    expect(h.win.setSize).toHaveBeenCalledTimes(1);
    const aspect = tightAspectFor(true);
    expect(h.invoke).toHaveBeenCalledWith("window_set_aspect", { ratio: aspect });
    expect(size(h.win.setMinSize)).toMatchObject({ width: Math.round(aspect * (MIN_WIN_H - LAYOUT.titlebar)), height: MIN_WIN_H });
    expect(h.win.center).toHaveBeenCalledTimes(1);
  });

  it("small work area fallback: the window is shrunk so it fits inside the work area", async () => {
    h.currentMonitor.mockResolvedValue({ workArea: { size: { width: 800, height: 600 } }, scaleFactor: 1 });
    mount();
    await flush();
    const s = size(h.win.setSize);
    expect(s.width).toBeLessThanOrEqual(800);
    expect(s.height).toBeLessThanOrEqual(600);
    expect(s).toMatchObject(computeDynamicWindowSize({ workWidth: 800, workHeight: 600, scaleFactor: 1 }, true));
  });

  it("uses the monitor size when there is no work area, and divides by the scale factor", async () => {
    h.currentMonitor.mockResolvedValue({ size: { width: 3000, height: 2000 }, scaleFactor: 2 });
    mount();
    await flush();
    expect(size(h.win.setSize)).toMatchObject(computeDynamicWindowSize({ workWidth: 3000, workHeight: 2000, scaleFactor: 2 }, true));
  });

  it.each([
    ["no monitor reported", () => h.currentMonitor.mockResolvedValue(null)],
    ["monitor lookup rejects", () => h.currentMonitor.mockRejectedValue(new Error("no monitor"))],
  ])("falls back to the default size when %s", async (_n, arrange) => {
    arrange();
    mount();
    await flush();
    expect(size(h.win.setSize)).toMatchObject({ width: DEFAULT_WIN_W, height: DEFAULT_WIN_H });
  });

  it("starts at the collapsed width when the right panel is closed", async () => {
    mount({ rightOpen: false });
    await flush();
    expect(size(h.win.setSize)).toMatchObject({ width: windowWidthForHeight(DEFAULT_WIN_H, false), height: DEFAULT_WIN_H });
    expect(h.invoke).toHaveBeenCalledWith("window_set_aspect", { ratio: tightAspectFor(false) });
  });

  it("a failing setSize is swallowed and later panel toggles still re-fit (startup marked done)", async () => {
    h.win.setSize.mockRejectedValueOnce(new Error("denied"));
    const { rerender, opts } = mount();
    await flush();
    h.win.setSize.mockClear();
    rerender({ ...opts, rightOpen: false });
    await flush();
    expect(h.win.setSize).toHaveBeenCalledTimes(1);
  });
});

describe("re-fit when the right panel opens or collapses", () => {
  it("collapsing re-locks the aspect, keeps the height and narrows the width, re-centring horizontally", async () => {
    h.currentMonitor.mockResolvedValue({ workArea: { position: { x: 0, y: 0 }, size: { width: 4000, height: 2000 } }, scaleFactor: 1 });
    const { rerender, opts } = mount({ rightOpen: true });
    await flush();
    h.invoke.mockClear();
    h.win.setSize.mockClear();
    rerender({ ...opts, rightOpen: false });
    await flush();
    const aspect = tightAspectFor(false);
    expect(h.invoke).toHaveBeenCalledWith("window_set_aspect", { ratio: aspect });
    expect(size(h.win.setMinSize).width).toBe(Math.round(aspect * (MIN_WIN_H - LAYOUT.titlebar)));
    expect(size(h.win.setSize)).toMatchObject({ width: windowWidthForHeight(800, false), height: 800 });
    const nextW = windowWidthForHeight(800, false);
    const pos = lastCall(h.win.setPosition)[0] as { x: number; y: number };
    expect(pos).toMatchObject({ x: Math.round(100 + (1000 - nextW) / 2), y: 50 });
  });

  it("does nothing when rightOpen is unchanged", async () => {
    const { rerender, opts } = mount({ rightOpen: true });
    await flush();
    h.win.setSize.mockClear();
    h.invoke.mockClear();
    rerender({ ...opts });
    await flush();
    expect(h.win.setSize).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalledWith("window_set_aspect", expect.anything());
  });

  it("a maximized window keeps its size (only the aspect/min size are refreshed)", async () => {
    const { rerender, opts } = mount({ rightOpen: true });
    await flush();
    h.win.setSize.mockClear();
    h.win.isMaximized.mockImplementation(async () => true);
    rerender({ ...opts, rightOpen: false });
    await flush();
    expect(h.win.setSize).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledWith("window_set_aspect", { ratio: tightAspectFor(false) });
  });

  it("never grows wider than 94% of a small work area; height is derived from the clamped width", async () => {
    h.currentMonitor.mockResolvedValue({ workArea: { position: { x: 0, y: 0 }, size: { width: 700, height: 900 } }, scaleFactor: 1 });
    const { rerender, opts } = mount({ rightOpen: false });
    await flush();
    h.win.setSize.mockClear();
    h.win.setPosition.mockClear();
    h.win.innerSize.mockImplementation(async () => ({ width: 600, height: 1000 }));
    rerender({ ...opts, rightOpen: true });
    await flush();
    const maxW = Math.floor(700 * 0.94);
    const s = size(h.win.setSize);
    expect(s.width).toBe(maxW);
    expect(s.height).toBe(Math.max(MIN_WIN_H, Math.round(maxW / tightAspectFor(true) + LAYOUT.titlebar)));
    // position stays inside the work area
    const pos = lastCall(h.win.setPosition)[0] as { x: number };
    expect(pos.x).toBeGreaterThanOrEqual(0);
    expect(pos.x + maxW).toBeLessThanOrEqual(700);
  });

  it("converts physical pixels with the scale factor", async () => {
    h.win.scaleFactor.mockImplementation(async () => 2);
    h.win.innerSize.mockImplementation(async () => ({ width: 2000, height: 1600 })); // 1000x800 logical
    h.win.outerPosition.mockImplementation(async () => ({ x: 200, y: 100 }));
    h.currentMonitor.mockResolvedValue({ workArea: { position: { x: 0, y: 0 }, size: { width: 8000, height: 4000 } }, scaleFactor: 2 });
    const { rerender, opts } = mount({ rightOpen: true });
    await flush();
    h.win.setSize.mockClear();
    rerender({ ...opts, rightOpen: false });
    await flush();
    expect(size(h.win.setSize)).toMatchObject({ width: windowWidthForHeight(800, false), height: 800 });
    const nextW = windowWidthForHeight(800, false);
    const pos = lastCall(h.win.setPosition)[0] as { x: number; y: number };
    expect(pos).toMatchObject({ x: Math.round((200 / 2 + (1000 - nextW) / 2) * 2), y: 100 });
  });

  it("a failing size query is swallowed (no throw, no resize)", async () => {
    const { rerender, opts } = mount({ rightOpen: true });
    await flush();
    h.win.setSize.mockClear();
    h.win.innerSize.mockImplementation(async () => { throw new Error("gone"); });
    rerender({ ...opts, rightOpen: false });
    await flush();
    expect(h.win.setSize).not.toHaveBeenCalled();
  });
});

describe("resize events", () => {
  it("track the viewport size and the maximized flag", async () => {
    const { result } = mount();
    await flush();
    h.win.isMaximized.mockImplementation(async () => true);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1111 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 777 });
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(result.current.winW).toBe(1111);
    expect(result.current.winH).toBe(777);
    expect(result.current.maximized).toBe(true);
  });
});

describe("frameless drag", () => {
  const ptr = (type: string, init: PointerEventInit & { target?: Element }) => {
    const { target, ...rest } = init;
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...rest });
    (target ?? document.body).dispatchEvent(ev);
  };

  it("starts dragging once after the pointer moves 5px or more with the primary button held", async () => {
    mount();
    await flush();
    ptr("pointerdown", { button: 0, clientX: 10, clientY: 10 });
    ptr("pointermove", { buttons: 1, clientX: 12, clientY: 12 }); // < 5px
    expect(h.win.startDragging).not.toHaveBeenCalled();
    ptr("pointermove", { buttons: 1, clientX: 30, clientY: 10 });
    expect(h.win.startDragging).toHaveBeenCalledTimes(1);
    ptr("pointermove", { buttons: 1, clientX: 60, clientY: 10 }); // drag already handed to the OS
    expect(h.win.startDragging).toHaveBeenCalledTimes(1);
  });

  it("does not drag without a button held, after release, or from the secondary button", async () => {
    mount();
    await flush();
    ptr("pointerdown", { button: 0, clientX: 0, clientY: 0 });
    ptr("pointermove", { buttons: 0, clientX: 50, clientY: 0 });
    ptr("pointerup", {});
    ptr("pointermove", { buttons: 1, clientX: 90, clientY: 0 });
    ptr("pointerdown", { button: 2, clientX: 0, clientY: 0 });
    ptr("pointermove", { buttons: 1, clientX: 90, clientY: 0 });
    expect(h.win.startDragging).not.toHaveBeenCalled();
  });

  it.each(["input", "select", "textarea", "div.menu", "div.dialog", "div.dd", "ul.list"])("ignores presses that start on %s (own drag/interaction)", async (sel) => {
    mount();
    await flush();
    const [tag, cls] = sel.split(".");
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    document.body.appendChild(el);
    ptr("pointerdown", { button: 0, clientX: 0, clientY: 0, target: el });
    ptr("pointermove", { buttons: 1, clientX: 80, clientY: 0 });
    el.remove();
    expect(h.win.startDragging).not.toHaveBeenCalled();
  });
});

describe("window controls", () => {
  it("togglePin sets always-on-top to the opposite of the current state and flips pinned", async () => {
    const { result } = mount();
    await flush();
    await act(async () => { await result.current.togglePin(); });
    expect(h.win.setAlwaysOnTop).toHaveBeenLastCalledWith(true);
    expect(result.current.pinned).toBe(true);
    await act(async () => { await result.current.togglePin(); });
    expect(h.win.setAlwaysOnTop).toHaveBeenLastCalledWith(false);
    expect(result.current.pinned).toBe(false);
  });

  it("minimize and close call the window API", async () => {
    const { result } = mount();
    await flush();
    act(() => { result.current.minimize(); });
    act(() => { result.current.close(); });
    expect(h.win.minimize).toHaveBeenCalledTimes(1);
    expect(h.win.close).toHaveBeenCalledTimes(1);
  });

  it("toggleMaximize asks the window then re-reads the maximized flag", async () => {
    const { result } = mount();
    await flush();
    h.win.isMaximized.mockImplementation(async () => true);
    await act(async () => { result.current.toggleMaximize(); await Promise.resolve(); await Promise.resolve(); });
    expect(h.win.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(result.current.maximized).toBe(true);
  });

  it("toggleMaximize swallows a window API failure", async () => {
    const { result } = mount();
    await flush();
    h.win.toggleMaximize.mockRejectedValueOnce(new Error("nope"));
    await act(async () => { result.current.toggleMaximize(); await Promise.resolve(); await Promise.resolve(); });
    expect(result.current.maximized).toBe(false);
  });
});

describe("'Open with' file batching", () => {
  it("opens the pending files after a 700 ms quiet period, as ONE batch with streamed files", async () => {
    vi.useFakeTimers();
    h.invoke.mockImplementation(async (cmd: string) => (cmd === "take_pending" ? ["a.flac"] : null));
    const { opts } = mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(opts.openPaths).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    h.eventHandlers["open-files"]({ payload: ["b.flac", "c.flac"] }); // resets the timer
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(opts.openPaths).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(opts.openPaths).toHaveBeenCalledTimes(1);
    expect(opts.openPaths).toHaveBeenCalledWith(["a.flac", "b.flac", "c.flac"]);

    // buffer is emptied: a later event opens only its own files
    h.eventHandlers["open-files"]({ payload: ["d.flac"] });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(opts.openPaths).toHaveBeenLastCalledWith(["d.flac"]);
  });

  it("does not call openPaths when nothing is pending", async () => {
    vi.useFakeTimers();
    const { opts } = mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(opts.openPaths).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledWith("take_pending", undefined);
  });

  it("unsubscribes from open-files on unmount", async () => {
    const { unmount } = mount();
    await flush();
    unmount();
    await flush();
    expect(h.unlistenEvent).toHaveBeenCalledTimes(1);
  });
});

describe("OS drag-and-drop of files", () => {
  const drop = (payload: unknown) => act(() => { h.getDrop()!({ payload }); });

  it("shows the drop zone while dragging over, hides it on leave", async () => {
    const { opts } = mount();
    await flush();
    drop({ type: "enter", paths: [] });
    expect(opts.onDropping).toHaveBeenLastCalledWith(true);
    drop({ type: "over" });
    expect(opts.onDropping).toHaveBeenLastCalledWith(true);
    drop({ type: "leave" });
    expect(opts.onDropping).toHaveBeenLastCalledWith(false);
    expect(opts.addPaths).not.toHaveBeenCalled();
  });

  it("a drop hides the zone and adds the dropped paths", async () => {
    const { opts } = mount();
    await flush();
    drop({ type: "drop", paths: ["C:/m/a.flac", "C:/m/b.flac"] });
    expect(opts.onDropping).toHaveBeenLastCalledWith(false);
    expect(opts.addPaths).toHaveBeenCalledWith(["C:/m/a.flac", "C:/m/b.flac"]);
  });

  it("unsubscribes from the webview drop events on unmount", async () => {
    const { unmount } = mount();
    await flush();
    unmount();
    await flush();
    expect(h.unlistenDrop).toHaveBeenCalledTimes(1);
  });
});
