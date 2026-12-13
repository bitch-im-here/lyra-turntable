// Per-track quality panel (design-005 QualityTrack v2): an A3 ruler summary (always
// visible, one-second read) above the selected hero chart — A2 average spectrum
// (default), A1 smooth spectrogram, or A3 ruler only — then the verdict, the key
// metrics and a "How we know" reason. Wired to `quality_analyze_track`, cached and
// read-only on the file. The hero chart style comes from Settings → Appearance.

import { useEffect } from "react";
import { useTrackAnalysis } from "./useQuality";
import { RulerSummary, SpectrumCurve, SpectrogramChart } from "./charts";
import { khz, verdictMeta } from "./types";
import type { TrackChart } from "../appearance";

export function QualityTrack({
  trackPath,
  trackLabel,
  chart,
}: {
  trackPath: string | null;
  trackLabel: string | null;
  chart: TrackChart;
}) {
  const { analysis, loading, error, analyze, clear } = useTrackAnalysis();

  // Analyze whenever the playing file changes; clear when nothing is playing.
  useEffect(() => {
    if (trackPath) void analyze(trackPath, false);
    else clear();
  }, [trackPath, analyze, clear]);

  const a = analysis;
  const meta = a ? verdictMeta(a.verdict) : null;

  return (
    <section className="featpanel q-track" aria-label="Audio quality">
      <header className="featpanel-head">
        <p className="kicker">Audio quality</p>
        <h1 className="featpanel-title" title={trackLabel ?? undefined}>
          {trackLabel || (trackPath ? "Analyzing…" : "Nothing playing")}
        </h1>
      </header>

      {!trackPath && (
        <div className="q-empty">
          <p>Play a track to see its quality analysis.</p>
          <p className="hint">Analysis is read-only — your audio files are never changed.</p>
        </div>
      )}

      {trackPath && error && <div className="q-error">Could not analyze: {error}</div>}

      {trackPath && !error && (
        <>
          {loading && !a && <div className="q-loading">Analyzing the first 30 seconds…</div>}
          {a && (
            <>
              {/* A3 ruler summary — always visible */}
              <RulerSummary a={a} />

              {/* Hero chart (selectable) */}
              <div className="q-hero">
                {chart === "a2" && <SpectrumCurve a={a} />}
                {chart === "a1" && <SpectrogramChart a={a} />}
                {chart === "a3" && (
                  <p className="q-hero-note hint">
                    Ruler view selected — the summary above is the full read. Switch to A1 or A2 in
                    Settings → Appearance → Charts for a spectrogram or spectrum curve.
                  </p>
                )}
              </div>

              {/* Verdict + confidence */}
              <div className="q-verdict" style={{ borderColor: meta?.color }}>
                <span className="q-verdict-dot" style={{ background: meta?.color }} />
                <span className="q-verdict-label">{meta?.label}</span>
                <span className="q-verdict-conf">{Math.round(a.verdictConfidence * 100)}% confidence</span>
              </div>

              {/* Key metrics grid */}
              <div className="q-metrics">
                <Metric k="Format" v={`${a.codec.toUpperCase()} · ${a.sampleRate / 1000} kHz · ${a.declaredBits || "float"}${a.declaredBits ? "-bit" : ""}`} />
                <Metric k="Content to" v={`${khz(a.cutoffHz)}Hz of ${khz(a.nyquistHz)}Hz`} />
                <Metric k="Effective bits" v={a.effectiveBits != null ? `${a.effectiveBits}` : "—"} />
                <Metric k="Dynamic range" v={a.dr != null ? `${a.dr.toFixed(1)} dB` : "—"} />
                <Metric k="Loudness" v={a.integratedLufs != null ? `${a.integratedLufs.toFixed(1)} LUFS` : "—"} />
                <Metric k="True peak" v={`${a.truePeakDbtp.toFixed(1)} dBTP`} />
              </div>

              {/* How we know */}
              <div className="q-reason">
                <p className="q-reason-h">How we know</p>
                <p className="q-reason-b">{a.reason}</p>
              </div>

              <div className="q-foot">
                <span className="hint">
                  {a.fullTrack ? "Full-track analysis" : `First ${Math.round(a.analyzedSeconds)} s analyzed`} ·{" "}
                  {a.analysisMs} ms · cached
                </span>
                {!a.fullTrack && (
                  <button type="button" className="eq-btn" disabled={loading} onClick={() => trackPath && analyze(trackPath, true)}>
                    {loading ? "Analyzing…" : "Analyze full track"}
                  </button>
                )}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}

function Metric({ k, v }: { k: string; v: string }) {
  return (
    <div className="q-metric">
      <span className="q-metric-k">{k}</span>
      <span className="q-metric-v">{v}</span>
    </div>
  );
}
