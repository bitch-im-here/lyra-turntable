// Library quality mode (design-005 QualityLibrary v2): a B1 verdict donut headline
// with stat tiles plus a B3 per-album worst-first list to act on, or the B2
// declared-vs-real scatter as the selectable "analyst" view. Scan progress + cancel,
// cached results, read-only on files. The headline chart style comes from
// Settings → Appearance → Charts.

import { useEffect, useState } from "react";
import { open as pickDialog } from "@tauri-apps/plugin-dialog";
import { analyzeOne, type ScanState } from "./useQuality";
import { VerdictDonut, WorstFirstList, DeclaredVsRealScatter, type ScatterPt } from "./LibraryCharts";
import { VERDICTS } from "./types";
import type { LibChart } from "../settings";
import { inTauri } from "../../shared/api/tauri";
import { Button, MetricTile } from "../../shared/ui";

export function QualityLibrary({
  chart,
  scan,
  // injected for tests: override the folder picker (default = Tauri dialog)
  pickRoots,
}: {
  chart: LibChart;
  scan: ScanState;
  pickRoots?: () => Promise<string[] | null>;
}) {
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

  const { counts, flagged: flaggedCount } = scan;
  const albums = (flaggedOnly ? scan.albums.filter((album) => album.flagged > 0) : scan.albums).slice(0, 50);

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
          <Button variant="primary" className="q-scan-btn" onClick={choose}>
            {scan.done ? "Scan more folders…" : "Choose folders to scan…"}
          </Button>
        ) : (
          <Button variant="secondary" className="q-cancel-btn" onClick={() => void scan.cancel()}>
            Cancel scan
          </Button>
        )}
        {(scan.scanning || scan.finished) && (
          <div className="q-progress" role="progressbar" aria-valuemin={0} aria-valuemax={scan.total} aria-valuenow={scan.done}>
            <div className="q-progress-bar"><i style={{ width: `${pct}%` }} /></div>
            <span className="q-progress-txt">
              {scan.scanning
                ? scan.total ? `Scanning… ${scan.done}/${scan.total}` : "Finding audio files…"
                : scan.cancelled
                  ? `Cancelled at ${scan.done}/${scan.total}`
                  : `Scanned ${scan.done} file${scan.done === 1 ? "" : "s"}`}
            </span>
          </div>
        )}
      </div>

      {scan.error && <div className="q-error">Scan failed: {scan.error}</div>}

      {scan.done === 0 && !scan.scanning ? (
        <div className="q-empty">
          <p>Scan a folder to check every track for upsampling, lossy transcodes and bit-padding.</p>
          <p className="hint">Results are cached and read-only — your audio files are never changed.</p>
        </div>
      ) : (
        <>
          {/* Headline chart (selectable) */}
          {chart === "b2" ? (
            <ScatterView paths={scan.sample} details={scan.details} />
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
          {chart !== "b2" && !scan.scanning && (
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
                <p className="hint q-worst-empty">No flagged albums.</p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

// B2 scatter: lazily fetch declared rate + detected bandwidth for the scanned files
// (cached by Rust). Capped so an "analyst" view never storms the engine.
function ScatterView({ paths, details }: Pick<ScanState, "details"> & { paths: string[] }) {
  const [pts, setPts] = useState<ScatterPt[]>([]);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let alive = true;
    if (!paths.length) {
      setPts([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    (async () => {
      const acc: ScatterPt[] = [];
      for (const p of paths) {
        if (!alive) return;
        let detail = details.get(p);
        if (!detail) {
          detail = analyzeOne(p);
          details.set(p, detail);
        }
        const a = await detail;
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
  }, [paths, details]);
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
  return <MetricTile kicker={l} value={n} tone={tone} className={"q-tile q-tile-" + tone} />;
}
