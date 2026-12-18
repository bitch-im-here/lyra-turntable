import type { ReactNode } from "react";
import { clamp } from "../../shared/lib/math";
import type { Analysis } from "./types";
import { khz, verdictMeta } from "./types";

const logX = (f: number, fMin: number, fMax: number) => {
  if (f <= 0) return 0;
  return clamp((Math.log10(f) - Math.log10(fMin)) / (Math.log10(fMax) - Math.log10(fMin)), 0, 1);
};
const dbY = (db: number, floor = -96) => clamp((0 - db) / (0 - floor), 0, 1);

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

export function DeclaredVsDetected({ a }: { a: Analysis }) {
  const decBits = a.declaredBits === 0 ? "float" : `${a.declaredBits}-bit`;
  const effBits = a.effectiveBits == null ? "float" : `${a.effectiveBits}-bit`;
  const declared = `${decBits} / ${a.sampleRate / 1000} kHz`;
  const realK = a.cutoffHz * 2;
  const origin =
    realK <= 46000 ? "44.1 kHz" : realK <= 50000 ? "48 kHz" : realK <= 92000 ? "88.2 kHz" : realK <= 100000 ? "96 kHz" : `${Math.round(realK / 1000)} kHz`;
  const detected = `${effBits} / ${origin} origin`;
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
  const ticks = [1000, 10000, 22050, 48000, 96000].filter((f) => f >= fMin && f <= fMax);
  const cutX = px(a.cutoffHz);
  const nyX = px(a.nyquistHz);

  return (
    <svg className="q-spectrum" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Average spectrum curve">
      <defs>
        <pattern id="q-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="6" height="6" fill="var(--color-surface-alt)" />
          <line x1="0" y1="0" x2="0" y2="6" stroke="var(--color-border)" strokeWidth="1.5" />
        </pattern>
      </defs>
      <rect x={padL} y={padT} width={iw} height={ih} fill="var(--color-surface)" stroke="var(--color-border)" />
      {a.nyquistHz > a.cutoffHz && (
        <rect x={Math.min(cutX, nyX)} y={padT} width={Math.max(0, nyX - cutX)} height={ih} fill="url(#q-hatch)" opacity="0.7" />
      )}
      {ticks.map((f) => (
        <g key={f}>
          <line x1={px(f)} y1={padT} x2={px(f)} y2={padT + ih} stroke="var(--color-border-subtle)" />
          <text className="q-axis" x={px(f)} y={H - 7} textAnchor="middle">{khz(f)}</text>
        </g>
      ))}
      {[-20, -40, -60, -80].map((v) => (
        <g key={v}>
          <line x1={padL} y1={py(v)} x2={padL + iw} y2={py(v)} stroke="var(--color-surface-alt)" />
          <text className="q-axis" x={padL - 4} y={py(v) + 3} textAnchor="end">{v}</text>
        </g>
      ))}
      <line x1={cutX} y1={padT} x2={cutX} y2={padT + ih} stroke="var(--color-crimson)" strokeDasharray="4 3" />
      <path className="q-spectrum-fill" d={`${d}L ${px(fMax)} ${padT + ih} L ${padL} ${padT + ih} Z`} />
      <path className="q-spectrum-line" d={d} fill="none" />
    </svg>
  );
}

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
      const y = 6 + (freqs.length - 1 - fi) * rh;
      cells.push(
        <rect key={ci + "-" + fi} x={padL + ci * cw} y={y} width={cw + 0.6} height={rh + 0.6} fill={magma(norm)} />,
      );
    }
  }
  const fMax = freqs.length ? freqs[freqs.length - 1] : a.nyquistHz;
  const fLabels = [1000, 10000, 22050].filter((f) => f <= fMax);
  const yForFreq = (f: number) => {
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
