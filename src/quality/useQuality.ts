// React hooks over the quality commands (src-tauri/src/quality.rs):
//   * useTrackAnalysis — analyze one file, cached by the Rust side, read-only.
//   * useLibraryScan   — start/cancel a background scan, follow `quality://progress`.
// Both degrade gracefully outside Tauri (plain browser / tests): invoke is mocked
// or absent, so calls that reject just surface as an error state.

import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { verdictMeta, type Verdict, type Analysis, type ScanProgress } from "./types";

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

export type ScanRow = { path: string; verdict: Verdict };

export type ScanState = {
  scanning: boolean;
  done: number;
  total: number;
  finished: boolean;
  cancelled: boolean;
  rows: ScanRow[];
  error: string | null;
  start: (roots: string[]) => Promise<void>;
  cancel: () => Promise<void>;
  reset: () => void;
};

export function useLibraryScan(): ScanState {
  const [scanning, setScanning] = useState(false);
  const [done, setDone] = useState(0);
  const [total, setTotal] = useState(0);
  const [finished, setFinished] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [rows, setRows] = useState<ScanRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  // Restore previously-scanned results from the on-disk analysis cache when the panel
  // mounts (fix-ux-003 B3). Switching away from Library and back, or restarting the app,
  // unmounts this hook and drops its in-memory rows; without this the panel fell back to
  // the empty "Scan your music" state even though the verdicts are cached in
  // analysis.sqlite. Read-only: no audio file is re-read. A scan the user starts
  // afterwards calls reset(), so this never fights a fresh scan.
  // NOTE: no persisted "already loaded" ref guard — under React.StrictMode (main.tsx) the
  // effect runs mount→unmount→remount; a ref guard would skip the second run while the
  // first run's result is discarded by its `alive=false` cleanup, so rows never load. The
  // `[]` deps already make this run once per real mount; the `alive` flag handles cleanup.
  useEffect(() => {
    if (!inTauri) return;
    let alive = true;
    void invoke<{ path: string; verdict: string }[]>("quality_cached_results")
      .then((cached) => {
        if (!alive || !cached || !cached.length) return;
        // Only adopt the cache if nothing has been scanned this mount yet (guard against a
        // scan that started before this async call resolved).
        setRows((prev) => (prev.length ? prev : cached.map((c) => ({ path: c.path, verdict: verdictMeta(c.verdict).key }))));
        setDone((d) => (d ? d : cached.length));
        setTotal((t) => (t ? t : cached.length));
        setFinished(true);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Subscribe to progress ticks for the whole lifetime of the panel.
  useEffect(() => {
    if (!inTauri) return;
    let alive = true;
    const un = listen<ScanProgress>(SCAN_CHANNEL, (e) => {
      if (!alive) return;
      const p = e.payload;
      setDone(p.done);
      if (p.total) setTotal(p.total);
      if (p.finished) {
        if (p.verdict === "error") setError(p.path);
        setScanning(false);
        setFinished(true);
        setCancelled(p.cancelled);
      } else if (p.path) {
        setRows((prev) => [...prev, { path: p.path, verdict: verdictMeta(p.verdict).key }]);
      }
    });
    return () => {
      alive = false;
      void un.then((f) => f());
    };
  }, []);

  const reset = useCallback(() => {
    setDone(0);
    setTotal(0);
    setFinished(false);
    setCancelled(false);
    setRows([]);
    setError(null);
  }, []);

  const start = useCallback(
    async (roots: string[]) => {
      if (!roots.length) return;
      reset();
      setScanning(true);
      try {
        const t = await invoke<number>("quality_scan_library", { roots });
        setTotal(t);
        if (t === 0) {
          // Nothing to scan: the Rust side still runs the thread and emits a
          // `finished` tick, but surface the empty case immediately.
          setScanning(false);
          setFinished(true);
        }
      } catch (e) {
        setScanning(false);
        setError(String(e));
      }
    },
    [reset],
  );

  const cancel = useCallback(async () => {
    try {
      await invoke("quality_cancel");
    } catch {
      /* nothing running */
    }
  }, []);

  return { scanning, done, total, finished, cancelled, rows, error, start, cancel, reset };
}

/** Analyze one file and return it (for lazy B2 scatter detail), cached by Rust. */
export async function analyzeOne(path: string): Promise<Analysis | null> {
  try {
    return await invoke<Analysis>("quality_analyze_track", { path, full: false });
  } catch {
    return null;
  }
}
