// DSP hooks and the Tauri-backed default IO of the DSP panels: useSignalPath (fetch +
// live channel + cleanup), useReplayGain (default commands, scan progress, error and
// cancel paths, write-tags confirmation) and the Crossfeed / ReplayGain handlers that
// dsp-panels.test.tsx does not reach. Commands are asserted by name AND arguments.
//
// Product rule under test: ReplayGain results stay in Lyra's library; the tag-writing
// command `replaygain_write_tags` is only ever invoked after the explicit confirmation.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, renderHook, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";

const h = vi.hoisted(() => {
  type Cb = (e: { payload: unknown }) => void;
  const listeners = new Map<string, Cb[]>();
  const invoke = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null);
  const listen = vi.fn(async (channel: string, cb: Cb) => {
    listeners.set(channel, [...(listeners.get(channel) ?? []), cb]);
    return () => listeners.set(channel, (listeners.get(channel) ?? []).filter((x) => x !== cb));
  });
  const emit = (channel: string, payload: unknown) => (listeners.get(channel) ?? []).forEach((cb) => cb({ payload }));
  const count = (channel: string) => (listeners.get(channel) ?? []).length;
  return { invoke, listen, emit, count, listeners };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: h.listen }));

import { Crossfeed, ReplayGain, defaultRg, type ResolvedGain, type RgSettings } from "../../../src/features/dsp";
import { useSignalPath, type SignalPath } from "../../../src/features/dsp/useSignalPath";
import { useReplayGain, type RgTrack } from "../../../src/features/dsp/useReplayGain";

/** Route invoke() by command name; unlisted commands resolve to null. */
function route(table: Record<string, (args?: Record<string, unknown>) => unknown>) {
  h.invoke.mockImplementation(async (cmd, args) => {
    const fn = table[cmd];
    return fn ? fn(args) : null;
  });
}
const calls = (cmd: string) => h.invoke.mock.calls.filter((c) => c[0] === cmd);

beforeEach(() => {
  h.listeners.clear();
  h.invoke.mockReset();
  h.invoke.mockImplementation(async () => null);
  h.listen.mockClear();
});
afterEach(() => cleanup());

// ---- useSignalPath ----------------------------------------------------------

const path1: SignalPath = {
  bitPerfect: true,
  stages: [{ name: "Source", format: "FLAC 16/44.1", detail: null, quality: "bitPerfect" }],
};
const path2: SignalPath = {
  bitPerfect: false,
  stages: [
    { name: "Source", format: "FLAC 16/44.1", detail: null, quality: "bitPerfect" },
    { name: "EQ", format: null, detail: "active", quality: "processed" },
  ],
};

describe("useSignalPath", () => {
  it("starts null, fills from signal_path_get and follows the live channel", async () => {
    route({ signal_path_get: () => path1 });
    const { result } = renderHook(() => useSignalPath());
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toEqual(path1));
    expect(calls("signal_path_get")).toHaveLength(1);
    expect(h.listen.mock.calls[0][0]).toBe("signal_path");
    act(() => h.emit("signal_path", path2));
    expect(result.current).toEqual(path2);
  });

  it("an empty cached path (no stages) or a null reply keeps it null", async () => {
    route({ signal_path_get: () => ({ bitPerfect: false, stages: [] }) });
    const { result, unmount } = renderHook(() => useSignalPath());
    await waitFor(() => expect(calls("signal_path_get")).toHaveLength(1));
    await act(async () => {});
    expect(result.current).toBeNull();
    unmount();
    route({ signal_path_get: () => null });
    const second = renderHook(() => useSignalPath());
    await waitFor(() => expect(calls("signal_path_get")).toHaveLength(2));
    await act(async () => {});
    expect(second.result.current).toBeNull();
  });

  it("a failing signal_path_get leaves null without throwing, and events still arrive", async () => {
    route({ signal_path_get: () => Promise.reject(new Error("engine not ready")) });
    const { result } = renderHook(() => useSignalPath());
    await waitFor(() => expect(h.listen).toHaveBeenCalled());
    await act(async () => {});
    expect(result.current).toBeNull();
    act(() => h.emit("signal_path", path1));
    expect(result.current).toEqual(path1);
  });

  it("ignores an empty event payload", async () => {
    route({ signal_path_get: () => path1 });
    const { result } = renderHook(() => useSignalPath());
    await waitFor(() => expect(result.current).toEqual(path1));
    act(() => h.emit("signal_path", null));
    expect(result.current).toEqual(path1);
  });

  it("unsubscribes from the channel on unmount and sends no command except the read", async () => {
    route({ signal_path_get: () => path1 });
    const { unmount } = renderHook(() => useSignalPath());
    await waitFor(() => expect(h.count("signal_path")).toBe(1));
    unmount();
    await waitFor(() => expect(h.count("signal_path")).toBe(0));
    expect(h.invoke.mock.calls.map((c) => c[0])).toEqual(["signal_path_get"]);
  });
});

// ---- useReplayGain (default Tauri IO) ---------------------------------------

const EMPTY_TRACKS: RgTrack[] = [];
const tracks: RgTrack[] = [
  { title: "One", path: "C:/m/1.flac", album: "A" },
  { title: "Two", path: "C:/m/2.flac", album: "A" },
];
const gain = (over: Partial<ResolvedGain> = {}): ResolvedGain => ({
  gainDb: -3, peak: 0.9, source: "digital", basis: "track", clippingPrevented: false, capped: false, silent: false,
  linear: 0.7, digitalDb: -3, trackGainDb: -3, albumGainDb: -3, trackPeak: 0.9, albumPeak: 0.9, measured: true, ...over,
});

describe("useReplayGain default commands", () => {
  it("loads settings with replaygain_get and resolves each track with the right arguments", async () => {
    const saved: RgSettings = { mode: "album", preampWithRgDb: 1.5, preampWithoutRgDb: -4, preventClipping: false };
    route({ replaygain_get: () => saved, replaygain_resolve: () => gain() });
    const { result } = renderHook(() => useReplayGain({ tracks, deviceVolumeAvailable: true }));
    await waitFor(() => expect(result.current.rg).toEqual(saved));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(calls("replaygain_resolve").map((c) => c[1])).toContainEqual({ path: "C:/m/2.flac", isAlbumInOrder: true, deviceVolumeAvailable: true });
    expect(result.current.albumInOrder).toBe(true);
  });

  it("falls back to the defaults when replaygain_get fails", async () => {
    route({ replaygain_get: () => Promise.reject(new Error("no db")) });
    const { result } = renderHook(() => useReplayGain({ tracks: EMPTY_TRACKS, deviceVolumeAvailable: false }));
    await waitFor(() => expect(calls("replaygain_get")).toHaveLength(1));
    await act(async () => {});
    expect(result.current.rg).toEqual(defaultRg);
    expect(result.current.rows).toEqual([]);
  });

  it("commit sends replaygain_set { settingsIn } and then calls onChanged; a failing set is swallowed", async () => {
    route({ replaygain_get: () => ({ ...defaultRg }), replaygain_set: () => Promise.reject(new Error("disk full")) });
    const onChanged = vi.fn();
    const { result } = renderHook(() => useReplayGain({ tracks: EMPTY_TRACKS, deviceVolumeAvailable: false, onChanged }));
    await act(async () => { result.current.commit({ mode: "track", preampWithRgDb: 2 }); });
    expect(calls("replaygain_set")[0][1]).toEqual({ settingsIn: { ...defaultRg, mode: "track", preampWithRgDb: 2 } });
    expect(result.current.rg.mode).toBe("track");
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it("a track whose resolve fails is skipped; the rest still appear", async () => {
    route({
      replaygain_get: () => ({ ...defaultRg, mode: "track" }),
      replaygain_resolve: (a) => (a!.path === "C:/m/1.flac" ? Promise.reject(new Error("unreadable")) : gain()),
    });
    const { result } = renderHook(() => useReplayGain({ tracks, deviceVolumeAvailable: false }));
    await waitFor(() => expect(result.current.rows.map((r) => r.t.title)).toEqual(["Two"]));
  });

  it("tracks without a path produce no rows and no resolve calls", async () => {
    route({ replaygain_get: () => ({ ...defaultRg }) });
    const noPath = [{ title: "Stream", path: "" }];
    const { result } = renderHook(() => useReplayGain({ tracks: noPath, deviceVolumeAvailable: false }));
    await waitFor(() => expect(calls("replaygain_get")).toHaveLength(1));
    await act(async () => {});
    expect(result.current.rows).toEqual([]);
    expect(calls("replaygain_resolve")).toHaveLength(0);
  });
});

describe("useReplayGain scan", () => {
  it("startScan sends replaygain_scan with the paths and album=false in track mode, then follows progress", async () => {
    route({ replaygain_get: () => ({ ...defaultRg, mode: "track" }), replaygain_scan: () => 2 });
    const onToast = vi.fn();
    const { result } = renderHook(() => useReplayGain({ tracks, deviceVolumeAvailable: false, onToast }));
    await waitFor(() => expect(result.current.rg.mode).toBe("track"));
    await waitFor(() => expect(h.count("replaygain://progress")).toBe(1));
    await act(async () => { await result.current.startScan(); });
    expect(calls("replaygain_scan")[0][1]).toEqual({ paths: ["C:/m/1.flac", "C:/m/2.flac"], album: false });
    expect(result.current.scanning).toBe(true);
    expect(result.current.total).toBe(2);
    act(() => h.emit("replaygain://progress", { done: 1, total: 2, finished: false, cancelled: false }));
    expect(result.current.done).toBe(1);
    act(() => h.emit("replaygain://progress", { done: 2, total: 2, finished: true, cancelled: false }));
    expect(result.current.scanning).toBe(false);
    expect(onToast).toHaveBeenCalledWith("Scanned 2 file(s) — stored in Lyra's library.");
  });

  it("auto mode on an album queue scans as an album", async () => {
    route({ replaygain_get: () => ({ ...defaultRg, mode: "auto" }), replaygain_scan: () => 2 });
    const { result } = renderHook(() => useReplayGain({ tracks, deviceVolumeAvailable: false }));
    await waitFor(() => expect(result.current.rg.mode).toBe("auto"));
    await act(async () => { await result.current.startScan(); });
    expect(calls("replaygain_scan")[0][1]).toEqual({ paths: ["C:/m/1.flac", "C:/m/2.flac"], album: true });
  });

  it("a cancelled scan toasts 'cancelled' and does not re-resolve the table", async () => {
    route({ replaygain_get: () => ({ ...defaultRg, mode: "track" }), replaygain_resolve: () => gain(), replaygain_scan: () => 2 });
    const onToast = vi.fn();
    const { result } = renderHook(() => useReplayGain({ tracks, deviceVolumeAvailable: false, onToast }));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    await act(async () => { await result.current.startScan(); });
    const resolves = calls("replaygain_resolve").length;
    act(() => h.emit("replaygain://progress", { done: 1, total: 2, finished: true, cancelled: true }));
    await act(async () => {});
    expect(onToast).toHaveBeenCalledWith("ReplayGain scan cancelled.");
    expect(result.current.scanning).toBe(false);
    expect(calls("replaygain_resolve")).toHaveLength(resolves);
  });

  it("a scan that starts but finds 0 files stops 'scanning' at once", async () => {
    route({ replaygain_get: () => ({ ...defaultRg }), replaygain_scan: () => 0 });
    const { result } = renderHook(() => useReplayGain({ tracks, deviceVolumeAvailable: false }));
    await act(async () => { await result.current.startScan(); });
    expect(result.current.scanning).toBe(false);
    expect(result.current.total).toBe(0);
  });

  it("a rejecting replaygain_scan reports the error and is not stuck scanning", async () => {
    route({ replaygain_get: () => ({ ...defaultRg }), replaygain_scan: () => Promise.reject("analyzer crashed") });
    const onToast = vi.fn();
    const { result } = renderHook(() => useReplayGain({ tracks, deviceVolumeAvailable: false, onToast }));
    await act(async () => { await result.current.startScan(); });
    expect(onToast).toHaveBeenCalledWith("Could not start scan: analyzer crashed");
    expect(result.current.scanning).toBe(false);
  });

  it("scanning with no files toasts and never calls the backend", async () => {
    const onToast = vi.fn();
    const { result } = renderHook(() => useReplayGain({ tracks: EMPTY_TRACKS, deviceVolumeAvailable: false, onToast }));
    await act(async () => { await result.current.startScan(); });
    expect(onToast).toHaveBeenCalledWith("No files to scan — add tracks to a playlist first.");
    expect(calls("replaygain_scan")).toHaveLength(0);
    expect(result.current.scanning).toBe(false);
  });

  it("unsubscribes from scan progress on unmount", async () => {
    const { unmount } = renderHook(() => useReplayGain({ tracks: EMPTY_TRACKS, deviceVolumeAvailable: false }));
    await waitFor(() => expect(h.count("replaygain://progress")).toBe(1));
    unmount();
    await waitFor(() => expect(h.count("replaygain://progress")).toBe(0));
  });
});

describe("useReplayGain write tags (explicit, confirmed)", () => {
  it("the default path never invokes replaygain_write_tags (load, commit, resolve, scan)", async () => {
    route({ replaygain_get: () => ({ ...defaultRg }), replaygain_resolve: () => gain(), replaygain_scan: () => 2 });
    const { result } = renderHook(() => useReplayGain({ tracks, deviceVolumeAvailable: false }));
    await act(async () => { result.current.commit({ mode: "track" }); });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    await act(async () => { await result.current.startScan(); });
    expect(calls("replaygain_write_tags")).toHaveLength(0);
  });

  it("askWriteTags only opens the confirmation list; doWriteTags then sends the command and summarises", async () => {
    route({
      replaygain_get: () => ({ ...defaultRg }),
      replaygain_write_tags: (a) => (a!.paths as string[]).map((p, i) => ({ path: p, written: i === 0, error: i === 0 ? null : "read-only" })),
    });
    const onToast = vi.fn();
    const { result } = renderHook(() => useReplayGain({ tracks, deviceVolumeAvailable: false, onToast }));
    act(() => result.current.askWriteTags());
    expect(result.current.writeConfirm).toEqual(["C:/m/1.flac", "C:/m/2.flac"]);
    expect(calls("replaygain_write_tags")).toHaveLength(0);
    await act(async () => { await result.current.doWriteTags(result.current.writeConfirm!); });
    expect(calls("replaygain_write_tags")[0][1]).toEqual({ paths: ["C:/m/1.flac", "C:/m/2.flac"] });
    expect(result.current.writeConfirm).toBeNull();
    expect(onToast).toHaveBeenCalledWith("Wrote ReplayGain tags to 1 file(s) · 1 skipped.");
  });

  it("a failing write reports the error and closes the confirmation", async () => {
    route({ replaygain_get: () => ({ ...defaultRg }), replaygain_write_tags: () => Promise.reject("permission denied") });
    const onToast = vi.fn();
    const { result } = renderHook(() => useReplayGain({ tracks, deviceVolumeAvailable: false, onToast }));
    await act(async () => { await result.current.doWriteTags(["C:/m/1.flac"]); });
    expect(onToast).toHaveBeenCalledWith("Could not write tags: permission denied");
    expect(result.current.writeConfirm).toBeNull();
  });

  it("with no files, askWriteTags toasts and opens nothing", async () => {
    const onToast = vi.fn();
    const { result } = renderHook(() => useReplayGain({ tracks: EMPTY_TRACKS, deviceVolumeAvailable: false, onToast }));
    await waitFor(() => expect(calls("replaygain_get")).toHaveLength(1));
    await act(async () => {});
    act(() => result.current.askWriteTags());
    expect(onToast).toHaveBeenCalledWith("No files selected to write tags to.");
    expect(result.current.writeConfirm).toBeNull();
  });

  it("an injected confirmWrite replaces the dialog: false writes nothing, true writes the listed files", async () => {
    route({ replaygain_get: () => ({ ...defaultRg }), replaygain_write_tags: (a) => (a!.paths as string[]).map((p) => ({ path: p, written: true, error: null })) });
    const confirmWrite = vi.fn(() => false);
    const { result } = renderHook(() => useReplayGain({ tracks, deviceVolumeAvailable: false, confirmWrite }));
    act(() => result.current.askWriteTags());
    expect(confirmWrite).toHaveBeenCalledWith(["C:/m/1.flac", "C:/m/2.flac"]);
    expect(calls("replaygain_write_tags")).toHaveLength(0);
    expect(result.current.writeConfirm).toBeNull();
    confirmWrite.mockReturnValue(true);
    await act(async () => { result.current.askWriteTags(); });
    await waitFor(() => expect(calls("replaygain_write_tags")).toHaveLength(1));
  });
});

// ---- ReplayGain panel handlers ---------------------------------------------

function rgPanelIo(initial: RgSettings = defaultRg) {
  const set = vi.fn(async (_s: RgSettings) => undefined);
  return {
    set,
    io: {
      get: vi.fn(async () => ({ ...initial })),
      set,
      resolve: vi.fn(async () => gain()),
      scan: vi.fn(async (p: string[]) => p.length),
      cancel: vi.fn(async () => undefined),
      writeTags: vi.fn(async (p: string[]) => p.map((path) => ({ path, written: true, error: null }))),
    },
  };
}

describe("ReplayGain panel handlers", () => {
  it("the two preamp faders commit their dB values and show them signed", async () => {
    const { io, set } = rgPanelIo();
    render(<ReplayGain tracks={tracks} io={io} />);
    fireEvent.change(await screen.findByLabelText("Tagged files"), { target: { value: "3" } });
    await waitFor(() => expect(set.mock.calls.at(-1)![0].preampWithRgDb).toBe(3));
    expect(screen.getByText("+3.0 dB")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Untagged files"), { target: { value: "-2.5" } });
    await waitFor(() => expect(set.mock.calls.at(-1)![0].preampWithoutRgDb).toBe(-2.5));
    expect(screen.getByText("-2.5 dB")).toBeTruthy();
    expect(set.mock.calls.at(-1)![0].preampWithRgDb).toBe(3); // earlier edit kept
  });

  it("the Prevent clipping switch commits its state", async () => {
    const { io, set } = rgPanelIo();
    render(<ReplayGain tracks={tracks} io={io} />);
    const box = (await screen.findByRole("checkbox")) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(set.mock.calls.at(-1)![0].preventClipping).toBe(false));
    expect(box.checked).toBe(false);
  });

  it("clicking the dialog backdrop dismisses the write confirmation without writing", async () => {
    const { io } = rgPanelIo();
    const { container } = render(<ReplayGain tracks={tracks} io={io} />);
    fireEvent.click(await screen.findByRole("button", { name: /Write tags to files/ }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(dialog); // inside the dialog: stays open
    expect(screen.queryByRole("alertdialog")).toBeTruthy();
    fireEvent.click(container.querySelector(".modal")!); // backdrop: closes
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(io.writeTags).not.toHaveBeenCalled();
  });

  it("the confirmation lists at most 8 file names and counts the rest", async () => {
    const many: RgTrack[] = Array.from({ length: 11 }, (_, i) => ({ title: `T${i}`, path: `C:\\music\\song${i}.flac` }));
    const { io } = rgPanelIo();
    render(<ReplayGain tracks={many} io={io} />);
    fireEvent.click(await screen.findByRole("button", { name: /Write tags to files/ }));
    expect(await screen.findByText("Write ReplayGain tags to 11 file(s)?")).toBeTruthy();
    expect(screen.getByText("song7.flac")).toBeTruthy();
    expect(screen.queryByText("song8.flac")).toBeNull();
    expect(screen.getByText("…and 3 more")).toBeTruthy();
  });

  it("untagged rows read 'preamp <dB>' and an empty queue shows the empty hint", async () => {
    const { io } = rgPanelIo({ ...defaultRg, mode: "track" });
    io.resolve.mockResolvedValue(gain({ basis: "untagged", measured: false, trackGainDb: null, albumGainDb: null, trackPeak: null, albumPeak: null }));
    const { unmount } = render(<ReplayGain tracks={tracks} io={io} />);
    expect((await screen.findAllByText("preamp -6")).length).toBe(2);
    unmount();
    render(<ReplayGain tracks={EMPTY_TRACKS} io={rgPanelIo().io} />);
    expect(await screen.findByText(/Add tracks to a playlist to see how each one is leveled/)).toBeTruthy();
  });

  it("the scan button toasts when there is nothing to scan, and cancel calls the backend while scanning", async () => {
    const onToast = vi.fn();
    const { io } = rgPanelIo();
    const first = render(<ReplayGain tracks={EMPTY_TRACKS} io={io} onToast={onToast} />);
    fireEvent.click(await screen.findByRole("button", { name: /Scan missing ReplayGain tags/ }));
    expect(onToast).toHaveBeenCalledWith("No files to scan — add tracks to a playlist first.");
    expect(io.scan).not.toHaveBeenCalled();
    first.unmount();
    render(<ReplayGain tracks={tracks} io={io} />);
    fireEvent.click(await screen.findByRole("button", { name: /Scan missing/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel scan" }));
    await waitFor(() => expect(io.cancel).toHaveBeenCalledTimes(1));
  });
});

// ---- Crossfeed: default Tauri IO and handlers --------------------------------

const cfOn = { enabled: true, preset: "natural", cutFreqHz: 700, feedDb: -4 };
const devs = [
  { id: "hp", name: "Sony Audio", isDefault: true },
  { id: "sp", name: "Senary speakers", isDefault: false },
  { id: "cable", name: "CABLE Input", isDefault: false },
];

describe("Crossfeed default IO and handlers", () => {
  it("reads the device's crossfeed with crossfeed_get { deviceId } and lists devices", async () => {
    route({ crossfeed_get: (a) => (a!.deviceId === "hp" ? cfOn : { ...cfOn, enabled: false }), devices: () => devs });
    render(<Crossfeed deviceId="hp" deviceName="Sony Audio" />);
    await waitFor(() => expect((screen.getByLabelText("Crossfeed on") as HTMLInputElement).checked).toBe(true));
    expect(calls("crossfeed_get").map((c) => c[1])).toContainEqual({ deviceId: "hp" });
    expect(await screen.findByLabelText("Crossfeed for Senary speakers")).toBeTruthy();
    expect(screen.getByLabelText("Crossfeed for Sony Audio").textContent).toBe("on");
    expect(screen.getByLabelText("Crossfeed for Senary speakers").textContent).toBe("off");
  });

  it("the system default output ('') is sent as deviceId null", async () => {
    route({ crossfeed_get: () => cfOn, devices: () => [] });
    render(<Crossfeed deviceId="" deviceName="Default" />);
    await waitFor(() => expect(calls("crossfeed_get")).not.toHaveLength(0));
    expect(calls("crossfeed_get")[0][1]).toEqual({ deviceId: null });
    fireEvent.click(await screen.findByLabelText("Crossfeed on"));
    await waitFor(() => expect(calls("crossfeed_set")).toHaveLength(1));
    expect(calls("crossfeed_set")[0][1]).toEqual({ deviceId: null, crossfeed: { ...cfOn, enabled: false } });
  });

  it("falls back to defaults when the backend rejects get / devices / set, without crashing", async () => {
    route({
      crossfeed_get: () => Promise.reject(new Error("db")),
      devices: () => Promise.reject(new Error("no audio")),
      crossfeed_set: () => Promise.reject(new Error("engine")),
    });
    render(<Crossfeed deviceId="hp" deviceName="Sony Audio" />);
    expect((await screen.findByText("No output devices listed.")).textContent).toBeTruthy();
    const toggle = screen.getByLabelText("Crossfeed on") as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(calls("crossfeed_set")).toHaveLength(1));
    expect(toggle.checked).toBe(true); // UI is optimistic; a failing set does not crash or revert
  });

  it("the Custom tab keeps the current preset's cut and feed", async () => {
    route({ crossfeed_get: () => ({ ...cfOn, preset: "strong", cutFreqHz: 500, feedDb: -2 }), devices: () => [] });
    render(<Crossfeed deviceId="hp" deviceName="Sony Audio" />);
    await waitFor(() => expect(screen.getByRole("tab", { name: "Strong" }).getAttribute("aria-selected")).toBe("true"));
    fireEvent.click(screen.getByRole("tab", { name: "Custom" }));
    await waitFor(() => expect(calls("crossfeed_set")).toHaveLength(1));
    expect(calls("crossfeed_set")[0][1]).toEqual({ deviceId: "hp", crossfeed: { enabled: true, preset: "custom", cutFreqHz: 500, feedDb: -2 } });
  });

  it("dragging Feed level switches to Custom with the new dB (one decimal) shown", async () => {
    route({ crossfeed_get: () => cfOn, devices: () => [] });
    render(<Crossfeed deviceId="hp" deviceName="Sony Audio" />);
    await waitFor(() => expect((screen.getByLabelText("Crossfeed on") as HTMLInputElement).checked).toBe(true));
    fireEvent.change(screen.getByLabelText("Feed level"), { target: { value: "-6.5" } });
    await waitFor(() => expect(calls("crossfeed_set")).toHaveLength(1));
    expect(calls("crossfeed_set")[0][1]).toEqual({ deviceId: "hp", crossfeed: { enabled: true, preset: "custom", cutFreqHz: 700, feedDb: -6.5 } });
    expect(screen.getAllByText("-6.5 dB").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("tab", { name: "Custom" }).getAttribute("aria-selected")).toBe("true");
  });

  it("holding A / B shows the bit-perfect chip and releasing restores processed; disabled while off", async () => {
    route({ crossfeed_get: () => cfOn, devices: () => [] });
    const { container } = render(<Crossfeed deviceId="hp" deviceName="Sony Audio" />);
    const ab = screen.getByRole("button", { name: /A \/ B/ }) as HTMLButtonElement;
    await waitFor(() => expect(ab.disabled).toBe(false));
    const chip = () => container.querySelector(".cf-statechip")!.textContent;
    expect(chip()).toBe("not bit-perfect · 32-bit float");
    fireEvent.pointerDown(ab);
    expect(chip()).toBe("bit-perfect · off");
    fireEvent.pointerUp(ab);
    expect(chip()).toBe("not bit-perfect · 32-bit float");
    fireEvent.pointerDown(ab);
    fireEvent.pointerLeave(ab);
    expect(chip()).toBe("not bit-perfect · 32-bit float");
    fireEvent.click(screen.getByLabelText("Crossfeed on"));
    await waitFor(() => expect(ab.disabled).toBe(true));
  });

  it("the per-output button flips another device (get -> set) without touching the active one", async () => {
    const store: Record<string, typeof cfOn> = { hp: cfOn, sp: { ...cfOn, enabled: false }, cable: { ...cfOn, enabled: false } };
    route({ crossfeed_get: (a) => store[a!.deviceId as string], crossfeed_set: (a) => { store[a!.deviceId as string] = a!.crossfeed as typeof cfOn; }, devices: () => devs });
    render(<Crossfeed deviceId="hp" deviceName="Sony Audio" />);
    const sp = await screen.findByLabelText("Crossfeed for Senary speakers");
    fireEvent.click(sp);
    await waitFor(() => expect(sp.textContent).toBe("on"));
    expect(calls("crossfeed_set").at(-1)![1]).toEqual({ deviceId: "sp", crossfeed: { ...cfOn, enabled: true } });
    expect(sp.getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("Crossfeed on") as HTMLInputElement).checked).toBe(true); // active device unchanged
  });

  it("the per-output button for the ACTIVE device updates the main toggle; virtual outputs are disabled", async () => {
    const store: Record<string, typeof cfOn> = { hp: cfOn, sp: { ...cfOn, enabled: false }, cable: { ...cfOn, enabled: false } };
    route({ crossfeed_get: (a) => store[a!.deviceId as string], crossfeed_set: (a) => { store[a!.deviceId as string] = a!.crossfeed as typeof cfOn; }, devices: () => devs });
    render(<Crossfeed deviceId="hp" deviceName="Sony Audio" />);
    const hp = await screen.findByLabelText("Crossfeed for Sony Audio");
    fireEvent.click(hp);
    await waitFor(() => expect((screen.getByLabelText("Crossfeed on") as HTMLInputElement).checked).toBe(false));
    expect(calls("crossfeed_set").at(-1)![1]).toEqual({ deviceId: "hp", crossfeed: { ...cfOn, enabled: false } });
    const cable = screen.getByLabelText("Crossfeed for CABLE Input") as HTMLButtonElement;
    expect(cable.disabled).toBe(true);
    expect(cable.textContent).toBe("n/a");
  });

  it("reports the enabled state up once per real change", async () => {
    route({ crossfeed_get: () => cfOn, devices: () => [] });
    const onEnabledChange = vi.fn();
    render(<Crossfeed deviceId="hp" deviceName="Sony Audio" onEnabledChange={onEnabledChange} />);
    await waitFor(() => expect(onEnabledChange).toHaveBeenLastCalledWith(true));
    expect(onEnabledChange.mock.calls.map((c) => c[0])).toEqual([false, true]);
  });
});
