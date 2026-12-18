import { useEffect, useId, useRef, useState } from "react";
import { levelToFraction } from "./VuMeter";

// Segmented LED meter panel (ui-007 / design-006), an alternative to the needle VU for
// the Cassette player style. L/R horizontal bars, green → amber → red, with a white
// peak-hold cap, driven by the SAME level data as the VU (`levelToFraction`), so the two
// meters agree. Metering only READS samples (ADR-004), so the bit-perfect path is
// untouched. Same viewBox/aspect/class as the VU panel so the deck-column geometry is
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

function Row({ y, chan, frac, peak }: { y: number; chan: string; frac: number; peak: number }) {
  const lit = Math.round(frac * N);
  const peakIdx = peak > 0 ? Math.min(N - 1, Math.max(0, Math.round(peak * N) - 1)) : -1;
  return (
    <g>
      <text x="18" y={y + 13} fontFamily="'DM Mono',monospace" fontSize="10" fill="#7f8c82">{chan}</text>
      {Array.from({ length: N }, (_, i) => (
        <rect key={i} x={X0 + i * PITCH} y={y} width={SEGW} height="16" rx="1.5" fill={segColor(i, lit, peakIdx)} />
      ))}
    </g>
  );
}

const SCALE: [string, number][] = [
  ["-40", 0], ["-20", 0.25], ["-10", 0.5], ["-6", 0.66], ["-3", 0.78], ["0", 0.9], ["+3", 1],
];

export function LedMeter({ levelL = 0, levelR = 0, active = false }: { levelL?: number; levelR?: number; active?: boolean }) {
  const uid = useId().replace(/:/g, "");
  const panelGradId = `${uid}-ledpanel`;
  const reduced =
    typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const tl = active ? levelToFraction(levelL) : 0;
  const tr = active ? levelToFraction(levelR) : 0;
  const { l, r, pl, pr } = useLedLevels(tl, tr, reduced);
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
          <stop offset="0" stopColor="#23211e" />
          <stop offset="1" stopColor="#141210" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="516" height="126" rx="12" fill={`url(#${panelGradId})`} stroke="#0c0b0a" />
      <Row y={20} chan="L" frac={l} peak={pl} />
      <Row y={44} chan="R" frac={r} peak={pr} />
      {/* dB scale */}
      {SCALE.map(([db, f]) => (
        <text key={db} x={X0 + f * (N - 1) * PITCH + SEGW / 2} y="80" textAnchor="middle" fontFamily="'DM Mono',monospace" fontSize="7" fill="#6b746a">{db}</text>
      ))}
      <text x="18" y="100" fontFamily="'DM Mono',monospace" fontSize="7.5" letterSpacing="1" fill="#8a9488">PEAK</text>
      <text x="498" y="74" textAnchor="end" fontFamily="'DM Mono',monospace" fontSize="8" fill="#8a9488">dB</text>
      <text x="260" y="118" textAnchor="middle" fontFamily="'DM Mono',monospace" fontSize="6.5" letterSpacing="3" fill="#6b746a">LYRA · STEREO LED</text>
    </svg>
  );
}
