// React hooks over the quality commands (src-tauri/src/quality.rs):
//   * useTrackAnalysis — analyze one file, cached by the Rust side, read-only.
//   * useLibraryScan   — start/cancel a background scan, follow `quality://progress`.
// Both degrade gracefully outside Tauri (plain browser / tests): invoke is mocked
// or absent, so calls that reject just surface as an error state.

import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { verdictMeta, type Verdict, type Analysis, type ScanProgress } from "./types";
import type { AlbumRow } from "./charts";

const inTauri = "__TAURI_INTERNALS__" in window;
const SCAN_CHANNEL = "quality://progress";

export type TrackState = {
  analysis: Analysis | null;
  loading: boolean;
  error: string | null;
  /** Analyze `path` (fast first-30-seconds pass unless `full`). */
  analyze: (path: string, full?: boolean) => Promise<void>;
  clear: () => void;
};

export function useTrackAnalysis(): TrackState {
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Guard against an out-of-order resolve when the user analyzes a new file
  // before the previous analysis returns.
  const reqId = useRef(0);

  const analyze = useCallback(async (path: string, full?: boolean) => {
    const id = ++reqId.current;
    setLoading(true);
    setError(null);
    try {
      const a = await invoke<Analysis>("quality_analyze_track", { path, full: !!full });
      if (id === reqId.current) setAnalysis(a);
    } catch (e) {
      if (id === reqId.current) setError(String(e));
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, []);

  const clear = useCallback(() => {
    reqId.current++;
    setAnalysis(null);
    setError(null);
    setLoading(false);
  }, []);

  return { analysis, loading, error, analyze, clear };
}

const SEVERITY: Record<Verdict, number> = { lossyTranscode: 4, upsampled: 3, bitPadded: 2, unknown: 1, genuine: 0 };

function newResults() {
  return {
    counts: {} as Partial<Record<Verdict, number>>,
    flagged: 0,
    albums: new Map<string, AlbumRow>(),
    sample: [] as string[],
    details: new Map<string, Promise<Analysis | null>>(),
  };
}

function addResult(results: ReturnType<typeof newResults>, path: string, label: string) {
  const verdict = verdictMeta(label).key;
  const flagged = SEVERITY[verdict] >= SEVERITY.bitPadded;
  results.counts[verdict] = (results.counts[verdict] ?? 0) + 1;
  if (flagged) results.flagged++;
  const parts = path.split(/[\\/]/);
  parts.pop();
  const dir = parts.join("/") || path;
  const album = results.albums.get(dir) ?? { name: dir.split("/").pop() || dir, worst: "genuine", count: 0, flagged: 0 };
  album.count++;
  if (flagged) album.flagged++;
  if (SEVERITY[verdict] > SEVERITY[album.worst]) album.worst = verdict;
  results.albums.set(dir, album);
  if (results.sample.length < 300) results.sample = [...results.sample, path];
}

function snapshot(results: ReturnType<typeof newResults>, finished: boolean) {
  return {
    counts: { ...results.counts },
    flagged: results.flagged,
    sample: results.sample,
    details: results.details,
    // Rank albums once, including when a scan is cancelled with partial results.
    albums: finished ? [...results.albums.values()].sort((a, b) =>
      SEVERITY[b.worst] - SEVERITY[a.worst] || b.flagged - a.flagged || b.count - a.count) : [],
  };
}

export type ScanState = ReturnType<typeof useLibraryScan>;

export function useLibraryScan(active = true) {
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0, finished: false, cancelled: false });
  const [error, setError] = useState<string | null>(null);
  const results = useRef(newResults());
  const [summary, setSummary] = useState(() => snapshot(results.current, false));
  const busy = useRef(false);
  const populated = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (!inTauri || !active || populated.current) return;
    let alive = true;
    void invoke<{ path: string; verdict: string }[]>("quality_cached_results")
      .then((cached) => {
        if (!alive || !cached?.length || populated.current) return;
        populated.current = true;
        for (const row of cached) addResult(results.current, row.path, row.verdict);
        setSummary(snapshot(results.current, true));
        setProgress({ done: cached.length, total: cached.length, finished: true, cancelled: false });
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [active]);

  useEffect(() => {
    if (!inTauri) return;
    let alive = true;
    let latest: ScanProgress;
    const publish = () => {
      clearTimeout(timer.current);
      timer.current = undefined;
      setProgress(latest);
      setSummary(snapshot(results.current, latest.finished));
    };
    const un = listen<ScanProgress>(SCAN_CHANNEL, ({ payload: p }) => {
      if (!alive) return;
      if (!busy.current && !p.finished) {
        busy.current = true;
        results.current = newResults();
        setScanning(true);
      }
      populated.current = true;
      latest = p;
      if (p.finished) {
        busy.current = false;
        if (p.verdict === "error") setError(p.path);
        setScanning(false);
        publish();
      } else {
        if (p.path) addResult(results.current, p.path, p.verdict);
        timer.current ??= setTimeout(publish, 100);
      }
    });
    return () => {
      alive = false;
      clearTimeout(timer.current);
      timer.current = undefined;
      void un.then((f) => f());
    };
  }, []);

  const start = useCallback(async (roots: string[]) => {
    if (!roots.length || busy.current) return;
    busy.current = true;
    populated.current = true;
    const scan = newResults();
    results.current = scan;
    setSummary(snapshot(scan, false));
    setProgress({ done: 0, total: 0, finished: false, cancelled: false });
    setError(null);
    setScanning(true);
    try {
      const total = await invoke<number>("quality_scan_library", { roots });
      if (results.current === scan && busy.current) setProgress((p) => ({ ...p, total }));
    } catch (e) {
      if (results.current !== scan) return;
      busy.current = false;
      setScanning(false);
      setError(String(e));
    }
  }, []);

  const cancel = useCallback(async () => {
    try {
      await invoke("quality_cancel");
    } catch {
      /* nothing running */
    }
  }, []);

  return { scanning, ...progress, ...summary, error, start, cancel };
}

/** Analyze one file and return it (for lazy B2 scatter detail), cached by Rust. */
export async function analyzeOne(path: string): Promise<Analysis | null> {
  try {
    return await invoke<Analysis>("quality_analyze_track", { path, full: false });
  } catch {
    return null;
  }
}
