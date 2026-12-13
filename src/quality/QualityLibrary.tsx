// Library quality mode (design-005 QualityLibrary v2): a B1 verdict donut headline
// with stat tiles plus a B3 per-album worst-first list to act on, or the B2
// declared-vs-real scatter as the selectable "analyst" view. Scan progress + cancel,
// cached results, read-only on files. The headline chart style comes from
// Settings → Appearance → Charts.

import { useEffect, useMemo, useState } from "react";
import { open as pickDialog } from "@tauri-apps/plugin-dialog";
import { useLibraryScan, analyzeOne, type ScanRow } from "./useQuality";
import { VerdictDonut, WorstFirstList, DeclaredVsRealScatter, type AlbumRow, type ScatterPt } from "./charts";
import { VERDICTS, type Verdict } from "./types";
import type { LibChart } from "../appearance";

const inTauri = "__TAURI_INTERNALS__" in window;

// Worst-first severity: a lossy transcode is worse than an upsample, etc.
const SEVERITY: Record<string, number> = { lossyTranscode: 4, upsampled: 3, bitPadded: 2, unknown: 1, genuine: 0 };
const FLAGGED = new Set(["lossyTranscode", "upsampled", "bitPadded"]);

const parent = (p: string) => {
  const parts = p.split(/[\\/]/);
  parts.pop();
  return parts.join("/");
};
const parentName = (p: string) => {
  const d = parent(p);
  const n = d.split(/[\\/]/).pop();
  return n && n.length ? n : d || "(root)";
};

export function QualityLibrary({
  chart,
  // injected for tests: override the folder picker (default = Tauri dialog)
  pickRoots,
}: {
  chart: LibChart;
  pickRoots?: () => Promise<string[] | null>;
}) {
  const scan = useLibraryScan();
  const [flaggedOnly, setFlaggedOnly] = useState(false);

  const pick =
    pickRoots ??
    (async () => {
      if (!inTauri) return null;
      const r = await pickDialog({ directory: true, multiple: true, title: "Choose folders to scan" });
      if (!r) return null;
      return ([] as string[]).concat(r);
    });

  const choose = async () => {
    const roots = await pick();
    if (roots && roots.length) void scan.start(roots);
  };

  // Verdict counts for the donut + tiles.
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const r of scan.rows) c[r.verdict] = (c[r.verdict] ?? 0) + 1;
    return c;
  }, [scan.rows]);
  const flaggedCount = useMemo(
    () => scan.rows.reduce((n, r) => n + (FLAGGED.has(r.verdict) ? 1 : 0), 0),
    [scan.rows],
  );

  // Per-album worst-first rows (B3).
  const albums = useMemo(() => buildAlbums(scan.rows, flaggedOnly), [scan.rows, flaggedOnly]);

  const pct = scan.total ? Math.round((scan.done / scan.total) * 100) : 0;

  return (
    <section className="featpanel q-library" aria-label="Library quality">
      <header className="featpanel-head">
        <p className="kicker">Library quality</p>
        <h1 className="featpanel-title">Scan your music</h1>
      </header>

      {/* Scan controls + progress */}
      <div className="q-scanbar">
        {!scan.scanning ? (
          <button type="button" className="q-scan-btn" onClick={choose}>
            {scan.rows.length ? "Scan more folders…" : "Choose folders to scan…"}
          </button>
        ) : (
          <button type="button" className="q-cancel-btn" onClick={() => void scan.cancel()}>
            Cancel scan
          </button>
        )}
        {(scan.scanning || scan.finished) && (
          <div className="q-progress" role="progressbar" aria-valuemin={0} aria-valuemax={scan.total} aria-valuenow={scan.done}>
            <div className="q-progress-bar"><i style={{ width: `${pct}%` }} /></div>
            <span className="q-progress-txt">
              {scan.scanning
                ? `Scanning… ${scan.done}/${scan.total}`
                : scan.cancelled
                  ? `Cancelled at ${scan.done}/${scan.total}`
                  : `Scanned ${scan.done} file${scan.done === 1 ? "" : "s"}`}
            </span>
          </div>
        )}
      </div>

      {scan.error && <div className="q-error">Scan failed: {scan.error}</div>}

      {scan.rows.length === 0 && !scan.scanning ? (
        <div className="q-empty">
          <p>Scan a folder to check every track for upsampling, lossy transcodes and bit-padding.</p>
          <p className="hint">Results are cached and read-only — your audio files are never changed.</p>
        </div>
      ) : (
        <>
          {/* Headline chart (selectable) */}
          {chart === "b2" ? (
            <ScatterView rows={scan.rows} />
          ) : (
            <div className="q-headline">
              <VerdictDonut
                counts={counts}
                centerMain={scan.done ? `${Math.round(((counts["genuine"] ?? 0) / scan.done) * 100)}%` : "—"}
                centerSub="verified lossless"
              />
              <ul className="q-legend">
                {VERDICTS.map((m) => (
                  <li key={m.key}>
                    <i className="q-legend-dot" style={{ background: m.color }} />
                    <span className="q-legend-l">{m.label}</span>
                    <span className="q-legend-n">{counts[m.key] ?? 0}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Stat tiles */}
          <div className="q-tiles">
            <Tile n={flaggedCount} l="flagged" tone="warn" />
            <Tile n={counts["genuine"] ?? 0} l="verified lossless" tone="ok" />
            <Tile n={scan.done} l="scanned" tone="plain" />
          </div>

          {/* B3 worst-first album list (always shown unless the scatter owns the view) */}
          {chart !== "b2" && (
            <>
              <div className="q-worst-head">
                <span>Albums — worst first</span>
                <label className="q-flagtoggle">
                  <input type="checkbox" checked={flaggedOnly} onChange={(e) => setFlaggedOnly(e.target.checked)} />
                  <span>Flagged only</span>
                </label>
              </div>
              {albums.length ? (
                <WorstFirstList rows={albums} />
              ) : (
                <p className="hint q-worst-empty">No flagged albums — everything scanned is clean.</p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

function buildAlbums(rows: ScanRow[], flaggedOnly: boolean): AlbumRow[] {
  const byDir = new Map<string, { worst: Verdict; count: number; flagged: number }>();
  for (const r of rows) {
    const key = parent(r.path) || r.path;
    const cur = byDir.get(key) ?? { worst: "genuine" as Verdict, count: 0, flagged: 0 };
    cur.count++;
    if (FLAGGED.has(r.verdict)) cur.flagged++;
    if ((SEVERITY[r.verdict] ?? 0) > (SEVERITY[cur.worst] ?? 0)) cur.worst = r.verdict as Verdict;
    byDir.set(key, cur);
  }
  let out: AlbumRow[] = [...byDir.entries()].map(([dir, v]) => ({ name: parentName(dir + "/x"), ...v }));
  if (flaggedOnly) out = out.filter((a) => a.flagged > 0);
  out.sort((a, b) => (SEVERITY[b.worst] ?? 0) - (SEVERITY[a.worst] ?? 0) || b.flagged - a.flagged || b.count - a.count);
  return out.slice(0, 50);
}

// B2 scatter: lazily fetch declared rate + detected bandwidth for the scanned files
// (cached by Rust). Capped so an "analyst" view never storms the engine.
function ScatterView({ rows }: { rows: ScanRow[] }) {
  const [pts, setPts] = useState<ScatterPt[]>([]);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let alive = true;
    const paths = rows.slice(0, 300).map((r) => r.path);
    if (!paths.length) {
      setPts([]);
      return;
    }
    setLoading(true);
    (async () => {
      const acc: ScatterPt[] = [];
      for (const p of paths) {
        if (!alive) return;
        const a = await analyzeOne(p);
        if (a && a.sampleRate > 0) acc.push({ declaredHz: a.sampleRate, realHz: a.cutoffHz, verdict: a.verdict });
      }
      if (alive) {
        setPts(acc);
        setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [rows]);
  return (
    <div className="q-headline q-scatter-wrap">
      <DeclaredVsRealScatter pts={pts} />
      <p className="hint">
        {loading ? "Loading detail…" : `${pts.length} files · dots below the green line are upsampled.`}
      </p>
    </div>
  );
}

function Tile({ n, l, tone }: { n: number; l: string; tone: "ok" | "warn" | "plain" }) {
  return (
    <div className={"q-tile q-tile-" + tone}>
      <span className="q-tile-n">{n}</span>
      <span className="q-tile-l">{l}</span>
    </div>
  );
}
