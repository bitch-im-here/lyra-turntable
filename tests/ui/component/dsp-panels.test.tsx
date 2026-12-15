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
import { flatConfig } from "../../../src/eq-dsp";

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
  // Option B: leveling resolves to digital gain, never device volume. The raw measured
  // values are always present (as after a scan), shown regardless of mode.
  return {
    gainDb: -6.2, peak: 0.97, source: "digital", basis: "album", clippingPrevented: false, capped: false, silent: false,
    linear: 0.49, digitalDb: -6.2,
    trackGainDb: -6.2, albumGainDb: -6.2, trackPeak: 0.97, albumPeak: 0.97, measured: true, ...over,
  };
}

// A resolve result for the mode being OFF: nothing applied, but the measured values stand.
function resolvedOff(over: Partial<ResolvedGain> = {}): ResolvedGain {
  return resolved({ gainDb: 0, peak: null, source: "none", basis: "none", digitalDb: 0, linear: 1, ...over });
}

function rgIo(initial: RgSettings = defaultRg) {
  let cur = { ...initial };
  const set = vi.fn(async (s: RgSettings) => { cur = { ...s }; });
  const get = vi.fn(async () => ({ ...cur }));
  // Mode-aware, like the real resolve: measured values always present; "applied" is none when Off.
  const resolve = vi.fn(async (_p: string, _a: boolean, _d: boolean) => (cur.mode === "off" ? resolvedOff() : resolved()));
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

  it("renders the per-track leveling table as digital gain (option B), read-only", async () => {
    const { io, resolve, writeTags } = rgIo({ ...defaultRg, mode: "album" });
    render(<ReplayGain tracks={twoAlbumTracks} io={io} />);
    await waitFor(() => expect(resolve).toHaveBeenCalled());
    expect(await screen.findByText("Part I")).toBeTruthy();
    // option B: "digital gain" chips — NEVER "device volume"
    expect(screen.getAllByText("digital gain").length).toBeGreaterThan(0);
    expect(screen.queryByText("device volume")).toBeNull();
    expect(writeTags).not.toHaveBeenCalled();
  });

  it("the how-applied copy is honest for option B (digital, badge amber, device-volume planned)", async () => {
    const { io } = rgIo({ ...defaultRg, mode: "track" });
    render(<ReplayGain tracks={twoAlbumTracks} io={io} />);
    expect(await screen.findByText(/applied as/i)).toBeTruthy();
    expect(screen.getAllByText(/digital gain/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/planned/i)).toBeTruthy();
    // never claims bit-perfect / device-volume leveling as the shipping behaviour
    expect(screen.queryByText(/RG via volume/i)).toBeNull();
    expect(screen.queryByText(/samples reach the DAC untouched/i)).toBeNull();
  });

  // review-4 #2: Off is bit-perfect — no amber "Processed" status; on → processed.
  it("the status is neutral (not Processed) when the mode is Off, processed when on", async () => {
    const { io, set } = rgIo({ ...defaultRg, mode: "off" });
    const { container } = render(<ReplayGain tracks={twoAlbumTracks} io={io} />);
    // Off: the applied card is NOT the amber "proc" variant, and says bit-perfect.
    await waitFor(() => expect(container.querySelector(".rg-applied-card")).toBeTruthy());
    expect(container.querySelector(".rg-applied-card.proc")).toBeNull();
    expect(container.querySelector(".rg-applied-card.off")).toBeTruthy();
    expect(screen.getByText(/Off · bit-perfect/)).toBeTruthy();
    // Turn it on → the amber "Processed" status appears.
    fireEvent.click(screen.getByRole("tab", { name: "Track" }));
    await waitFor(() => expect(set.mock.calls.at(-1)![0].mode).toBe("track"));
    await waitFor(() => expect(container.querySelector(".rg-applied-card.proc")).toBeTruthy());
    expect(screen.getByText(/Processed · ReplayGain/)).toBeTruthy();
  });

  // review-4 #1: the table shows the MEASURED gain + peak regardless of mode (even Off),
  // so a successful scan never reads "—"; "Applied as" is neutral "off" when Off.
  it("shows measured gain + peak in the table even when Off; Applied as = off", async () => {
    const { io } = rgIo({ ...defaultRg, mode: "off" });
    render(<ReplayGain tracks={twoAlbumTracks} io={io} />);
    expect(await screen.findByText("Part I")).toBeTruthy();
    // measured values are shown (−6.2 dB gain, 0.97 peak), NOT "—" / "not measured"
    expect(screen.getAllByText("-6.2 dB").length).toBeGreaterThan(0);
    expect(screen.getAllByText("0.97").length).toBeGreaterThan(0);
    expect(screen.queryByText("not measured")).toBeNull();
    // Applied-as chip reads "off" (neutral) while the mode is Off
    expect(screen.getAllByText("off").length).toBeGreaterThan(0);
  });

  // review-5 (hearing safety): a silent file shows "silent" (never a huge boost), and a
  // capped boost shows "capped +12 dB" in the table.
  it("shows 'silent' for a silent file and 'capped +12 dB' when the boost cap acts", async () => {
    const r = rgIo({ ...defaultRg, mode: "track" });
    r.resolve.mockImplementation(async (p: string) =>
      p.includes("silent")
        ? resolved({ silent: true, basis: "silent", source: "none", gainDb: 0, trackGainDb: 38, trackPeak: 0.0003 })
        : resolved({ capped: true, basis: "track", source: "digital", gainDb: 12, trackGainDb: 38, trackPeak: 0.3 }),
    );
    render(<ReplayGain tracks={[{ title: "Quiet", path: "C:/m/silent.flac" }, { title: "Loud tag", path: "C:/m/loud.flac" }]} io={r.io} />);
    expect((await screen.findAllByText("silent")).length).toBeGreaterThan(0); // the silent row's GAIN + chip
    expect(screen.getByText("capped +12 dB")).toBeTruthy();           // the capped row's APPLIED AS
    // the panel documents the cap
    expect(screen.getByText(/limited to/i)).toBeTruthy();
  });

  // review-4 #1: a file with no measured value shows "not measured", not "—".
  it("shows 'not measured' for a file with no ReplayGain value", async () => {
    const r = rgIo({ ...defaultRg, mode: "track" });
    r.resolve.mockImplementation(async () => resolved({ measured: false, trackGainDb: null, albumGainDb: null, trackPeak: null, albumPeak: null, basis: "untagged" }));
    render(<ReplayGain tracks={[{ title: "Lonely", path: "C:/m/x.flac" }]} io={r.io} />);
    expect(await screen.findByText("not measured")).toBeTruthy();
  });

  // review-4 #1: the table RE-RESOLVES after a scan finishes (no reopen needed).
  it("re-resolves the table when a scan finishes (shows fresh values)", async () => {
    const r = rgIo({ ...defaultRg, mode: "track" });
    render(<ReplayGain tracks={twoAlbumTracks} io={r.io} />);
    await waitFor(() => expect(r.resolve).toHaveBeenCalled());
    const before = r.resolve.mock.calls.length;
    await act(async () => { h.emit("replaygain://progress", { done: 2, total: 2, path: "", finished: true, cancelled: false }); });
    await waitFor(() => expect(r.resolve.mock.calls.length).toBeGreaterThan(before));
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
    { name: "ReplayGain", format: null, detail: "digital -6.2 dB", quality: "processed" },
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

  it("renders the live chain with the one colour story + processed badge (option B RG = digital)", () => {
    const eq = { ...flatConfig(), enabled: true, mode: "graphic" as const };
    const { container } = render(<SignalPathView path={livePath} eqConfig={eq} />);
    expect(container.querySelectorAll(".sp-step").length).toBe(7);
    // EQ + Crossfeed + ReplayGain are processed (amber), Source is bit-perfect (green)
    expect(container.querySelectorAll(".sp-dot-amber").length).toBeGreaterThanOrEqual(3);
    expect(container.querySelectorAll(".sp-dot-green").length).toBeGreaterThanOrEqual(2);
    // not bit-perfect → amber summary badge
    expect(screen.getByText(/Processed · not bit-identical/)).toBeTruthy();
    // option B: ReplayGain is DIGITAL in the chain, never "via volume"
    expect(screen.getAllByText("digital").length).toBeGreaterThan(0);
    expect(screen.queryByText(/via volume/i)).toBeNull();
    // the EQ step spells out the real stage ("10-band graphic → 64-bit float"), both in
    // the chain and in the "what changed" Equalizer row.
    expect(screen.getAllByText(/10-band graphic → 64-bit float/).length).toBeGreaterThan(0);
    // "What changed vs the file" lists the full rows with real values
    expect(screen.getByText("Bit depth")).toBeTruthy();
    expect(screen.getByText("Sample rate")).toBeTruthy();
    expect(screen.getByText("Channels")).toBeTruthy();
    expect(screen.getByText("DSP stages")).toBeTruthy();
    expect(screen.getByText(/96 kHz · unchanged/)).toBeTruthy();
  });

  it("shows the green badge when the whole path is bit-perfect", () => {
    render(<SignalPathView path={{ bitPerfect: true, stages: [{ name: "Source", format: "FLAC 24/96", detail: null, quality: "bitPerfect" }] }} />);
    expect(screen.getByText("Bit-perfect to the DAC")).toBeTruthy();
  });

  // ux-006 #1b — honesty is the product. In WASAPI shared mode the Windows mixer owns
  // the samples, so the Output step must NEVER say bit-perfect / exclusive / no-dither,
  // and the whole-path verdict can never be "Bit-perfect". This is the frontend half of
  // the fix (the Rust `build()` now emits the shared Output stage + processed verdict).
  it("shared-mode Output is never shown as bit-perfect / exclusive (R49)", () => {
    const sharedPath: SignalPath = {
      bitPerfect: false,
      stages: [
        { name: "Source", format: "FLAC 24/48", detail: null, quality: "bitPerfect" },
        { name: "Decoder", format: null, detail: "Symphonia", quality: "bitPerfect" },
        { name: "ReplayGain", format: null, detail: "digital -6.0 dB", quality: "processed" },
        { name: "EQ", format: null, detail: "active", quality: "processed" },
        { name: "Crossfeed", format: null, detail: "off", quality: "off" },
        { name: "Output", format: "24/48", detail: "WASAPI shared · Windows mixer", quality: "processed" },
        { name: "Device", format: null, detail: "Speakers (Senary Audio)", quality: "processed" },
      ],
    };
    const eq = { ...flatConfig(), enabled: true, mode: "graphic" as const };
    const { container } = render(<SignalPathView path={sharedPath} eqConfig={eq} />);
    // The Output step names shared mode + the mixer, and its chip is "shared" — never
    // "bit-perfect" / "exclusive".
    const steps = [...container.querySelectorAll(".sp-step")];
    const outStep = steps.find((s) => s.querySelector(".sp-step-name b")?.textContent === "Output")!;
    expect(outStep).toBeTruthy();
    const outText = outStep.textContent ?? "";
    expect(outText).toMatch(/shared/i);
    expect(outText).toMatch(/Windows mixer/i);
    expect(outText).not.toMatch(/bit-perfect/i);
    expect(outText).not.toMatch(/exclusive/i);
    expect(outText).not.toMatch(/no dither/i);
    // The "What changed" Output row shows the shared detail, not the old hardcoded string.
    const outRow = [...container.querySelectorAll(".sp-changed-t tr")].find((tr) => tr.querySelector(".sp-changed-k")?.textContent === "Output")!;
    expect(outRow.textContent).toMatch(/shared/i);
    expect(outRow.textContent).not.toMatch(/exclusive · no dither/i);
    // The whole-path verdict is Processed — never Bit-perfect in shared mode.
    expect(screen.getByText(/Processed · not bit-identical/)).toBeTruthy();
    expect(screen.queryByText("Bit-perfect to the DAC")).toBeNull();
  });
});
