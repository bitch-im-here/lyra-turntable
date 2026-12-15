// ux-005 #3 — cached quality verdicts for the PLAYLIST rows.
//
// The Quality/Library panels analyse files and cache each `(path, verdict, reason)` in
// analysis.sqlite (read-only w.r.t. the audio files). This hook loads that cache once and
// exposes a `verdictFor(trackKey)` lookup so each playlist row can show a small verdict
// pill (same colours as the Library legend) when — and only when — that file has a cached
// verdict. A row for a not-yet-analysed file gets no pill.
//
// It stays fresh without a restart: it subscribes to the same `quality://progress` ticks
// the Library scan emits, so analysing files (in the Library panel) lights up their
// playlist rows live. Degrades to an empty map outside Tauri (tests / plain browser).

import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ScanProgress } from "./types";

const inTauri = "__TAURI_INTERNALS__" in window;
const SCAN_CHANNEL = "quality://progress";

export type RowVerdict = { verdict: string; reason: string };

type CachedRow = { path: string; verdict: string; reason: string };

/** Normalise a file path for case/separator-insensitive matching between the playlist
 *  track key and the cached analysis path (Windows paths, mixed `\`/`/`, drive case). */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

export type PlaylistVerdicts = {
  /** The cached verdict+reason for a track key (file path), or null if none/unanalysed. */
  verdictFor: (trackKey: string | null | undefined) => RowVerdict | null;
  /** How many cached verdicts are loaded (for tests / debugging). */
  size: number;
};

export function usePlaylistVerdicts(): PlaylistVerdicts {
  // A plain object keyed by normalised path. Replaced (new identity) on every change so
  // consumers re-render. Starts empty; filled from the cache and progress ticks.
  const [map, setMap] = useState<Record<string, RowVerdict>>({});

  // Load the whole cache once on mount. Read-only; no audio file is touched.
  useEffect(() => {
    if (!inTauri) return;
    let alive = true;
    void invoke<CachedRow[]>("quality_cached_results")
      .then((rows) => {
        if (!alive || !rows?.length) return;
        const next: Record<string, RowVerdict> = {};
        for (const r of rows) next[normalizePath(r.path)] = { verdict: r.verdict, reason: r.reason };
        setMap((prev) => ({ ...next, ...prev })); // keep anything a live tick already added
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  // Follow live scan ticks so newly-analysed files light up their playlist rows at once.
  useEffect(() => {
    if (!inTauri) return;
    let alive = true;
    const un = listen<ScanProgress>(SCAN_CHANNEL, (e) => {
      if (!alive) return;
      const p = e.payload;
      if (p.finished || !p.path || !p.verdict) return;
      setMap((prev) => ({ ...prev, [normalizePath(p.path)]: { verdict: p.verdict, reason: "" } }));
    });
    return () => { alive = false; void un.then((f) => f()); };
  }, []);

  const verdictFor = useCallback(
    (trackKey: string | null | undefined): RowVerdict | null => {
      if (!trackKey) return null;
      return map[normalizePath(trackKey)] ?? null;
    },
    [map],
  );

  return { verdictFor, size: Object.keys(map).length };
}
