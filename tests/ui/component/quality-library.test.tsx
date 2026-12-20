// Task 6 (silver-ui-001): library quality — scatter (B2) view, scan failure, flagged-only
// filter, usePlaylistVerdicts cache + live ticks, useTrackAnalysis/analyzeOne error paths.
// Quality analysis is read-only: no test here may see a write command.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act, renderHook } from "@testing-library/react";
import type { Analysis, ScanProgress } from "../../../src/features/quality";

const h = vi.hoisted(() => {
  const listeners = new Map<string, Array<(e: { payload: unknown }) => void>>();
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const st = {
    byPath: new Map<string, unknown>(), // path -> analysis | Error
    cached: [] as { path: string; verdict: string; reason?: string }[],
    cachedFails: false,
    scanFails: false,
  };
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    if (cmd === "quality_analyze_track") {
      const r = st.byPath.get(args.path as string);
      if (r instanceof Error) throw r;
      return r ?? null;
    }
    if (cmd === "quality_scan_library") {
      if (st.scanFails) throw new Error("permission denied");
      return null;
    }
    if (cmd === "quality_cached_results") {
      if (st.cachedFails) throw new Error("db locked");
      return st.cached;
    }
    return null;
  });
  const listen = vi.fn(async (channel: string, cb: (e: { payload: unknown }) => void) => {
    const arr = listeners.get(channel) ?? [];
    arr.push(cb);
    listeners.set(channel, arr);
    return () => listeners.set(channel, (listeners.get(channel) ?? []).filter((x) => x !== cb));
  });
  const emit = (channel: string, payload: unknown) => (listeners.get(channel) ?? []).forEach((cb) => cb({ payload }));
  const reset = () => {
    listeners.clear();
    calls.length = 0;
    st.byPath.clear();
    st.cached = [];
    st.cachedFails = false;
    st.scanFails = false;
  };
  return { invoke, listen, emit, calls, st, reset, listeners };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: h.listen }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));

import { QualityLibrary, useLibraryScan, VerdictDonut } from "../../../src/features/quality";
import { DeclaredVsRealScatter } from "../../../src/features/quality/LibraryCharts";
import { usePlaylistVerdicts, normalizePath } from "../../../src/features/quality/usePlaylistVerdicts";
import { analyzeOne, useTrackAnalysis } from "../../../src/features/quality/useQuality";

function Library(props: Omit<React.ComponentProps<typeof QualityLibrary>, "scan">) {
  return <QualityLibrary {...props} scan={useLibraryScan()} />;
}

const analysis = (over: Partial<Analysis> = {}): Analysis => ({
  path: "x", fileSize: 1, mtime: 0, codec: "flac", containerExt: "flac", sampleRate: 96000, channels: 2,
  declaredBits: 24, effectiveBits: 16, durationSeconds: 10, analyzedSeconds: 10, fullTrack: false,
  spectrogram: { timesSec: [], freqsHz: [], db: [], dbMin: -90, dbMax: 0 },
  avgSpectrum: { freqsHz: [], db: [] }, cutoffHz: 22050, cutoffConfidence: 1, nyquistHz: 48000, rolloffDbPerKhz: 0,
  lossy: { detected: false, shelfHz: null, kind: null, score: 0 }, dr: null, integratedLufs: null,
  truePeakDbtp: 0, samplePeakDbfs: 0, clippedSamples: 0, verdict: "upsampled", verdictConfidence: 1, reason: "r", analysisMs: 1,
  ...over,
});

beforeEach(() => h.reset());
afterEach(() => cleanup());

describe("QualityLibrary — scatter (B2) view", () => {
  it("fetches detail for each scanned file and plots one point per analysable file", async () => {
    h.st.cached = [
      { path: "C:/m/A/1.flac", verdict: "upsampled" },
      { path: "C:/m/A/2.flac", verdict: "genuine" },
      { path: "C:/m/A/3.flac", verdict: "genuine" },
    ];
    h.st.byPath.set("C:/m/A/1.flac", analysis({ sampleRate: 96000, cutoffHz: 22050, verdict: "upsampled" }));
    h.st.byPath.set("C:/m/A/2.flac", analysis({ sampleRate: 44100, cutoffHz: 20000, verdict: "genuine" }));
    // 3.flac: the analyzer fails (invoke rejects) → analyzeOne null → skipped, not a crash
    h.st.byPath.set("C:/m/A/3.flac", new Error("decode failed"));
    const { container } = render(<Library chart="b2" />);
    expect(await screen.findByText("2 files · dots below the green line are upsampled.")).toBeTruthy();
    const svg = container.querySelector("svg.q-scatter")!;
    // 2 points (circles) — the frame is a rect/line, ticks are text
    expect(svg.querySelectorAll("circle")).toHaveLength(2);
    const analysed = h.calls.filter((c) => c.cmd === "quality_analyze_track").map((c) => c.args.path);
    expect(analysed).toEqual(["C:/m/A/1.flac", "C:/m/A/2.flac", "C:/m/A/3.flac"]);
    expect(h.calls.every((c) => c.cmd !== "quality_analyze_track" || c.args.full === false)).toBe(true);
    // the B2 view owns the headline: no worst-first list and no donut
    expect(screen.queryByRole("list", { name: "Albums, worst first" })).toBeNull();
    expect(container.querySelector("svg.q-donut")).toBeNull();
  });

  it("shows 'Loading detail…' until the details resolve", async () => {
    h.st.cached = [{ path: "C:/m/A/1.flac", verdict: "genuine" }];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const base = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "quality_analyze_track") await gate;
      return base(cmd, args);
    });
    try {
      h.st.byPath.set("C:/m/A/1.flac", analysis({ verdict: "genuine" }));
      render(<Library chart="b2" />);
      expect(await screen.findByText("Loading detail…")).toBeTruthy();
      release();
      expect(await screen.findByText("1 files · dots below the green line are upsampled.")).toBeTruthy();
    } finally {
      h.invoke.mockImplementation(base);
    }
  });

  it("DeclaredVsRealScatter colours each dot by verdict and labels the reference rates", () => {
    const { container } = render(
      <DeclaredVsRealScatter pts={[
        { declaredHz: 96000, realHz: 22050, verdict: "upsampled" },
        { declaredHz: 44100, realHz: 20000, verdict: "genuine" },
        { declaredHz: 44100, realHz: 16000, verdict: "lossyTranscode" },
      ]} />,
    );
    const dots = [...container.querySelectorAll("svg.q-scatter circle")].map((c) => c.getAttribute("fill"));
    expect(dots).toEqual(["#9c6a1e", "#2f6b3a", "#9c2f22"]);
    // axis labels for the three reference rates
    expect(container.textContent).toContain("22.1k");
    expect(container.textContent).toContain("44.1k");
    expect(container.textContent).toContain("96k");
    expect(container.textContent).toContain("declared Nyquist");
  });

  it("an empty point list renders the axes with no dots", () => {
    const { container } = render(<DeclaredVsRealScatter pts={[]} height={160} />);
    expect(container.querySelectorAll("svg.q-scatter circle")).toHaveLength(0);
    expect(container.querySelector("svg.q-scatter")!.getAttribute("viewBox")).toBe("0 0 420 160");
  });

  it("VerdictDonut with no tracks shows zero and no ring segments", () => {
    const { container } = render(<VerdictDonut counts={{}} />);
    expect(container.querySelectorAll("circle")).toHaveLength(1); // only the base track
    expect(container.textContent).toContain("0");
  });
});

describe("QualityLibrary — scan failure and controls", () => {
  it("a rejected scan shows 'Scan failed: …', returns to the choose button, and a retry works", async () => {
    h.st.scanFails = true;
    render(<Library chart="b1" pickRoots={async () => ["C:/m"]} />);
    fireEvent.click(screen.getByRole("button", { name: /Choose folders to scan/ }));
    expect(await screen.findByText(/Scan failed: Error: permission denied/)).toBeTruthy();
    // not stuck scanning: the scan button is back, cancel is gone
    expect(screen.getByRole("button", { name: /Choose folders to scan/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Cancel scan/ })).toBeNull();
    // retry clears the error
    h.st.scanFails = false;
    fireEvent.click(screen.getByRole("button", { name: /Choose folders to scan/ }));
    await waitFor(() => expect(screen.queryByText(/Scan failed/)).toBeNull());
    expect(h.calls.filter((c) => c.cmd === "quality_scan_library")).toHaveLength(2);
  });

  it("a scan-finished tick carrying an error verdict surfaces the engine's message", async () => {
    render(<Library chart="b1" pickRoots={async () => ["C:/m"]} />);
    fireEvent.click(screen.getByRole("button", { name: /Choose folders to scan/ }));
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "quality_scan_library")).toBe(true));
    await act(async () => {
      h.emit("quality://progress", { done: 0, total: 0, path: "folder missing", verdict: "error", finished: true, cancelled: false });
    });
    expect(await screen.findByText("Scan failed: folder missing")).toBeTruthy();
  });

  it("cancelling the folder picker (null) or choosing none starts no scan", async () => {
    const pickRoots = vi.fn<() => Promise<string[] | null>>(async () => null);
    render(<Library chart="b1" pickRoots={pickRoots} />);
    fireEvent.click(screen.getByRole("button", { name: /Choose folders to scan/ }));
    await waitFor(() => expect(pickRoots).toHaveBeenCalledTimes(1));
    pickRoots.mockResolvedValueOnce([]);
    fireEvent.click(screen.getByRole("button", { name: /Choose folders to scan/ }));
    await waitFor(() => expect(pickRoots).toHaveBeenCalledTimes(2));
    expect(h.calls.some((c) => c.cmd === "quality_scan_library")).toBe(false);
    expect(screen.getByText(/Scan a folder to check every track/)).toBeTruthy();
    expect(screen.getByText(/never changed/)).toBeTruthy();
  });

  it("the default picker outside a folder choice (dialog returns null) starts nothing", async () => {
    render(<Library chart="b1" />);
    fireEvent.click(screen.getByRole("button", { name: /Choose folders to scan/ }));
    await new Promise((r) => setTimeout(r, 20));
    expect(h.calls.some((c) => c.cmd === "quality_scan_library")).toBe(false);
  });

  it("'Flagged only' hides clean albums and shows the empty note when nothing is flagged", async () => {
    h.st.cached = [
      { path: "C:/m/Bad Album/1.flac", verdict: "lossyTranscode" },
      { path: "C:/m/Good Album/1.flac", verdict: "genuine" },
    ];
    render(<Library chart="b1" />);
    expect(await screen.findByText("Bad Album")).toBeTruthy();
    expect(screen.getByText("Good Album")).toBeTruthy();
    // tiles: 1 flagged, 1 verified lossless, 2 scanned
    expect(screen.getByText("flagged").parentElement!.textContent).toContain("1");
    fireEvent.click(screen.getByRole("checkbox", { name: "Flagged only" }));
    expect(screen.getByText("Bad Album")).toBeTruthy();
    expect(screen.queryByText("Good Album")).toBeNull();
  });

  it("'Flagged only' on a clean library shows 'No flagged albums.'", async () => {
    h.st.cached = [{ path: "C:/m/Good/1.flac", verdict: "genuine" }];
    render(<Library chart="b1" />);
    await screen.findByText("Good");
    fireEvent.click(screen.getByRole("checkbox", { name: "Flagged only" }));
    expect(screen.getByText("No flagged albums.")).toBeTruthy();
  });

  it("a failing cache read leaves the first-run empty state (no crash)", async () => {
    h.st.cachedFails = true;
    render(<Library chart="b1" />);
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "quality_cached_results")).toBe(true));
    expect(await screen.findByText(/Scan a folder to check/)).toBeTruthy();
  });
});

describe("usePlaylistVerdicts", () => {
  it("normalizePath is case- and separator-insensitive", () => {
    expect(normalizePath("C:\\Music\\A.FLAC")).toBe("c:/music/a.flac");
  });

  it("loads the cache once and answers verdictFor case/separator-insensitively", async () => {
    h.st.cached = [{ path: "C:\\Music\\A.flac", verdict: "upsampled", reason: "ends at 22k" }];
    const { result } = renderHook(() => usePlaylistVerdicts());
    await waitFor(() => expect(result.current.size).toBe(1));
    expect(result.current.verdictFor("c:/music/a.FLAC")).toEqual({ verdict: "upsampled", reason: "ends at 22k" });
    expect(result.current.verdictFor("C:/Music/other.flac")).toBeNull();
    expect(result.current.verdictFor(null)).toBeNull();
    expect(result.current.verdictFor(undefined)).toBeNull();
    expect(result.current.verdictFor("")).toBeNull();
    expect(h.calls.filter((c) => c.cmd === "quality_cached_results")).toHaveLength(1);
  });

  it("a live scan tick lights up a row; finished and path-less ticks are ignored", async () => {
    const { result } = renderHook(() => usePlaylistVerdicts());
    await waitFor(() => expect(h.listeners.get("quality://progress")?.length).toBe(1));
    const tick = (p: Partial<ScanProgress>) =>
      act(async () => { h.emit("quality://progress", { done: 1, total: 3, path: "", verdict: "", finished: false, cancelled: false, ...p }); });
    await tick({ path: "D:/x/new.flac", verdict: "lossyTranscode" });
    expect(result.current.verdictFor("d:\\x\\NEW.flac")).toEqual({ verdict: "lossyTranscode", reason: "" });
    await tick({ path: "D:/x/fin.flac", verdict: "genuine", finished: true });
    await tick({ path: "", verdict: "genuine" });
    await tick({ path: "D:/x/nov.flac", verdict: "" });
    expect(result.current.size).toBe(1);
  });

  it("keeps a live verdict when the cache load resolves afterwards, and survives a cache failure", async () => {
    h.st.cachedFails = true;
    const { result } = renderHook(() => usePlaylistVerdicts());
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "quality_cached_results")).toBe(true));
    expect(result.current.size).toBe(0);
    await waitFor(() => expect(h.listeners.get("quality://progress")?.length).toBe(1));
    await act(async () => {
      h.emit("quality://progress", { done: 1, total: 1, path: "E:/a.flac", verdict: "genuine", finished: false, cancelled: false });
    });
    expect(result.current.verdictFor("E:/a.flac")?.verdict).toBe("genuine");
  });

  it("unsubscribes from scan ticks on unmount", async () => {
    const { unmount } = renderHook(() => usePlaylistVerdicts());
    await waitFor(() => expect(h.listeners.get("quality://progress")?.length).toBe(1));
    unmount();
    await waitFor(() => expect(h.listeners.get("quality://progress")?.length).toBe(0));
  });
});

describe("useTrackAnalysis / analyzeOne error paths", () => {
  it("analyzeOne returns null instead of throwing when the analyzer rejects", async () => {
    h.st.byPath.set("bad.flac", new Error("boom"));
    await expect(analyzeOne("bad.flac")).resolves.toBeNull();
    h.st.byPath.set("ok.flac", analysis());
    await expect(analyzeOne("ok.flac")).resolves.toMatchObject({ sampleRate: 96000 });
  });

  it("analyze failure sets the error, clears loading and leaves no analysis", async () => {
    h.st.byPath.set("bad.flac", new Error("decode failed"));
    const { result } = renderHook(() => useTrackAnalysis());
    await act(async () => { await result.current.analyze("bad.flac"); });
    expect(result.current.error).toBe("Error: decode failed");
    expect(result.current.loading).toBe(false);
    expect(result.current.analysis).toBeNull();
  });

  it("passes full:true for a full-track analysis and clear() resets state", async () => {
    h.st.byPath.set("ok.flac", analysis());
    const { result } = renderHook(() => useTrackAnalysis());
    await act(async () => { await result.current.analyze("ok.flac", true); });
    expect(h.calls.find((c) => c.cmd === "quality_analyze_track")!.args).toEqual({ path: "ok.flac", full: true });
    expect(result.current.analysis).not.toBeNull();
    act(() => result.current.clear());
    expect(result.current.analysis).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it("a slow earlier analysis cannot overwrite a newer one (out-of-order resolve)", async () => {
    let releaseFirst!: () => void;
    const first = new Promise<void>((r) => { releaseFirst = r; });
    const base = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "quality_analyze_track" && args?.path === "slow.flac") await first;
      return base(cmd, args);
    });
    try {
      h.st.byPath.set("slow.flac", analysis({ verdict: "lossyTranscode" }));
      h.st.byPath.set("fast.flac", analysis({ verdict: "genuine" }));
      const { result } = renderHook(() => useTrackAnalysis());
      let p1!: Promise<void>;
      act(() => { p1 = result.current.analyze("slow.flac"); });
      await act(async () => { await result.current.analyze("fast.flac"); });
      expect(result.current.analysis?.verdict).toBe("genuine");
      await act(async () => { releaseFirst(); await p1; });
      expect(result.current.analysis?.verdict).toBe("genuine"); // stale result dropped
      expect(result.current.loading).toBe(false);
    } finally {
      h.invoke.mockImplementation(base);
    }
  });
});
