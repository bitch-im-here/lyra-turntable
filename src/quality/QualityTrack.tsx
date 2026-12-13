// Per-track quality panel (design-005 QualityTrack v2): an A3 ruler summary (always
// visible, one-second read) above the selected hero chart — A2 average spectrum
// (default), A1 smooth spectrogram, or A3 ruler only — then the verdict, the key
// metrics and a "How we know" reason. Wired to `quality_analyze_track`, cached and
// read-only on the file. The hero chart style comes from Settings → Appearance.

import { useEffect } from "react";
import { useTrackAnalysis } from "./useQuality";
import { RulerSummary, SpectrumCurve, SpectrogramChart, DeclaredVsDetected } from "./charts";
import { khz, verdictMeta } from "./types";
import { MenuIcon } from "../menu/icons";
import type { TrackChart } from "../appearance";

export function QualityTrack({
  trackPath,
  trackLabel,
  chart,
  onOpenLibrary,
}: {
  trackPath: string | null;
  trackLabel: string | null;
  chart: TrackChart;
  onOpenLibrary?: () => void;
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
      <header className="featpanel-head q-track-head">
        <div className="q-track-head-main">
          <p className="kicker">Audio quality · this track</p>
          <h1 className="featpanel-title" title={trackLabel ?? undefined}>
            {trackLabel || (trackPath ? "Analyzing…" : "Nothing playing")}
          </h1>
        </div>
        {a && meta && (
          <span className="q-verdict-pill" style={{ background: meta.color }} title={`${Math.round(a.verdictConfidence * 100)}% confidence`}>
            {meta.label}
          </span>
        )}
      </header>

      {!trackPath && (
        <div className="q-empty q-empty-rich">
          <span className="q-empty-ico"><MenuIcon name="quality" size={40} /></span>
          <h2 className="q-empty-h">See the real quality of your music</h2>
          <p>Play a track to analyze it — or scan your whole library to find what's really inside the files.</p>
          <ul className="q-empty-list">
            <li><b>Upsampling</b> — "hi-res" that is really CD-quality inside</li>
            <li><b>Lossy transcode</b> — MP3/AAC re-wrapped as FLAC</li>
            <li><b>Bit-padding</b> — 16-bit content in a 24-bit file</li>
          </ul>
          {onOpenLibrary && (
            <button type="button" className="q-scan-btn" onClick={onOpenLibrary}>Scan library…</button>
          )}
          <p className="hint">Read-only — your audio files are never changed.</p>
        </div>
      )}

      {trackPath && error && <div className="q-error">Could not analyze: {error}</div>}

      {trackPath && !error && (
        <>
          {loading && !a && <div className="q-loading">Analyzing the first 30 seconds…</div>}
          {a && (
            <>
              {/* Declared (tags) vs Detected (signal) — the hero insight */}
              <DeclaredVsDetected a={a} />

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

              {/* Key metrics grid */}
              <div className="q-metrics">
                <Metric k="Dynamic range" v={a.dr != null ? `DR${Math.round(a.dr)} · ${a.dr.toFixed(1)} dB` : "—"} />
                <Metric k="True peak" v={`${a.truePeakDbtp.toFixed(1)} dBTP`} />
                <Metric k="Loudness" v={a.integratedLufs != null ? `${a.integratedLufs.toFixed(1)} LUFS` : "—"} />
                <Metric k="Clipped samples" v={`${a.clippedSamples}`} />
                <Metric k="Codec origin" v={a.lossy.detected ? `lossy (${a.lossy.kind ?? "transcode"})` : "lossless PCM"} />
                <Metric k="Confidence" v={`${Math.round(a.verdictConfidence * 100)}%`} />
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
