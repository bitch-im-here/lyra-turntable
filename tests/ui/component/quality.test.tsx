// menu-001 — Quality UI: the charts render from the analyzer output, the per-track
// panel analyzes the playing file, and the library scan follows the progress
// channel (start → ticks → finished) building the donut + worst-first list. All
// read-only: the panels never call a write command.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act, within } from "@testing-library/react";
import type { Analysis, ScanProgress } from "../../../src/quality/types";

// Controllable Tauri event bus so the test can emit scan progress.
const h = vi.hoisted(() => {
  const listeners = new Map<string, Array<(e: { payload: unknown }) => void>>();
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let analysis: Analysis | null = null;
  let cached: { path: string; verdict: string }[] = [];
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    if (cmd === "quality_analyze_track") return analysis;
    if (cmd === "quality_scan_library") return null;
    if (cmd === "quality_cancel") return null;
    if (cmd === "quality_cached_results") return cached;
    return null;
  });
  const listen = vi.fn(async (channel: string, cb: (e: { payload: unknown }) => void) => {
    const arr = listeners.get(channel) ?? [];
    arr.push(cb);
    listeners.set(channel, arr);
    return () => { const a = listeners.get(channel) ?? []; listeners.set(channel, a.filter((x) => x !== cb)); };
  });
  const emit = (channel: string, payload: unknown) => (listeners.get(channel) ?? []).forEach((cb) => cb({ payload }));
  const setAnalysis = (a: Analysis | null) => { analysis = a; };
  const setCached = (rows: { path: string; verdict: string }[]) => { cached = rows; };
  const reset = () => { listeners.clear(); calls.length = 0; analysis = null; cached = []; };
  return { invoke, listen, emit, setAnalysis, setCached, calls, reset };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: h.listen }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));

import { QualityTrack } from "../../../src/quality/QualityTrack";
import { QualityLibrary } from "../../../src/quality/QualityLibrary";
import { useLibraryScan } from "../../../src/quality/useQuality";

function Library(props: Omit<React.ComponentProps<typeof QualityLibrary>, "scan">) {
  return <QualityLibrary {...props} scan={useLibraryScan()} />;
}
import { RulerSummary, SpectrumCurve, VerdictDonut, WorstFirstList } from "../../../src/quality/charts";

function fakeAnalysis(over: Partial<Analysis> = {}): Analysis {
  return {
    path: "C:/music/a.flac", fileSize: 1000, mtime: 0, codec: "flac", containerExt: "flac",
    sampleRate: 96000, channels: 2, declaredBits: 24, effectiveBits: 16, durationSeconds: 200,
    analyzedSeconds: 30, fullTrack: false,
    spectrogram: { timesSec: [0, 1, 2], freqsHz: [100, 1000, 10000], db: [[-10, -20, -80], [-12, -22, -82], [-11, -21, -81]], dbMin: -90, dbMax: 0 },
    avgSpectrum: { freqsHz: [100, 1000, 10000, 22050], db: [-10, -20, -40, -75] },
    cutoffHz: 22050, cutoffConfidence: 0.9, nyquistHz: 48000, rolloffDbPerKhz: -40,
    lossy: { detected: false, shelfHz: null, kind: null, score: 0 },
    dr: 12.3, integratedLufs: -14.2, truePeakDbtp: -1.1, samplePeakDbfs: -1.5, clippedSamples: 0,
    verdict: "upsampled", verdictConfidence: 0.88, reason: "Content ends at 22.0kHz but the file is 96kHz — upsampled.",
    analysisMs: 42, ...over,
  };
}

describe("quality charts render from analyzer output", () => {
  afterEach(() => cleanup());
  it("A3 ruler shows bandwidth + bit-depth bars", () => {
    const { container } = render(<RulerSummary a={fakeAnalysis()} />);
    expect(container.querySelectorAll(".q-bar")).toHaveLength(2);
    expect(container.querySelectorAll(".q-bar-fill")).toHaveLength(2);
  });
  it("A2 spectrum draws a curve path and axis labels", () => {
    const { container } = render(<SpectrumCurve a={fakeAnalysis()} />);
    expect(container.querySelector("svg.q-spectrum")).toBeTruthy();
    expect(container.querySelector("path.q-spectrum-line")).toBeTruthy();
  });
  it("B1 donut renders a ring segment per non-empty verdict", () => {
    const { container } = render(<VerdictDonut counts={{ genuine: 3, upsampled: 2 }} />);
    expect(container.querySelector("svg.q-donut")).toBeTruthy();
    // base track + 2 segments
    expect(container.querySelectorAll("circle").length).toBeGreaterThanOrEqual(3);
  });
  it("B3 worst-first list renders one row per album", () => {
    render(
      <WorstFirstList rows={[
        { name: "Album X", worst: "lossyTranscode", count: 10, flagged: 4 },
        { name: "Album Y", worst: "genuine", count: 8, flagged: 0 },
      ]} />,
    );
    expect(screen.getByText("Album X")).toBeTruthy();
    expect(screen.getByText("Album Y")).toBeTruthy();
  });
});

describe("QualityTrack — analyzes the playing file", () => {
  beforeEach(() => h.reset());
  afterEach(() => cleanup());

  it("shows nothing-playing when there is no file", () => {
    render(<QualityTrack trackPath={null} trackLabel={null} chart="a2" />);
    expect(screen.getByText("Nothing playing")).toBeTruthy();
    expect(h.calls.some((c) => c.cmd === "quality_analyze_track")).toBe(false);
  });

  it("analyzes a file and shows its verdict + ruler + hero chart", async () => {
    h.setAnalysis(fakeAnalysis());
    const { container } = render(<QualityTrack trackPath="C:/music/a.flac" trackLabel="A — B" chart="a2" />);
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "quality_analyze_track")).toBe(true));
    expect(await screen.findByText("Upsampled")).toBeTruthy();
    expect(container.querySelector(".q-ruler")).toBeTruthy();
    expect(container.querySelector("svg.q-spectrum")).toBeTruthy(); // a2 hero
    // read-only: never a write command
    expect(h.calls.every((c) => !/write|retag|rename|set_tag/.test(c.cmd))).toBe(true);
  });

  it("the A1 style shows the spectrogram as the hero", async () => {
    h.setAnalysis(fakeAnalysis());
    const { container } = render(<QualityTrack trackPath="C:/music/a.flac" trackLabel="A" chart="a1" />);
    await screen.findByText("Upsampled");
    expect(container.querySelector("svg.q-spectrogram")).toBeTruthy();
  });
});

describe("QualityLibrary — scan + progress + donut", () => {
  it("keeps a failed scan inconclusive even alongside a genuine track", async () => {
    h.setCached([{ path: "Album/a.flac", verdict: "genuine" }, { path: "Album/b.flac", verdict: "error" }]);
    render(<Library chart="b1" />);
    const albums = await screen.findByRole("list", { name: "Albums, worst first" });
    expect(within(albums).getByText("Inconclusive")).toBeTruthy();
  });

  beforeEach(() => h.reset());
  afterEach(() => cleanup());

  it("scans a chosen folder, follows progress, and builds the donut + worst-first list", async () => {
    const pickRoots = vi.fn(async () => ["C:/music"]);
    render(<Library chart="b1" pickRoots={pickRoots} />);
    fireEvent.click(screen.getByRole("button", { name: /Choose folders to scan/ }));
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "quality_scan_library")).toBe(true));

    const ticks: ScanProgress[] = [
      { done: 1, total: 2, path: "C:/music/Album A/1.flac", verdict: "upsampled", finished: false, cancelled: false },
      { done: 2, total: 2, path: "C:/music/Album A/2.flac", verdict: "genuine", finished: false, cancelled: false },
      { done: 2, total: 2, path: "", verdict: "", finished: true, cancelled: false },
    ];
    await act(async () => { ticks.forEach((t) => h.emit("quality://progress", t)); });

    // donut + legend from the 2 scanned tracks (center shows the verified-lossless %)
    expect(await screen.findByText(/Scanned 2 files/)).toBeTruthy();
    const donut = document.querySelector("svg.q-donut");
    expect(donut).toBeTruthy();
    expect(within(donut as unknown as HTMLElement).getByText("50%")).toBeTruthy(); // 1 of 2 genuine
    // worst-first list has the album (flagged 1/2)
    expect(screen.getByText("Album A")).toBeTruthy();
  });

  // fix-ux-003 B3: switching away from Library and back (a remount) must restore the
  // cached scan results from analysis.sqlite, not fall back to the empty "Scan your
  // music" state. No scan is started here; the panel loads quality_cached_results on mount.
  it("restores cached results on mount (no empty state after a panel switch)", async () => {
    h.setCached([
      { path: "C:/music/Album A/1.flac", verdict: "upsampled" },
      { path: "C:/music/Album A/2.flac", verdict: "genuine" },
      { path: "C:/music/Album B/1.flac", verdict: "genuine" },
    ]);
    render(<Library chart="b1" />);
    // The on-mount cache load calls quality_cached_results (read-only).
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "quality_cached_results")).toBe(true));
    // Results are shown — the donut + tiles appear, NOT the "Scan a folder…" empty hint.
    expect(await screen.findByText(/Scanned 3 files/)).toBeTruthy();
    expect(document.querySelector("svg.q-donut")).toBeTruthy();
    expect(screen.queryByText(/Scan a folder to check/)).toBeNull();
    // No scan was started, and nothing was written (read-only).
    expect(h.calls.some((c) => c.cmd === "quality_scan_library")).toBe(false);
    expect(h.calls.every((c) => !/write|retag|rename|scan_library/.test(c.cmd))).toBe(true);
  });

  it("stays on the empty state when the cache is empty (first run)", async () => {
    h.setCached([]);
    render(<Library chart="b1" />);
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "quality_cached_results")).toBe(true));
    expect(await screen.findByText(/Scan a folder to check/)).toBeTruthy();
  });

  it("cancel calls quality_cancel", async () => {
    const pickRoots = vi.fn(async () => ["C:/music"]);
    render(<Library chart="b1" pickRoots={pickRoots} />);
    fireEvent.click(screen.getByRole("button", { name: /Choose folders to scan/ }));
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "quality_scan_library")).toBe(true));
    expect(screen.getByText("Finding audio files…")).toBeTruthy();
    // Cancel is available before discovery reports a total.
    fireEvent.click(await screen.findByRole("button", { name: /Cancel scan/ }));
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "quality_cancel")).toBe(true));
  });

  it("keeps scanning when the Library panel closes and flushes rows on cancel", async () => {
    function Host({ show }: { show: boolean }) {
      const scan = useLibraryScan(show);
      return show ? <QualityLibrary chart="b1" scan={scan} pickRoots={async () => ["C:/music"]} /> : null;
    }
    const view = render(<Host show />);
    fireEvent.click(screen.getByRole("button", { name: /Choose folders to scan/ }));
    await screen.findByRole("button", { name: /Cancel scan/ });
    view.rerender(<Host show={false} />);
    await act(async () => h.emit("quality://progress", {
      done: 1, total: 2, path: "C:/music/Album/a.flac", verdict: "error", finished: false, cancelled: false,
    }));
    view.rerender(<Host show />);
    fireEvent.click(screen.getByRole("button", { name: /Cancel scan/ }));
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "quality_cancel")).toBe(true));
    await act(async () => h.emit("quality://progress", {
      done: 1, total: 2, path: "", verdict: "", finished: true, cancelled: true,
    }));
    expect(screen.getByText("Cancelled at 1/2")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Albums, worst first" })).getByText("Inconclusive")).toBeTruthy();
  });
});
