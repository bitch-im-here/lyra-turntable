// dsp-ui-001 — Crossfeed, ReplayGain and Signal path panels. Every control commits
// via its command (crossfeed_set / replaygain_set); the ReplayGain scan follows the
// progress channel and is cancellable; "Write tags to files…" writes ONLY after the
// confirmation (never implicit); the signal path renders the live chain with the
// one colour story. All of it is read-only on the audio files except the explicit,
// confirmed tag write.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";

// Controllable Tauri bus so tests can emit scan progress on the RG channel.
const h = vi.hoisted(() => {
  const listeners = new Map<string, Array<(e: { payload: unknown }) => void>>();
  const invoke = vi.fn(async () => null);
  const listen = vi.fn(async (channel: string, cb: (e: { payload: unknown }) => void) => {
    const arr = listeners.get(channel) ?? [];
    arr.push(cb);
    listeners.set(channel, arr);
    return () => { const a = listeners.get(channel) ?? []; listeners.set(channel, a.filter((x) => x !== cb)); };
  });
  const emit = (channel: string, payload: unknown) => (listeners.get(channel) ?? []).forEach((cb) => cb({ payload }));
  const reset = () => { listeners.clear(); };
  return { invoke, listen, emit, reset };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: h.listen }));

import { Crossfeed, defaultCrossfeed, deviceKind, type CrossfeedSettings } from "../../../src/dsp/Crossfeed";
import { ReplayGain, defaultRg, isAlbumInOrder, type RgSettings, type ResolvedGain } from "../../../src/dsp/ReplayGain";
import { SignalPathView } from "../../../src/dsp/SignalPath";
import type { SignalPath } from "../../../src/dsp/useSignalPath";

// ---- Crossfeed -------------------------------------------------------------

function cfIo(initial: CrossfeedSettings = defaultCrossfeed) {
  const store = new Map<string, CrossfeedSettings>();
  store.set("", { ...initial });
  const set = vi.fn(async (deviceId: string, cf: CrossfeedSettings) => { store.set(deviceId, { ...cf }); });
  // Unseen devices fall back to the initial settings (so a per-device load reflects
  // the state the test set up rather than the hard default).
  const get = vi.fn(async (deviceId: string) => store.get(deviceId) ?? { ...initial });
  const devices = vi.fn(async () => [
    { id: "hp", name: "Sony Audio", isDefault: true },
    { id: "sp", name: "Senary speakers", isDefault: false },
    { id: "cable", name: "CABLE Input", isDefault: false },
  ]);
  return { io: { get, set, devices }, store, set, get, devices };
}

describe("Crossfeed panel", () => {
  beforeEach(() => h.reset());
  afterEach(() => cleanup());

  it("deviceKind guesses output type from the name", () => {
    expect(deviceKind("Sony Audio")).toBe("headphones");
    expect(deviceKind("Senary speakers")).toBe("speakers");
    expect(deviceKind("CABLE Input (VB-Audio)")).toBe("virtual");
  });

  it("is OFF by default (bit-perfect) and turning it on commits + reports up", async () => {
    const { io, set } = cfIo();
    const onEnabledChange = vi.fn();
    const { container } = render(<Crossfeed deviceId="" deviceName="Sony Audio" io={io} onEnabledChange={onEnabledChange} />);
    const toggle = screen.getByLabelText("Crossfeed on") as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(container.querySelector(".cf-statechip")!.className).toContain("ok"); // bit-perfect · off
    fireEvent.click(toggle);
    await waitFor(() => expect(set).toHaveBeenCalled());
    expect(set.mock.calls.at(-1)![1].enabled).toBe(true);
    await waitFor(() => expect(onEnabledChange).toHaveBeenCalledWith(true));
    await waitFor(() => expect(container.querySelector(".cf-statechip")!.className).toContain("proc")); // not bit-perfect
  });

  it("selecting a preset commits its cut/feed; dragging a fader switches to Custom", async () => {
    const { io, set } = cfIo({ ...defaultCrossfeed, enabled: true });
    render(<Crossfeed deviceId="" deviceName="Sony Audio" io={io} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Strong" }));
    await waitFor(() => expect(set.mock.calls.at(-1)![1].preset).toBe("strong"));
    expect(set.mock.calls.at(-1)![1].cutFreqHz).toBe(500);
    // Drag the cut-frequency fader → preset becomes Custom.
    fireEvent.change(screen.getByLabelText("Cut frequency"), { target: { value: "820" } });
    await waitFor(() => expect(set.mock.calls.at(-1)![1].preset).toBe("custom"));
    expect(set.mock.calls.at(-1)![1].cutFreqHz).toBe(820);
  });

  it("lists crossfeed per output and warns when on with speakers", async () => {
    const { io } = cfIo({ ...defaultCrossfeed, enabled: true });
    render(<Crossfeed deviceId="sp" deviceName="Senary speakers" io={io} />);
    expect(await screen.findByText("Sony Audio")).toBeTruthy();
    expect(screen.getAllByText("Senary speakers").length).toBeGreaterThan(0);
    // speaker warning (crossfeed is a headphone tool)
    expect(screen.getByText(/looks like speakers/)).toBeTruthy();
  });
});

// ---- ReplayGain ------------------------------------------------------------

function resolved(over: Partial<ResolvedGain> = {}): ResolvedGain {
  return { gainDb: -6.2, peak: 0.97, source: "deviceVolume", basis: "album", clippingPrevented: false, linear: 0.49, digitalDb: 0, ...over };
}

function rgIo(initial: RgSettings = defaultRg) {
  let cur = { ...initial };
  const set = vi.fn(async (s: RgSettings) => { cur = { ...s }; });
  const get = vi.fn(async () => ({ ...cur }));
  const resolve = vi.fn(async (_p: string, _a: boolean, _d: boolean) => resolved());
  const scan = vi.fn(async (paths: string[]) => paths.length);
  const cancel = vi.fn(async () => undefined);
  const writeTags = vi.fn(async (paths: string[]) => paths.map((p) => ({ path: p, written: true, error: null })));
  return { io: { get, set, resolve, scan, cancel, writeTags }, set, get, resolve, scan, cancel, writeTags };
}

const twoAlbumTracks = [
  { title: "Part I", path: "C:/m/1.flac", album: "The Köln Concert" },
  { title: "Part II", path: "C:/m/2.flac", album: "The Köln Concert" },
];

describe("ReplayGain panel", () => {
  beforeEach(() => h.reset());
  afterEach(() => cleanup());

  it("isAlbumInOrder requires a shared album and ≥ 2 tracks", () => {
    expect(isAlbumInOrder(twoAlbumTracks)).toBe(true);
    expect(isAlbumInOrder([{ title: "x", path: "a", album: "A" }])).toBe(false);
    expect(isAlbumInOrder([{ title: "x", path: "a" }, { title: "y", path: "b" }])).toBe(false);
  });

  it("selecting a mode commits it and reports the mode up (menu dot)", async () => {
    const { io, set } = rgIo();
    const onModeChange = vi.fn();
    render(<ReplayGain tracks={twoAlbumTracks} io={io} onModeChange={onModeChange} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Album" }));
    await waitFor(() => expect(set.mock.calls.at(-1)![0].mode).toBe("album"));
    expect(onModeChange).toHaveBeenCalledWith("album");
  });

  it("renders the per-track leveling table (read-only resolve, no tag write)", async () => {
    const { io, resolve, writeTags } = rgIo({ ...defaultRg, mode: "album" });
    render(<ReplayGain tracks={twoAlbumTracks} io={io} />);
    await waitFor(() => expect(resolve).toHaveBeenCalled());
    expect(await screen.findByText("Part I")).toBeTruthy();
    // device-volume chip (bit-perfect) shown for a resolved row
    expect(screen.getAllByText("device volume").length).toBeGreaterThan(0);
    expect(writeTags).not.toHaveBeenCalled();
  });

  it("scans, follows progress, and is cancellable", async () => {
    const { io, scan, cancel } = rgIo();
    render(<ReplayGain tracks={twoAlbumTracks} io={io} />);
    fireEvent.click(await screen.findByRole("button", { name: /Scan missing ReplayGain tags/ }));
    await waitFor(() => expect(scan).toHaveBeenCalled());
    // a progress tick advances the bar
    await act(async () => { h.emit("replaygain://progress", { done: 1, total: 2, path: "C:/m/1.flac", finished: false, cancelled: false }); });
    expect(screen.getByText("1 / 2")).toBeTruthy();
    // while scanning the button cancels
    fireEvent.click(screen.getByRole("button", { name: /Cancel scan/ }));
    await waitFor(() => expect(cancel).toHaveBeenCalled());
    await act(async () => { h.emit("replaygain://progress", { done: 1, total: 2, path: "", finished: true, cancelled: true }); });
  });

  it("Write tags requires the confirmation; only then does it write", async () => {
    const { io, writeTags } = rgIo();
    render(<ReplayGain tracks={twoAlbumTracks} io={io} />);
    fireEvent.click(await screen.findByRole("button", { name: /Write tags to files/ }));
    // dialog appears; nothing written yet
    expect(await screen.findByRole("alertdialog", { name: /Write ReplayGain tags/ })).toBeTruthy();
    expect(writeTags).not.toHaveBeenCalled();
    // cancel → still nothing written
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(writeTags).not.toHaveBeenCalled();
    // open again and confirm → writes exactly the listed files
    fireEvent.click(screen.getByRole("button", { name: /Write tags to files/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Write tags" }));
    await waitFor(() => expect(writeTags).toHaveBeenCalledWith(["C:/m/1.flac", "C:/m/2.flac"]));
  });
});

// ---- Signal path -----------------------------------------------------------

const livePath: SignalPath = {
  bitPerfect: false,
  stages: [
    { name: "Source", format: "FLAC 24/96", detail: null, quality: "bitPerfect" },
    { name: "Decoder", format: null, detail: "Symphonia", quality: "bitPerfect" },
    { name: "ReplayGain", format: null, detail: "via device volume -6.2 dB", quality: "bitPerfect" },
    { name: "EQ", format: null, detail: "active", quality: "processed" },
    { name: "Crossfeed", format: null, detail: "Natural", quality: "processed" },
    { name: "Output", format: "24/96", detail: "WASAPI exclusive", quality: "bitPerfect" },
    { name: "Device", format: null, detail: "Sony Audio", quality: "processed" },
  ],
};

describe("Signal path panel", () => {
  afterEach(() => cleanup());

  it("shows an empty hint until a track plays", () => {
    render(<SignalPathView path={null} />);
    expect(screen.getByText(/Play a track to see its signal path/)).toBeTruthy();
  });

  it("renders the live chain with the one colour story + processed badge", () => {
    const { container } = render(<SignalPathView path={livePath} />);
    expect(container.querySelectorAll(".sp-step").length).toBe(7);
    // EQ + Crossfeed are processed (amber), Source is bit-perfect (green)
    expect(container.querySelectorAll(".sp-dot-amber").length).toBeGreaterThanOrEqual(2);
    expect(container.querySelectorAll(".sp-dot-green").length).toBeGreaterThanOrEqual(2);
    // not bit-perfect → amber summary badge
    expect(screen.getByText(/Processed · not bit-identical/)).toBeTruthy();
    // device-volume ReplayGain reads "via volume" (bit-perfect) in the chain
    expect(screen.getByText("via volume")).toBeTruthy();
  });

  it("shows the green badge when the whole path is bit-perfect", () => {
    render(<SignalPathView path={{ bitPerfect: true, stages: [{ name: "Source", format: "FLAC 24/96", detail: null, quality: "bitPerfect" }] }} />);
    expect(screen.getByText("Bit-perfect to the DAC")).toBeTruthy();
  });
});
