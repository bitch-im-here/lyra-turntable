import { useEffect, useId, useRef, useState } from "react";

// Segmented LED meter panel (ui-007 / design-006), an alternative to the needle VU for
// the Cassette player style. L/R horizontal bars, green → amber → red, with a white
// peak-hold cap calibrated to its own -40..+3 dB scale so quiet acoustic passages
// still animate smoothly. Metering only READS samples (ADR-004), so the bit-perfect path
// is untouched. Same viewBox/aspect/class as the VU panel so the deck-column geometry is
// identical across meter styles (the layout invariants anchor on `.vu-panel`).
//
// prefers-reduced-motion: the bars jump straight to the level with no animation frames
// and the peak-hold does not decay — nothing moves on its own.

const N = 24; // segments per channel
const X0 = 46; // first segment left
const PITCH = 17.8; // segment pitch
const SEGW = 13; // segment width
const AMBER_FROM = 0.72; // fraction at which segments turn amber
const RED_FROM = 0.9; //   …and red

const LED_ANCHORS: [number, number][] = [
  [-40, 0],
  [-20, 0.25],
  [-10, 0.5],
  [-6, 0.66],
  [-3, 0.78],
  [0, 0.9],
  [3, 1.0],
];

// Map linear peak magnitude (0..1) onto the -40..+3 LED scale (0 dBFS -> +3 mark).
export function ledLevelToFraction(level: number): number {
  if (!(level > 0)) return 0;
  const dbfs = 20 * Math.log10(Math.min(1, level));
  const vu = dbfs + 3;
  if (vu <= LED_ANCHORS[0][0]) return 0;
  if (vu >= LED_ANCHORS[LED_ANCHORS.length - 1][0]) return 1;
  for (let i = 1; i < LED_ANCHORS.length; i++) {
    const [d0, f0] = LED_ANCHORS[i - 1];
    const [d1, f1] = LED_ANCHORS[i];
    if (vu <= d1) return f0 + ((vu - d0) / (d1 - d0)) * (f1 - f0);
  }
  return 1;
}

function segColor(i: number, lit: number, peak: number): string {
  const f = (i + 1) / N;
  const on = i < lit;
  const isPeak = i === peak && peak >= 0;
  if (isPeak) return "#f6f1e6"; // white peak-hold cap
  if (!on) return f >= RED_FROM ? "#3a1512" : f >= AMBER_FROM ? "#3a2f12" : "#143a1c"; // dim off-colour
  return f >= RED_FROM ? "#d9392a" : f >= AMBER_FROM ? "#e6a52a" : "#3fae53"; // lit
}

// Ease the shown fraction toward the target (fast), with a slow-decaying peak hold.
function useLedLevels(tl: number, tr: number, reduced: boolean): { l: number; r: number; pl: number; pr: number } {
  const [shown, setShown] = useState<{ l: number; r: number; pl: number; pr: number }>({ l: 0, r: 0, pl: 0, pr: 0 });
  const target = useRef<[number, number]>([tl, tr]);
  target.current = [tl, tr];
  const cur = useRef<{ l: number; r: number; pl: number; pr: number }>({ l: 0, r: 0, pl: 0, pr: 0 });
  const last = useRef(0);
  const raf = useRef(0);
  useEffect(() => {
    if (reduced) return; // static: the render below uses the targets directly
    const TAU = 0.08, PEAK_DECAY = 0.45; // per-second peak fall
    const step = (t: number) => {
      const dt = last.current ? Math.min(0.1, (t - last.current) / 1000) : 0.016;
      last.current = t;
      const k = 1 - Math.exp(-dt / TAU);
      const [a, b] = target.current;
      const c = cur.current;
      const l = c.l + (a - c.l) * k;
      const r = c.r + (b - c.r) * k;
      const pl = Math.max(l, c.pl - PEAK_DECAY * dt);
      const pr = Math.max(r, c.pr - PEAK_DECAY * dt);
      cur.current = { l, r, pl, pr };
      setShown((s) =>
        Math.abs(s.l - l) > 0.004 || Math.abs(s.r - r) > 0.004 || Math.abs(s.pl - pl) > 0.004 || Math.abs(s.pr - pr) > 0.004
          ? { l, r, pl, pr }
          : s,
      );
      raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf.current);
  }, [reduced]);
  if (reduced) return { l: tl, r: tr, pl: tl, pr: tr };
  return shown;
}

function Row({ y, chan, frac, peak, glowId }: { y: number; chan: string; frac: number; peak: number; glowId?: string }) {
  const lit = Math.round(frac * N);
  const peakCount = Math.round(peak * N);
  const peakIdx = peakCount > 0 ? Math.min(N - 1, peakCount - 1) : -1;
  const hasLit = lit > 0 || peakIdx >= 0;
  return (
    <g>
      <text x="20" y={y + 12.5} fontFamily="'DM Mono',monospace" fontSize="10" fontWeight="600" fill={hasLit ? "#b6c7b9" : "#7f8c82"}>{chan}</text>
      <g filter={hasLit && glowId ? `url(#${glowId})` : undefined}>
        {Array.from({ length: N }, (_, i) => (
          <rect key={i} x={X0 + i * PITCH} y={y} width={SEGW} height="16" rx="1.8" fill={segColor(i, lit, peakIdx)} />
        ))}
      </g>
    </g>
  );
}

const SCALE: [string, number][] = [
  ["-40", 0], ["-20", 0.25], ["-10", 0.5], ["-6", 0.66], ["-3", 0.78], ["0", 0.9], ["+3", 1],
];

export function LedMeter({ levelL = 0, levelR = 0, active = false }: { levelL?: number; levelR?: number; active?: boolean }) {
  const uid = useId().replace(/:/g, "");
  const panelGradId = `${uid}-ledpanel`;
  const wellGradId = `${uid}-ledwell`;
  const glowId = `${uid}-ledglow`;
  const reduced =
    typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const tl = active ? ledLevelToFraction(levelL) : 0;
  const tr = active ? ledLevelToFraction(levelR) : 0;
  const { l, r, pl, pr } = useLedLevels(tl, tr, reduced);
  const clipping = active && (pl >= 0.95 || pr >= 0.95);
  return (
    <svg
      className="vu-panel"
      width="100%"
      viewBox="0 0 520 130"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label="Stereo LED meters"
    >
      <defs>
        <linearGradient id={panelGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#262320" />
          <stop offset="1" stopColor="#141210" />
        </linearGradient>
        <linearGradient id={wellGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#0a0908" />
          <stop offset="1" stopColor="#131110" />
        </linearGradient>
        <filter id={glowId} x="-6%" y="-25%" width="112%" height="150%">
          <feGaussianBlur stdDeviation="1.6" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      <rect x="2" y="2" width="516" height="126" rx="12" fill={`url(#${panelGradId})`} stroke="#0c0b0a" />
      <rect x="3" y="3" width="514" height="124" rx="11" fill="none" stroke="#fff" strokeOpacity=".06" />
      {/* Recessed acrylic display window */}
      <rect x="12" y="11" width="496" height="78" rx="7" fill={`url(#${wellGradId})`} stroke="#312c27" strokeWidth="1" />
      <path d="M16 14 h488 v16 q-244 10 -488 0 z" fill="#fff" fillOpacity=".045" pointerEvents="none" />
      <Row y={20} chan="L" frac={l} peak={pl} glowId={glowId} />
      <Row y={44} chan="R" frac={r} peak={pr} glowId={glowId} />
      {/* dB scale ticks + labels */}
      {SCALE.map(([db, f]) => {
        const tx = X0 + f * (N - 1) * PITCH + SEGW / 2;
        const hot = db === "0" || db === "+3";
        return (
          <g key={db}>
            <line x1={tx} y1="64" x2={tx} y2="68" stroke={hot ? "#b05348" : "#4b524b"} strokeWidth=".9" />
            <text x={tx} y="80" textAnchor="middle" fontFamily="'DM Mono',monospace" fontSize="7" fill={hot ? "#c8756a" : "#7c867b"}>{db}</text>
          </g>
        );
      })}
      <circle cx="21" cy="100" r="2.7" fill={clipping ? "#d9392a" : active ? "#3fae53" : "#2f2b27"} />
      <text x="29" y="102.5" fontFamily="'DM Mono',monospace" fontSize="7.5" letterSpacing="1" fill={active ? "#b6c7b9" : "#8a9488"}>PEAK</text>
      <text x="498" y="80" textAnchor="end" fontFamily="'DM Mono',monospace" fontSize="8" fill="#8a9488">dB</text>
      <text x="260" y="118" textAnchor="middle" fontFamily="'DM Mono',monospace" fontSize="6.5" letterSpacing="3" fill="#7c857a">LYRA · STEREO LED</text>
    </svg>
  );
}
