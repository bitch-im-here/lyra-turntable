import { useId, useRef } from "react";
import type { PlayerView } from "../../entities/playback";
import type { CassetteColour } from "./playerPrefs";
import { Badge } from "./Badge";
import { VolumeKnob } from "./VolumeKnob";

// Cassette deck — the alternative left-column player (ui-007 / design-006). A COSMETIC
// skin only: the decode → output path and the bit-perfect badge are untouched (per the
// "never change the audio path" rule). Same viewBox / class / size as the Turntable, so
// the deck-column geometry (the layout invariants anchor on `.deck-svg`) is identical.
//
// Sized to command the recessed bay (~80% of the fascia width) with crisp separation
// between the dark chassis, champagne-trimmed bay well, and high-contrast shells
// (Burundy & Milky Cream as the signature colorway, or Retro Orange on Satin Slate).

const W = 640, H = 500;

type Palette = {
  shell: string; // cassette outer housing
  shellStroke: string; // outer bevel border
  shellHighlight: string; // upper rim specular edge
  screw: string;
  screwSlot: string;
  stripRule: string;
  stripSideInk: string;
  band: string; // full-width center band
  bandAccent: string; // crisp trim rules along the band edges
  bandInk: string; // LYRA / C-90 / SIDE A box
  bandInkSoft: string; // tape formulation spec line
  specText: string;
  guideHole: string;
  guideHoleRing: string;
  windowStroke: string;
  bayRing: string; // hairline accent framing the cassette bay
};

const PALETTES: Record<CassetteColour, Palette> = {
  // Milky cream shell + deep burgundy band & cream ink (đỏ đô & trắng sữa).
  black: {
    shell: "#f4ede0",
    shellStroke: "#140d0c",
    shellHighlight: "#fffaf2",
    screw: "#5a4d42",
    screwSlot: "#b9aa97",
    stripRule: "#d4c8b4",
    stripSideInk: "#8b1e1a",
    band: "#8b1e1a",
    bandAccent: "#5e110f",
    bandInk: "#f7f1e6",
    bandInkSoft: "#e5c8be",
    specText: "TYPE II · CHROME · 70 µs",
    guideHole: "#2a1412",
    guideHoleRing: "#c8b8a2",
    windowStroke: "#d8cab4",
    bayRing: "#9c2f22",
  },
  // Saturated retro orange band on satin slate shell (framed cleanly by the cream-rimmed bay).
  orange: {
    shell: "#3c3a41",
    shellStroke: "#131216",
    shellHighlight: "#706c78",
    screw: "#1d1c22",
    screwSlot: "#6e6b76",
    stripRule: "#cdc7ba",
    stripSideInk: "#8a8275",
    band: "#ef7d1a",
    bandAccent: "#b5560a",
    bandInk: "#1a1208",
    bandInkSoft: "#5c3a0f",
    specText: "TYPE I · NORMAL · 120 µs",
    guideHole: "#f4ede0",
    guideHoleRing: "#19181c",
    windowStroke: "#3e3a38",
    bayRing: "#d8ccb8",
  },
};

const STRIP = "#faf6ee";
const WINDOW = "#100d0d";
const HAND = '"Caveat","Ink Free","Segoe Script",cursive';

// One reel: a toothed ring + hub + spokes, flat. `dark` = dark espresso-charcoal left reel;
// otherwise the milky-cream right reel hub. Both spin smoothly in CSS only while playing.
function Reel({ cx, cy, r, playing, dark }: { cx: number; cy: number; r: number; playing: boolean; dark: boolean }) {
  const fill = dark ? "#241e1d" : "#f4ede0";
  const ink = dark ? "#7d726c" : "#2a221e";
  return (
    <g>
      {/* subtle magnetic tape pack wound around each reel inside the dark window */}
      <circle cx={cx} cy={cy} r={r + 7} fill="none" stroke="#2c211c" strokeWidth="4" opacity=".65" />
      <circle cx={cx} cy={cy} r={r} fill={fill} stroke={ink} strokeWidth="1.6" />
      <g className={"reel" + (playing ? "" : " paused")} style={{ transformOrigin: `${cx}px ${cy}px` }}>
        {Array.from({ length: 12 }, (_, i) => {
          const a = (i / 12) * Math.PI * 2;
          const x = cx + Math.cos(a) * (r - 4.5), y = cy + Math.sin(a) * (r - 4.5);
          return <rect key={i} x={x - 1.5} y={y - 1.5} width="3" height="3" fill={ink} transform={`rotate(${(a * 180) / Math.PI} ${x} ${y})`} />;
        })}
        {Array.from({ length: 3 }, (_, i) => (
          <rect key={"s" + i} x={cx - 1.8} y={cy - (r - 6.5)} width="3.6" height={(r - 6.5) * 2} rx="1.8" fill={ink} transform={`rotate(${i * 60} ${cx} ${cy})`} />
        ))}
        <circle cx={cx} cy={cy} r="4.5" fill={ink} />
      </g>
    </g>
  );
}

export function CassetteDeck({ p, colour, volumeLocked }: { p: PlayerView; colour: CassetteColour; volumeLocked?: boolean }) {
  const uid = useId().replace(/:/g, "");
  const idFascia = `${uid}-casfascia`;
  const idBayRim = `${uid}-casbayrim`;
  const idBayGlow = `${uid}-casbayglow`;
  const idKnob = `${uid}-knobg`;
  const idSoft = `${uid}-cassoft`;
  const idShellShadow = `${uid}-casshellshadow`;
  const idBandClip = `${uid}-bandClip`;
  const idBridge = `${uid}-bridge`;
  const idTape = `${uid}-tape`;
  const idGlass = `${uid}-glass`;
  const svg = useRef<SVGSVGElement>(null);
  const pal = PALETTES[colour];
  const playing = p.state === "playing";
  const paused = p.state === "paused";
  const rawTitle = p.track?.title || "—";
  const title = rawTitle.slice(0, 24) + (rawTitle.length > 24 ? "…" : "");

  const secs = Math.max(0, Math.floor(p.position));
  const counter = String(secs % 10000).padStart(4, "0").split("");

  // --- Recessed bay + Hero Cassette geometry (centred in the fascia) ------------
  const B = { x: 62, y: 98, w: 516, h: 296 };
  const S = { x: 82, y: 113, w: 476, h: 266 };
  const cx = S.x + S.w / 2; // 320
  const TB = 28, TN = 50; // trapezoid: vertical drop + horizontal inset at the bottom
  const shellPath = `M ${S.x} ${S.y} L ${S.x + S.w} ${S.y} L ${S.x + S.w} ${S.y + S.h - TB} L ${S.x + S.w - TN} ${S.y + S.h} L ${S.x + TN} ${S.y + S.h} L ${S.x} ${S.y + S.h - TB} Z`;

  // Milky ivory index strip (~21% of the cassette height), the only writing area.
  const strip = { x: S.x + 20, y: S.y + 16, w: S.w - 40, h: 56 };
  // Bold saturated center band across the FULL cassette width.
  const band = { x: S.x, y: strip.y + strip.h + 10, w: S.w, h: 132 };
  const reelY = band.y + 90;
  const reelL = cx - 68, reelR = cx + 68;
  const screws: [number, number][] = [
    [S.x + 14, S.y + 14], [S.x + S.w - 14, S.y + 14],
    [S.x + TN + 4, S.y + S.h - 14], [S.x + S.w - TN - 4, S.y + S.h - 14],
  ];

  return (
    <svg ref={svg} viewBox={`0 0 ${W} ${H}`} className="deck-svg" role="group" aria-label="Cassette deck">
      <defs>
        <linearGradient id={idFascia} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#332d29" />
          <stop offset="1" stopColor="#1e1a17" />
        </linearGradient>
        <linearGradient id={idBayRim} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#e6dcc9" stopOpacity=".55" />
          <stop offset="1" stopColor="#756859" stopOpacity=".45" />
        </linearGradient>
        <radialGradient id={idBayGlow} cx="50%" cy="48%" r="60%">
          <stop offset="0" stopColor="#261f1c" />
          <stop offset="1" stopColor="#0f0c0b" />
        </radialGradient>
        <radialGradient id={idKnob} cx=".4" cy=".35">
          <stop offset="0" stopColor="#f3efe6" />
          <stop offset="1" stopColor="#9b958a" />
        </radialGradient>
        <linearGradient id={idBridge} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f2e6cf" />
          <stop offset=".5" stopColor="#d9c6a3" />
          <stop offset="1" stopColor="#a89069" />
        </linearGradient>
        <linearGradient id={idTape} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#4f2918" />
          <stop offset=".35" stopColor="#9e5c34" />
          <stop offset=".55" stopColor="#c47d4e" />
          <stop offset=".85" stopColor="#7b4226" />
          <stop offset="1" stopColor="#4f2918" />
        </linearGradient>
        <linearGradient id={idGlass} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ffffff" stopOpacity=".14" />
          <stop offset=".45" stopColor="#ffffff" stopOpacity=".02" />
          <stop offset="1" stopColor="#ffffff" stopOpacity=".08" />
        </linearGradient>
        <filter id={idSoft} x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="10" stdDeviation="9" floodColor="#000" floodOpacity=".5" />
        </filter>
        <filter id={idShellShadow} x="-10%" y="-10%" width="120%" height="125%">
          <feDropShadow dx="0" dy="6" stdDeviation="5" floodColor="#000" floodOpacity=".55" />
        </filter>
        <clipPath id={idBandClip}>
          <path d={shellPath} />
        </clipPath>
      </defs>

      {/* top strip (drag handle) */}
      <rect data-tauri-drag-region x="36" y="4" width="568" height="40" rx="6" fill="#19100c" fillOpacity=".92" stroke="#4a443c" strokeOpacity=".5" style={{ cursor: "grab" }} />

      {/* deck fascia (dark; drag handle) */}
      <g filter={`url(#${idSoft})`}>
        <rect x="20" y="36" width="600" height="452" rx="22" fill={`url(#${idFascia})`} />
      </g>
      <rect data-tauri-drag-region x="20" y="36" width="600" height="452" rx="22" fill="transparent" style={{ cursor: "grab" }} />
      <rect x="21" y="37" width="598" height="450" rx="21" fill="none" stroke="#f5efe3" strokeOpacity=".08" pointerEvents="none" />

      {/* brand (top-left) — original wordmark, not a real brand */}
      <g pointerEvents="none">
        <text x="52" y="71" fontFamily="Newsreader, Georgia, serif" fontStyle="italic" fontSize="21" fill="#ebd2a4">Lyra</text>
        <text x="53" y="83" fontFamily="'DM Mono', monospace" fontSize="6.5" letterSpacing="3" fill="#a59b8e">TAPE DECK</text>
      </g>

      {/* tape counter (top-right) */}
      <g pointerEvents="none">
        <text x="588" y="57" textAnchor="end" fontFamily="'DM Mono', monospace" fontSize="7" letterSpacing="2" fill="#a59b8e">TAPE COUNTER</text>
        <rect x="484" y="63" width="104" height="28" rx="4" fill="#0c0a09" stroke="#5a5045" />
        {counter.map((d, i) => (
          <text key={i} x={501 + i * 24} y="84" textAnchor="middle" fontFamily="'DM Mono', monospace" fontSize="18.5" fill="#e6a52a">{d}</text>
        ))}
      </g>

      {/* recessed cassette bay well — frames and lifts the cassette off the dark fascia */}
      <g pointerEvents="none">
        <rect x={B.x - 4} y={B.y - 4} width={B.w + 8} height={B.h + 8} rx="18" fill="none" stroke={pal.bayRing} strokeOpacity=".42" strokeWidth="1.2" />
        <rect x={B.x} y={B.y} width={B.w} height={B.h} rx="15" fill={`url(#${idBayGlow})`} stroke={`url(#${idBayRim})`} strokeWidth="1.8" />
        <rect x={B.x + 3} y={B.y + 3} width={B.w - 6} height={B.h - 6} rx="13" fill="none" stroke="#000" strokeOpacity=".6" />
      </g>

      {/* ---- the flat hero cassette ---- */}
      <g filter={`url(#${idShellShadow})`}>
        <path d={shellPath} fill={pal.shell} stroke={pal.shellStroke} strokeWidth="2.2" strokeLinejoin="round" />
      </g>
      <path d={shellPath} fill="none" stroke={pal.shellHighlight} strokeOpacity=".6" strokeWidth="1" pointerEvents="none" />

      {/* corner screw dots */}
      {screws.map(([x, y], i) => (
        <g key={i} pointerEvents="none">
          <circle cx={x} cy={y} r="4.6" fill={pal.screw} />
          <line x1={x - 2.6} y1={y} x2={x + 2.6} y2={y} stroke={pal.screwSlot} strokeWidth="1.1" />
        </g>
      ))}

      {/* white index strip with ruled lines + handwritten title */}
      <g pointerEvents="none">
        <rect x={strip.x} y={strip.y} width={strip.w} height={strip.h} rx="4" fill={STRIP} stroke="#cec2ae" strokeWidth="1" />
        {[0.44, 0.74].map((f, i) => (
          <line key={i} x1={strip.x + 12} y1={strip.y + strip.h * f} x2={strip.x + strip.w - 12} y2={strip.y + strip.h * f} stroke={pal.stripRule} strokeWidth="1" />
        ))}
        <text x={strip.x + 14} y={strip.y + strip.h * 0.44 - 4} fontFamily={HAND} fontStyle="italic" fontSize="21" fill="#241c18">{title}</text>
        <text x={strip.x + strip.w - 12} y={strip.y + 14} textAnchor="end" fontFamily="'DM Mono', monospace" fontSize="7" letterSpacing="1.2" fill={pal.stripSideInk}>SIDE A</text>
      </g>

      {/* bold full-width band with crisp top/bottom pinstripes */}
      <g clipPath={`url(#${idBandClip})`}>
        <rect x={band.x} y={band.y} width={band.w} height={band.h} fill={pal.band} />
        <line x1={band.x} y1={band.y + 1} x2={band.x + band.w} y2={band.y + 1} stroke={pal.bandAccent} strokeWidth="2" />
        <line x1={band.x} y1={band.y + band.h - 1} x2={band.x + band.w} y2={band.y + band.h - 1} stroke={pal.bandAccent} strokeWidth="2" />
      </g>

      {/* big bold lettering — our own LYRA / C-90 */}
      <g pointerEvents="none" fontFamily="'Arial Black', 'DM Mono', sans-serif" fontWeight="900">
        <text x={S.x + 26} y={band.y + 34} fontSize="32" letterSpacing="1.2" fill={pal.bandInk}>LYRA</text>
        <text x={S.x + S.w - 26} y={band.y + 34} textAnchor="end" fontSize="28" letterSpacing="1" fill={pal.bandInk}>C-90</text>
      </g>
      <text x={S.x + 28} y={band.y + 50} fontFamily="'DM Mono', monospace" fontSize="7.5" letterSpacing="1.2" fill={pal.bandInkSoft} pointerEvents="none">{pal.specText}</text>

      {/* SIDE A box */}
      <g pointerEvents="none">
        <rect x={S.x + S.w - 72} y={band.y + 39} width="46" height="15" rx="2.5" fill="none" stroke={pal.bandInk} strokeWidth="1.3" />
        <text x={S.x + S.w - 49} y={band.y + 49.5} textAnchor="middle" fontFamily="'DM Mono', monospace" fontSize="8" fill={pal.bandInk}>SIDE A</text>
      </g>

      {/* smoked obsidian reel window with two counter-rotating reels + precision tape bridge */}
      <rect x={cx - 134} y={band.y + 56} width="268" height="68" rx="12" fill={WINDOW} stroke={pal.windowStroke} strokeOpacity=".75" strokeWidth="1.6" />
      <rect x={cx - 131} y={band.y + 59} width="262" height="62" rx="9" fill={`url(#${idGlass})`} pointerEvents="none" />
      <Reel cx={reelL} cy={reelY} r={28} playing={playing} dark />
      <Reel cx={reelR} cy={reelY} r={28} playing={playing} dark={false} />
      {/* center tape bridge bezel + copper oxide ribbon + brass guide rollers + calibrated scale */}
      <g pointerEvents="none">
        <rect x={cx - 37} y={reelY - 19} width="74" height="38" rx="6" fill={`url(#${idBridge})`} stroke="#4c3923" strokeWidth="1.1" />
        <rect x={cx - 34} y={reelY - 16} width="68" height="32" rx="4.5" fill="none" stroke="#fff7e6" strokeOpacity=".45" strokeWidth=".8" />
        {/* recessed tape channel */}
        <rect x={cx - 31} y={reelY - 9} width="62" height="18" rx="3" fill="#170f0c" stroke="#5a432b" strokeWidth="1" />
        {/* magnetic oxide tape ribbon running between twin guide pins */}
        <rect x={cx - 28} y={reelY - 3.8} width="56" height="7.6" rx="1" fill={`url(#${idTape})`} />
        <line x1={cx - 28} y1={reelY - 1.6} x2={cx + 28} y2={reelY - 1.6} stroke="#eab488" strokeOpacity=".55" strokeWidth="1" />
        <line x1={cx - 28} y1={reelY + 2.2} x2={cx + 28} y2={reelY + 2.2} stroke="#2c130a" strokeOpacity=".7" strokeWidth=".8" />
        {/* twin guide rollers */}
        {[cx - 26, cx + 26].map((rx) => (
          <g key={rx}>
            <circle cx={rx} cy={reelY} r="3.4" fill="#ecd6a7" stroke="#5b4326" strokeWidth=".9" />
            <circle cx={rx} cy={reelY} r="1.2" fill="#4f3920" />
          </g>
        ))}
        {/* calibration scale ticks + center index jewel on top & bottom rails */}
        {[-22, -11, 0, 11, 22].map((dx) => (
          <g key={dx} stroke="#3c2a19" strokeOpacity=".8">
            <line x1={cx + dx} y1={reelY - 15.5} x2={cx + dx} y2={dx === 0 ? reelY - 10.5 : reelY - 12} strokeWidth={dx === 0 ? 1.4 : 0.9} />
            <line x1={cx + dx} y1={reelY + 15.5} x2={cx + dx} y2={dx === 0 ? reelY + 10.5 : reelY + 12} strokeWidth={dx === 0 ? 1.4 : 0.9} />
          </g>
        ))}
        <polygon points={`${cx},${reelY - 10} ${cx - 3},${reelY - 14} ${cx + 3},${reelY - 14}`} fill={pal.band} />
      </g>
      {/* ❚❚ pause marker centred at top of the tape bridge */}
      {paused && (
        <g pointerEvents="none">
          <rect x={cx - 6.5} y={reelY - 30} width="5" height="12" rx="1.5" fill={pal.band} stroke={pal.bandInk} strokeWidth=".9" />
          <rect x={cx + 1.5} y={reelY - 30} width="5" height="12" rx="1.5" fill={pal.band} stroke={pal.bandInk} strokeWidth=".9" />
        </g>
      )}

      {/* guide holes along the bottom apron */}
      <g pointerEvents="none">
        {[-1, 0, 1].map((k) => (
          <circle key={k} cx={cx + k * 88} cy={S.y + S.h - 14} r="4.6" fill={pal.guideHole} stroke={pal.guideHoleRing} strokeWidth="1" />
        ))}
      </g>

      {/* subtle bay acrylic reflection line */}
      <line x1={B.x + 28} y1={B.y + 12} x2={B.x + 118} y2={B.y + 12} stroke="#f5efe3" strokeOpacity=".12" strokeWidth="1.5" strokeLinecap="round" pointerEvents="none" />

      {/* POWER lamp (lower-left) */}
      <g fontFamily="'DM Mono', monospace" fontSize="9" fill="#a59b8e" pointerEvents="none">
        <circle cx="74" cy="432" r="5" fill={playing ? "#f2a33a" : "#5c564d"} className={playing ? "lamp" : ""} />
        <text x="85" y="435">POWER</text>
      </g>

      {/* bit-perfect badge, centred in the bottom control strip */}
      <Badge p={p} x={320} y={432} />

      {/* volume knob (lower-right, dark bezel to match the metal) */}
      <VolumeKnob p={p} svgRef={svg} cx={560} cy={430} volumeLocked={volumeLocked} knobGradientId={idKnob} />
    </svg>
  );
}
