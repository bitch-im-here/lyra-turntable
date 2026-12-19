import { useEffect, useId, useRef, useState } from "react";

// Stereo VU meter panel (feat-ui-002, approved design-left-column.md). Static
// geometry is ported verbatim from the approved generator
// (design-004/gen-vu.mjs): viewBox 0 0 520 130, brass plinth with two cream
// meter faces. The needles follow the real playback level per channel.
//
// METERING IS READ-ONLY: `levelL`/`levelR` are linear peak magnitudes (0..1)
// the engine computes off the real-time path from the PCM going to the device;
// it only ever reads samples, so the bit-perfect path is untouched (ADR-004).
// When nothing is playing (`active` false) the needles rest at the left stop.

// VU scale anchor points (dB label -> fraction 0..1 along the arc), from the
// approved spec. We treat the label as a VU reading and calibrate 0 dBFS -> +3.
const ANCHORS: [number, number][] = [
  [-20, 0],
  [-10, 0.25],
  [-7, 0.38],
  [-5, 0.5],
  [-3, 0.62],
  [0, 0.8],
  [3, 1.0],
];

// Map a linear level (0..1) to a fraction (0..1) on the VU arc, with the common
// digital calibration that full scale (0 dBFS) sits at the top of the red (+3)
// and the "0 VU" mark falls at about -3 dBFS. Silence rests at the left stop.
export function levelToFraction(level: number): number {
  if (!(level > 0)) return 0;
  const dbfs = 20 * Math.log10(Math.min(1, level));
  const vu = dbfs + 3; // calibrate 0 dBFS -> +3 VU
  if (vu <= ANCHORS[0][0]) return 0;
  if (vu >= ANCHORS[ANCHORS.length - 1][0]) return 1;
  for (let i = 1; i < ANCHORS.length; i++) {
    const [d0, f0] = ANCHORS[i - 1];
    const [d1, f1] = ANCHORS[i];
    if (vu <= d1) return f0 + ((vu - d0) / (d1 - d0)) * (f1 - f0);
  }
  return 1;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
// Point on the arc at fraction f: sweep -50deg..+50deg around the pivot.
function pt(cx: number, cy: number, r: number, f: number): [number, number] {
  const a = ((-50 + 100 * f) * Math.PI) / 180;
  return [r1(cx + r * Math.sin(a)), r1(cy - r * Math.cos(a))];
}

const F_MARKS: [string, number][] = [
  ["-20", 0],
  ["-10", 0.25],
  ["-7", 0.38],
  ["-5", 0.5],
  ["-3", 0.62],
  ["0", 0.8],
  ["+3", 1.0],
];

// One static meter face (everything except the moving needle), drawn once.
function MeterFace({ x, y, w, h, chan, faceGradId = "vuface", lampGradId, active = false }: { x: number; y: number; w: number; h: number; chan: string; faceGradId?: string; lampGradId?: string; active?: boolean }) {
  const cx = x + 114, cy = y + 104, r = 74;
  const gw = w - 12;
  const arc = (f0: number, f1: number) => {
    const [x0, y0] = pt(cx, cy, r, f0);
    const [x1, y1] = pt(cx, cy, r, f1);
    return `M${x0} ${y0} A${r} ${r} 0 0 1 ${x1} ${y1}`;
  };
  const minor = [];
  for (let i = 0; i <= 20; i++) {
    const f = i / 20;
    const [ax, ay] = pt(cx, cy, r, f);
    const [bx, by] = pt(cx, cy, r + 4, f);
    minor.push(<line key={i} x1={ax} y1={ay} x2={bx} y2={by} stroke="#5a5147" strokeWidth=".6" />);
  }
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx="6" fill={`url(#${faceGradId})`} stroke="#8a6a3c" strokeWidth="2" />
      {active && lampGradId && <rect x={x + 2} y={y + 2} width={w - 4} height={h - 4} rx="5" fill={`url(#${lampGradId})`} pointerEvents="none" />}
      <path d={`M${x + 6} ${y + 6} h${gw} v22 q${-gw / 2} 14 ${-gw} 0 z`} fill="#fff" fillOpacity=".14" />
      <path d={arc(0, 0.8)} fill="none" stroke="#2a2622" strokeWidth="1.4" />
      <path d={arc(0.8, 1)} fill="none" stroke="#9c2f22" strokeWidth="5" />
      {minor}
      {F_MARKS.map(([db, f]) => {
        const red = Number(db) >= 0;
        const [ax, ay] = pt(cx, cy, r, f);
        const [bx, by] = pt(cx, cy, r + 8, f);
        const [lx, ly] = pt(cx, cy, r + 15, f);
        return (
          <g key={db}>
            <line x1={ax} y1={ay} x2={bx} y2={by} stroke={red ? "#9c2f22" : "#2a2622"} strokeWidth="1.4" />
            <text x={lx} y={ly + 2} textAnchor="middle" fontFamily="'DM Mono',monospace" fontSize="7" fill={red ? "#9c2f22" : "#5a5147"}>{db}</text>
          </g>
        );
      })}
      <text x={cx + 80} y={y + 76} fontFamily="Newsreader,serif" fontStyle="italic" fontSize="13" fill="#6b5a3c">VU</text>
      <text x={x + 12} y={y + 90} fontFamily="'DM Mono',monospace" fontSize="8" fill="#6b5a3c">{chan}</text>
      <rect x={x + 2} y={y + 82} width={w - 4} height="14" fill="#2c2420" />
      <circle cx={cx} cy={y + 89} r="5" fill="#3a3632" stroke="#8a6a3c" />
    </g>
  );
}

// A moving needle for one meter. `frac` is the smoothed arc fraction (0..1).
function Needle({ x, y, frac }: { x: number; y: number; frac: number }) {
  const cx = x + 114, cy = y + 104, r = 74;
  const [nx, ny] = pt(cx, cy, r + 6, frac);
  return <line x1={cx} y1={cy - 6} x2={nx} y2={ny} stroke="#1b1a19" strokeWidth="1.6" strokeLinecap="round" />;
}

// ~300 ms VU ballistics: ease the shown fraction toward the target each frame.
// tau≈130 ms gives roughly a 300 ms rise/fall to within a few percent.
function useBallistics(targetL: number, targetR: number): [number, number] {
  const [shown, setShown] = useState<[number, number]>([0, 0]);
  const target = useRef<[number, number]>([targetL, targetR]);
  target.current = [targetL, targetR];
  const cur = useRef<[number, number]>([0, 0]);
  const last = useRef<number>(0);
  const raf = useRef<number>(0);
  useEffect(() => {
    const TAU = 0.13;
    const step = (t: number) => {
      const dt = last.current ? Math.min(0.1, (t - last.current) / 1000) : 0.016;
      last.current = t;
      const k = 1 - Math.exp(-dt / TAU);
      const [tl, tr] = target.current;
      const [cl, cr] = cur.current;
      const nl = cl + (tl - cl) * k;
      const nr = cr + (tr - cr) * k;
      cur.current = [nl, nr];
      // Only re-render when the change is visible, to keep this cheap.
      setShown((s) => (Math.abs(s[0] - nl) > 0.001 || Math.abs(s[1] - nr) > 0.001 ? [nl, nr] : s));
      raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf.current);
  }, []);
  return shown;
}

export function VuMeter({ levelL = 0, levelR = 0, active = false }: { levelL?: number; levelR?: number; active?: boolean }) {
  const uid = useId().replace(/:/g, "");
  const panelGradId = `${uid}-vupanel`;
  const faceGradId = `${uid}-vuface`;
  const lampGradId = `${uid}-vulamp`;
  const tl = active ? levelToFraction(levelL) : 0;
  const tr = active ? levelToFraction(levelR) : 0;
  const [sl, sr] = useBallistics(tl, tr);
  return (
    <svg
      className="vu-panel"
      width="100%"
      viewBox="0 0 520 130"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label="Stereo VU meters"
    >
      <defs>
        <linearGradient id={panelGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#4a3424" />
          <stop offset="1" stopColor="#2a1d14" />
        </linearGradient>
        <radialGradient id={faceGradId} cx=".5" cy=".9" r=".9">
          <stop offset="0" stopColor="#fbf1d6" />
          <stop offset=".7" stopColor="#f1e1b8" />
          <stop offset="1" stopColor="#e2cc96" />
        </radialGradient>
        <radialGradient id={lampGradId} cx=".5" cy=".15" r=".85">
          <stop offset="0" stopColor="#ffd479" stopOpacity=".24" />
          <stop offset="1" stopColor="#ffd479" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect x="2" y="2" width="516" height="126" rx="14" fill={`url(#${panelGradId})`} stroke="#1d140e" />
      {[[14, 14], [506, 14], [14, 116], [506, 116]].map(([sx, sy]) => (
        <circle key={`${sx}-${sy}`} cx={sx} cy={sy} r="3" fill="#c9a86a" />
      ))}
      <MeterFace x={20} y={16} w={228} h={98} chan="L" faceGradId={faceGradId} lampGradId={lampGradId} active={active} />
      <MeterFace x={272} y={16} w={228} h={98} chan="R" faceGradId={faceGradId} lampGradId={lampGradId} active={active} />
      <Needle x={20} y={16} frac={sl} />
      <Needle x={272} y={16} frac={sr} />
      <text x="260" y="125" textAnchor="middle" fontFamily="'DM Mono',monospace" fontSize="6.5" letterSpacing="3" fill="#c9a86a">LYRA · STEREO VU</text>
    </svg>
  );
}
