// Quality charts (design-005 Part A + B), drawn as plain SVG from the analyzer
// output so they render in tests and the real window alike (no <canvas>, which
// jsdom cannot paint). All five chart styles are selectable; the panels pick which
// to show. Everything is read-only on the audio files.

import type { ReactNode } from "react";
import type { Analysis } from "./types";
import { khz, verdictMeta, VERDICTS, type Verdict } from "./types";

// ---- shared scales -------------------------------------------------------------
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
// Log-frequency x in [0,1] over [fMin, fMax].
const logX = (f: number, fMin: number, fMax: number) => {
  if (f <= 0) return 0;
  return clamp((Math.log10(f) - Math.log10(fMin)) / (Math.log10(fMax) - Math.log10(fMin)), 0, 1);
};
// dB → y in [0,1] (0 = top/0 dB, 1 = bottom/floor).
const dbY = (db: number, floor = -96) => clamp((0 - db) / (0 - floor), 0, 1);

// magma-ish ramp for the spectrogram: dark → purple → orange → white.
function magma(t: number): string {
  const stops = [
    [0, 0, 4],
    [40, 11, 84],
    [101, 21, 110],
    [159, 42, 99],
    [212, 72, 66],
    [245, 125, 21],
    [250, 193, 39],
    [252, 253, 191],
  ];
  const x = clamp(t, 0, 1) * (stops.length - 1);
  const i = Math.floor(x);
  const f = x - i;
  const a = stops[i];
  const b = stops[Math.min(stops.length - 1, i + 1)];
  const c = (k: number) => Math.round(a[k] + (b[k] - a[k]) * f);
  return `rgb(${c(0)},${c(1)},${c(2)})`;
}

// ================================================================= A3 ruler =====
/** A3 — frequency + bit ruler: filled = real content, hatched = allowed-but-empty.
 *  Bandwidth bar in amber/red, bit-depth bar in blue (design-005 QualityTrack v2). */
export function RulerSummary({ a }: { a: Analysis }) {
  const bwMax = Math.max(48000, a.nyquistHz, a.cutoffHz);
  const cutPct = clamp(a.cutoffHz / bwMax, 0, 1) * 100;
  const nyqPct = clamp(a.nyquistHz / bwMax, 0, 1) * 100;
  const isFloat = a.declaredBits === 0;
  const bitMax = isFloat ? 32 : Math.max(24, a.declaredBits);
  const eff = a.effectiveBits ?? a.declaredBits;
  const effPct = clamp(eff / bitMax, 0, 1) * 100;
  const decPct = clamp(a.declaredBits / bitMax, 0, 1) * 100;
  return (
    <div className="q-ruler" role="group" aria-label="Frequency and bit ruler">
      <div className="q-ruler-row">
        <span className="q-ruler-lab">Bandwidth</span>
        <div className="q-bar" title={`content to ${khz(a.cutoffHz)}Hz · source Nyquist ${khz(a.nyquistHz)}Hz`}>
          <i className="q-bar-fill bw" style={{ width: `${cutPct}%` }} />
          <i className="q-bar-empty" style={{ left: `${cutPct}%`, width: `${Math.max(0, nyqPct - cutPct)}%` }} />
          <span className="q-bar-tick" style={{ left: `${nyqPct}%` }} />
        </div>
        <span className="q-ruler-val">{khz(a.cutoffHz)}Hz</span>
      </div>
      <div className="q-ruler-scale"><span>0</span><span>real content</span><span>of {khz(a.nyquistHz)}Hz</span></div>
      <div className="q-ruler-row">
        <span className="q-ruler-lab">Bit depth</span>
        <div className="q-bar" title={`effective ${eff} bits of ${a.declaredBits || "float"}`}>
          <i className="q-bar-fill bd" style={{ width: `${effPct}%` }} />
          <i className="q-bar-empty" style={{ left: `${effPct}%`, width: `${Math.max(0, decPct - effPct)}%` }} />
        </div>
        <span className="q-ruler-val">{isFloat ? "float" : `${eff}/${a.declaredBits}`}</span>
      </div>
    </div>
  );
}

/** Declared (file tags) vs Detected (signal) — the hero upsampling insight. */
export function DeclaredVsDetected({ a }: { a: Analysis }) {
  const decBits = a.declaredBits === 0 ? "float" : `${a.declaredBits}-bit`;
  const effBits = a.effectiveBits == null ? "float" : `${a.effectiveBits}-bit`;
  const declared = `${decBits} / ${a.sampleRate / 1000} kHz`;
  // Detected "origin" rate: round the real cutoff to the nearest standard Nyquist.
  const realK = a.cutoffHz * 2;
  const origin =
    realK <= 46000 ? "44.1 kHz" : realK <= 50000 ? "48 kHz" : realK <= 92000 ? "88.2 kHz" : realK <= 100000 ? "96 kHz" : `${Math.round(realK / 1000)} kHz`;
  const detected = `${effBits} / ${origin} origin`;
  // Three honest states that must agree with the verdict (review-2 #2): genuine (ok),
  // a positive problem — upsampled / lossy / bit-padded (warn), and inconclusive —
  // band-limited / low-HF content we could not verify (neutral). We must NOT show
  // "matches tags / full content" for an inconclusive read.
  const genuine = a.verdict === "genuine";
  const inconclusive = a.verdict === "unknown";
  const mod = genuine ? " ok" : inconclusive ? " unsure" : " warn";
  const detectedVal = genuine ? "matches tags" : inconclusive ? `content to ~${khz(a.cutoffHz)}Hz` : detected;
  const detectedSub = genuine
    ? "real content fills the container"
    : inconclusive
    ? "below full bandwidth — not verified from this clip"
    : "less real data than the tags claim";
  return (
    <div className="q-decldet">
      <div className="q-decldet-card">
        <span className="q-decldet-k">Declared (file tags)</span>
        <span className="q-decldet-v">{declared}</span>
        <span className="q-decldet-sub">{a.codec.toUpperCase()} · {a.lossy.detected ? "lossy" : "lossless"} container</span>
      </div>
      <div className={"q-decldet-card det" + mod}>
        <span className="q-decldet-k">Detected (signal)</span>
        <span className="q-decldet-v">{detectedVal}</span>
        <span className="q-decldet-sub">{detectedSub}</span>
      </div>
    </div>
  );
}

// ============================================================== A2 spectrum =====
/** A2 — average spectrum curve (log x), the honest hero chart. */
export function SpectrumCurve({ a, height = 190 }: { a: Analysis; height?: number }) {
  const W = 720;
  const H = height;
  const padL = 34;
  const padR = 10;
  const padT = 10;
  const padB = 22;
  const fMin = 20;
  const fMax = Math.max(48000, a.nyquistHz);
  const iw = W - padL - padR;
  const ih = H - padT - padB;
  const px = (f: number) => padL + logX(f, fMin, fMax) * iw;
  const py = (db: number) => padT + dbY(db) * ih;

  const { freqsHz, db } = a.avgSpectrum;
  let d = "";
  for (let i = 0; i < freqsHz.length; i++) {
    const x = px(freqsHz[i]);
    const y = py(db[i]);
    d += (i === 0 ? "M" : "L") + x.toFixed(1) + " " + y.toFixed(1) + " ";
  }
  // Ticks that fall inside the range.
  const ticks = [1000, 10000, 22050, 48000, 96000].filter((f) => f >= fMin && f <= fMax);
  const cutX = px(a.cutoffHz);
  const nyX = px(a.nyquistHz);

  return (
    <svg className="q-spectrum" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Average spectrum curve">
      <defs>
        <pattern id="q-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="6" height="6" fill="#efe6d4" />
          <line x1="0" y1="0" x2="0" y2="6" stroke="#cdbfa6" strokeWidth="1.5" />
        </pattern>
      </defs>
      {/* frame */}
      <rect x={padL} y={padT} width={iw} height={ih} fill="#fbf7ef" stroke="#c9bda7" />
      {/* "allowed but empty" band: cutoff → Nyquist */}
      {a.nyquistHz > a.cutoffHz && (
        <rect x={Math.min(cutX, nyX)} y={padT} width={Math.max(0, nyX - cutX)} height={ih} fill="url(#q-hatch)" opacity="0.7" />
      )}
      {/* grid lines + labels */}
      {ticks.map((f) => (
        <g key={f}>
          <line x1={px(f)} y1={padT} x2={px(f)} y2={padT + ih} stroke="#e2d7c3" />
          <text className="q-axis" x={px(f)} y={H - 7} textAnchor="middle">{khz(f)}</text>
        </g>
      ))}
      {[-20, -40, -60, -80].map((v) => (
        <g key={v}>
          <line x1={padL} y1={py(v)} x2={padL + iw} y2={py(v)} stroke="#efe6d4" />
          <text className="q-axis" x={padL - 4} y={py(v) + 3} textAnchor="end">{v}</text>
        </g>
      ))}
      {/* cutoff cliff marker */}
      <line x1={cutX} y1={padT} x2={cutX} y2={padT + ih} stroke="#9c2f22" strokeDasharray="4 3" />
      {/* the curve */}
      <path className="q-spectrum-fill" d={`${d}L ${px(fMax)} ${padT + ih} L ${padL} ${padT + ih} Z`} />
      <path className="q-spectrum-line" d={d} fill="none" />
    </svg>
  );
}

// =========================================================== A1 spectrogram =====
/** A1 — smooth spectrogram heatmap (time × log-freq, dB → magma). */
export function SpectrogramChart({ a, height = 190 }: { a: Analysis; height?: number }) {
  const sg = a.spectrogram;
  const times = sg.timesSec;
  const freqs = sg.freqsHz;
  const W = 720;
  const H = height;
  const padL = 34;
  const padB = 18;
  const iw = W - padL - 6;
  const ih = H - padB - 6;
  // Subsample columns if the matrix is wide, so the SVG stays light.
  const maxCols = 120;
  const step = Math.max(1, Math.ceil(times.length / maxCols));
  const cols: number[] = [];
  for (let t = 0; t < times.length; t += step) cols.push(t);
  const cw = cols.length ? iw / cols.length : iw;
  const rh = freqs.length ? ih / freqs.length : ih;
  const span = Math.max(1e-6, sg.dbMax - sg.dbMin);
  const cells: ReactNode[] = [];
  for (let ci = 0; ci < cols.length; ci++) {
    const t = cols[ci];
    const col = sg.db[t] ?? [];
    for (let fi = 0; fi < freqs.length; fi++) {
      const v = col[fi] ?? sg.dbMin;
      const norm = clamp((v - sg.dbMin) / span, 0, 1);
      // freq axis bottom→top
      const y = 6 + (freqs.length - 1 - fi) * rh;
      cells.push(
        <rect key={ci + "-" + fi} x={padL + ci * cw} y={y} width={cw + 0.6} height={rh + 0.6} fill={magma(norm)} />,
      );
    }
  }
  const fMax = freqs.length ? freqs[freqs.length - 1] : a.nyquistHz;
  const fLabels = [1000, 10000, 22050].filter((f) => f <= fMax);
  const yForFreq = (f: number) => {
    // nearest bin
    let best = 0;
    for (let i = 0; i < freqs.length; i++) if (Math.abs(freqs[i] - f) < Math.abs(freqs[best] - f)) best = i;
    return 6 + (freqs.length - 1 - best) * rh;
  };
  return (
    <svg className="q-spectrogram" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Spectrogram">
      <rect x={padL} y={6} width={iw} height={ih} fill="#140013" />
      {cells}
      {fLabels.map((f) => (
        <text key={f} className="q-axis light" x={padL - 4} y={yForFreq(f) + 3} textAnchor="end">{khz(f)}</text>
      ))}
      <text className="q-axis" x={padL + iw / 2} y={H - 4} textAnchor="middle">
        time → {times.length ? Math.round(times[times.length - 1]) : 0}s · dark above cutoff = empty
      </text>
    </svg>
  );
}

// ================================================================ B1 donut ======
export type VerdictCounts = Record<string, number>;

/** B1 — verdict donut + counts (library headline). The center shows a headline
 *  figure (design-005: "67% verified lossless"). */
export function VerdictDonut({ counts, size = 150, centerMain, centerSub }: { counts: VerdictCounts; size?: number; centerMain?: string; centerSub?: string }) {
  const total = Object.values(counts).reduce((s, n) => s + n, 0);
  const r = size / 2 - 10;
  const cx = size / 2;
  const cy = size / 2;
  const circ = 2 * Math.PI * r;
  let offset = 0;
  const segs = VERDICTS.map((m) => {
    const n = counts[m.key] ?? 0;
    const frac = total ? n / total : 0;
    const seg = (
      <circle
        key={m.key}
        cx={cx}
        cy={cy}
        r={r}
        fill="none"
        stroke={m.color}
        strokeWidth={14}
        strokeDasharray={`${frac * circ} ${circ}`}
        strokeDashoffset={-offset * circ}
        transform={`rotate(-90 ${cx} ${cy})`}
      />
    );
    offset += frac;
    return n > 0 ? seg : null;
  });
  return (
    <svg className="q-donut" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="Verdict donut">
      <circle cx={cx} cy={cy} r={r} fill="none" stroke="#e2d7c3" strokeWidth={14} />
      {segs}
      <text className="q-donut-n" x={cx} y={cy - 2} textAnchor="middle">{centerMain ?? String(total)}</text>
      <text className="q-donut-l" x={cx} y={cy + 14} textAnchor="middle">{centerSub ?? "tracks"}</text>
    </svg>
  );
}

// ============================================================== B2 scatter ======
export type ScatterPt = { declaredHz: number; realHz: number; verdict: string };

/** B2 — declared-vs-real scatter with the honest diagonal (analyst view). */
export function DeclaredVsRealScatter({ pts, height = 220 }: { pts: ScatterPt[]; height?: number }) {
  const W = 420;
  const H = height;
  const pad = 34;
  const iw = W - pad - 10;
  const ih = H - pad - 10;
  const fMin = 10000;
  const fMax = 100000;
  const px = (f: number) => pad + logX(f, fMin, fMax) * iw;
  const py = (f: number) => pad - 10 + ih - logX(f, fMin, fMax) * ih + 0; // real on y, inverted
  const ticks = [22050, 44100, 96000];
  return (
    <svg className="q-scatter" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Declared vs real scatter">
      <rect x={pad} y={pad - 10} width={iw} height={ih} fill="#fbf7ef" stroke="#c9bda7" />
      {/* honest diagonal: real == declared Nyquist */}
      <line x1={px(fMin)} y1={py(fMin)} x2={px(fMax)} y2={py(fMax)} stroke="#2f6b3a" strokeDasharray="5 3" />
      {ticks.map((f) => (
        <g key={f}>
          <text className="q-axis" x={px(f)} y={H - 6} textAnchor="middle">{khz(f)}</text>
          <text className="q-axis" x={pad - 4} y={py(f) + 3} textAnchor="end">{khz(f)}</text>
        </g>
      ))}
      {pts.map((p, i) => (
        <circle key={i} cx={px(p.declaredHz / 2)} cy={py(p.realHz)} r={3.5} fill={verdictMeta(p.verdict).color} opacity="0.8" />
      ))}
      <text className="q-axis" x={pad + iw / 2} y={H - 16} textAnchor="middle" opacity="0.6">declared Nyquist →</text>
    </svg>
  );
}

// =========================================================== B3 worst-first ======
export type AlbumRow = { name: string; worst: Verdict; count: number; flagged: number };

/** B3 — per-album worst-first list (actionable). */
export function WorstFirstList({ rows }: { rows: AlbumRow[] }) {
  return (
    <ul className="q-worst" aria-label="Albums, worst first">
      {rows.map((r, i) => {
        const m = verdictMeta(r.worst);
        const pct = r.count ? clamp(r.flagged / r.count, 0, 1) * 100 : 0;
        return (
          <li key={i}>
            <span className="q-worst-name" title={r.name}>{r.name}</span>
            <span className="q-worst-bar">
              <i style={{ width: `${pct}%`, background: m.color }} />
            </span>
            <span className="q-worst-tag" style={{ color: m.color }}>{m.label}</span>
            <span className="q-worst-count">{r.flagged}/{r.count}</span>
          </li>
        );
      })}
    </ul>
  );
}
