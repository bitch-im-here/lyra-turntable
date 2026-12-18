import { clamp } from "../../shared/lib/math";
import { khz, verdictMeta, VERDICTS, type Verdict } from "./types";

const logX = (f: number, fMin: number, fMax: number) => {
  if (f <= 0) return 0;
  return clamp((Math.log10(f) - Math.log10(fMin)) / (Math.log10(fMax) - Math.log10(fMin)), 0, 1);
};

export type VerdictCounts = Record<string, number>;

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
      <circle cx={cx} cy={cy} r={r} fill="none" stroke="var(--color-track)" strokeWidth={14} />
      {segs}
      <text className="q-donut-n" x={cx} y={cy - 2} textAnchor="middle">{centerMain ?? String(total)}</text>
      <text className="q-donut-l" x={cx} y={cy + 14} textAnchor="middle">{centerSub ?? "tracks"}</text>
    </svg>
  );
}

export type ScatterPt = { declaredHz: number; realHz: number; verdict: string };

export function DeclaredVsRealScatter({ pts, height = 220 }: { pts: ScatterPt[]; height?: number }) {
  const W = 420;
  const H = height;
  const pad = 34;
  const iw = W - pad - 10;
  const ih = H - pad - 10;
  const fMin = 10000;
  const fMax = 100000;
  const px = (f: number) => pad + logX(f, fMin, fMax) * iw;
  const py = (f: number) => pad - 10 + ih - logX(f, fMin, fMax) * ih + 0;
  const ticks = [22050, 44100, 96000];
  return (
    <svg className="q-scatter" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Declared vs real scatter">
      <rect x={pad} y={pad - 10} width={iw} height={ih} fill="var(--color-surface)" stroke="var(--color-border)" />
      <line x1={px(fMin)} y1={py(fMin)} x2={px(fMax)} y2={py(fMax)} stroke="var(--color-bitperfect)" strokeDasharray="5 3" />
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

export type AlbumRow = { name: string; worst: Verdict; count: number; flagged: number };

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
