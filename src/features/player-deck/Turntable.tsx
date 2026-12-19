import { useId, useRef } from "react";
import type { PlayerView } from "../../entities/playback";
import { Badge } from "./Badge";
import type { TurntableColour } from "./playerPrefs";
import { VolumeKnob } from "./VolumeKnob";

// Geometry (SVG units). High-contrast turntable plinths (Dark Walnut & Brass, or
// Obsidian Graphite & Silver) with larger platter/vinyl proportions and uid-scoped defs.
const W = 640, H = 500;
const C = { x: 248, y: 262 };          // platter centre
const R_PLATTER = 206, R_VINYL = 194, R_LABEL = 66;
const R_START = 186, R_END = 78;       // first / last groove
const PIV = { x: 548, y: 96 };         // tonearm pivot
const L = 318;                         // pivot -> stylus
const REST = (101 * Math.PI) / 180;    // parked angle

type TurntablePalette = {
  lid: string;
  lidStroke: string;
  plinth0: string;
  plinth1: string;
  plinth2: string;
  rimStroke: string;
  rimOpacity: number;
  screwFill: string;
  screwSlot: string;
  brand: string;
  brandSub: string;
  platter0: string;
  platter1: string;
  strobe: string;
  arm0: string;
  arm1: string;
  armStroke: string;
  gimbalOuter: string;
  gimbalInner: string;
  gimbalStroke: string;
  headshell: string;
  cartridge: string;
  ctrlBg: string;
  ctrlText: string;
  knob0: string;
  knob1: string;
};

const PALETTES: Record<TurntableColour, TurntablePalette> = {
  walnut: {
    lid: "#2a2019",
    lidStroke: "#9c7e4e",
    plinth0: "#493223",
    plinth1: "#2e1f15",
    plinth2: "#1d130d",
    rimStroke: "#c9a86a",
    rimOpacity: 0.45,
    screwFill: "#a48857",
    screwSlot: "#4a381d",
    brand: "#e8cf9b",
    brandSub: "#c9a86a",
    platter0: "#e6dcc5",
    platter1: "#9f947c",
    strobe: "#3d3122",
    arm0: "#faf6ec",
    arm1: "#c6b99f",
    armStroke: "#6d5b42",
    gimbalOuter: "#d6c8ad",
    gimbalInner: "#f2e8d2",
    gimbalStroke: "#8f7548",
    headshell: "#1e1a17",
    cartridge: "#9c2f22",
    ctrlBg: "#17110d",
    ctrlText: "#d7c39d",
    knob0: "#f7f1e3",
    knob1: "#a9987a",
  },
  obsidian: {
    lid: "#2c2b2e",
    lidStroke: "#78757d",
    plinth0: "#312f33",
    plinth1: "#212023",
    plinth2: "#141316",
    rimStroke: "#8e8a92",
    rimOpacity: 0.42,
    screwFill: "#88837b",
    screwSlot: "#383633",
    brand: "#f2ede2",
    brandSub: "#9f9a92",
    platter0: "#ece8e0",
    platter1: "#a7a298",
    strobe: "#222124",
    arm0: "#fbfaf7",
    arm1: "#b9b5ac",
    armStroke: "#5e5b55",
    gimbalOuter: "#8b8780",
    gimbalInner: "#ece8df",
    gimbalStroke: "#4d4b47",
    headshell: "#1b1a1c",
    cartridge: "#c83828",
    ctrlBg: "#121114",
    ctrlText: "#b8b3aa",
    knob0: "#f4f1ea",
    knob1: "#959088",
  },
};

// stylus angle for a groove radius: intersection of circle(PIV, L) and circle(C, r)
function armAngle(r: number) {
  const dx = C.x - PIV.x, dy = C.y - PIV.y, d = Math.hypot(dx, dy);
  const a = (L * L - r * r + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(0, L * L - a * a));
  const mx = PIV.x + (a * dx) / d, my = PIV.y + (a * dy) / d;
  const p1 = { x: mx + (h * dy) / d, y: my - (h * dx) / d };
  const p2 = { x: mx - (h * dy) / d, y: my + (h * dx) / d };
  const p = p1.y > p2.y ? p1 : p2;
  return Math.atan2(p.y - PIV.y, p.x - PIV.x);
}
const A_START = armAngle(R_START), A_END = armAngle(R_END);

// `volumeLocked` lets the parent force the bit-perfect lock (P4.5 may pass it
// explicitly); when omitted we derive it from the backend's `bitPerfect` flag.
// The foobar backend leaves `bitPerfect` unset, so its volume stays fully live.
//
// ui-007 (design-006): the deck EQ key and the PREV/PLAY/NEXT transport were removed —
// EQ is opened only from the side-rail button, and the transport now lives in the Now
// playing card. The freed lower-left corner holds the 33/45 speed switch + POWER lamp.
export function Turntable({
  p,
  colour = "walnut",
  volumeLocked,
}: {
  p: PlayerView;
  colour?: TurntableColour;
  volumeLocked?: boolean;
}) {
  const uid = useId().replace(/:/g, "");
  const idAlu = `${uid}-tt-alu`;
  const idBrush = `${uid}-tt-brush`;
  const idVinyl = `${uid}-tt-vinyl`;
  const idGroove = `${uid}-tt-groove`;
  const idPlatter = `${uid}-tt-platter`;
  const idArm = `${uid}-tt-arm`;
  const idKnob = `${uid}-tt-knob`;
  const idGimbal = `${uid}-tt-gimbal`;
  const idLabelClip = `${uid}-tt-labelClip`;
  const idSoft = `${uid}-tt-soft`;
  const idLift = `${uid}-tt-lift`;

  const svg = useRef<SVGSVGElement>(null);
  const pal = PALETTES[colour] ?? PALETTES.walnut;
  const playing = p.state === "playing";
  const frac = p.duration > 0 ? Math.min(1, p.position / p.duration) : 0;
  const onRecord = p.state !== "stopped" && !!p.track;
  const ang = onRecord ? A_START + (A_END - A_START) * frac : REST;
  const deg = (ang * 180) / Math.PI;

  const toSvg = (e: { clientX: number; clientY: number }) => {
    const s = svg.current!;
    const pt = s.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    return pt.matrixTransform(s.getScreenCTM()!.inverse());
  };
  // needle drop: clicking a groove seeks to that point of the side
  const drop = (e: { clientX: number; clientY: number }) => {
    if (!p.duration) return;
    const q = toSvg(e);
    const r = Math.hypot(q.x - C.x, q.y - C.y);
    if (r < R_END || r > R_START + 6) return;
    p.seek(((R_START - Math.min(R_START, r)) / (R_START - R_END)) * p.duration);
  };
  const labelText = (p.track?.title || "—").slice(0, 22);

  return (
    <svg ref={svg} viewBox={`0 0 ${W} ${H}`} className="deck-svg" role="group" aria-label="Turntable">
      <defs>
        <linearGradient id={idAlu} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={pal.plinth0} />
          <stop offset=".55" stopColor={pal.plinth1} />
          <stop offset="1" stopColor={pal.plinth2} />
        </linearGradient>
        <pattern id={idBrush} width="6" height="640" patternUnits="userSpaceOnUse" patternTransform="rotate(90)">
          <rect width="6" height="640" fill="transparent" />
          <line x1="1" y1="0" x2="1" y2="640" stroke="#fff" strokeOpacity=".045" />
          <line x1="4" y1="0" x2="4" y2="640" stroke="#000" strokeOpacity=".12" />
        </pattern>
        <radialGradient id={idVinyl}>
          <stop offset="0" stopColor="#1d1c1b" />
          <stop offset=".75" stopColor="#111010" />
          <stop offset="1" stopColor="#070707" />
        </radialGradient>
        <pattern id={idGroove} width="420" height="420" patternUnits="userSpaceOnUse" x={C.x - 210} y={C.y - 210}>
          {Array.from({ length: 56 }, (_, i) => (
            <circle key={i} cx="210" cy="210" r={R_END + 4 + i * 2} fill="none" stroke="#fff" strokeOpacity={i % 9 === 8 ? 0 : 0.055} strokeWidth=".6" />
          ))}
        </pattern>
        <radialGradient id={idPlatter} cx=".45" cy=".4">
          <stop offset=".85" stopColor={pal.platter0} />
          <stop offset="1" stopColor={pal.platter1} />
        </radialGradient>
        <linearGradient id={idArm} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={pal.arm0} />
          <stop offset="1" stopColor={pal.arm1} />
        </linearGradient>
        <radialGradient id={idKnob} cx=".38" cy=".34">
          <stop offset="0" stopColor={pal.knob0} />
          <stop offset="1" stopColor={pal.knob1} />
        </radialGradient>
        <radialGradient id={idGimbal} cx=".4" cy=".35">
          <stop offset="0" stopColor={pal.gimbalInner} />
          <stop offset="1" stopColor={pal.gimbalOuter} />
        </radialGradient>
        <clipPath id={idLabelClip}><circle cx={C.x} cy={C.y} r={R_LABEL} /></clipPath>
        <filter id={idSoft} x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="10" stdDeviation="9" floodColor="#000" floodOpacity=".45" />
        </filter>
        <filter id={idLift}><feDropShadow dx="5" dy="9" stdDeviation="4" floodColor="#000" floodOpacity=".48" /></filter>
      </defs>

      {/* smoked acrylic lid, propped open behind the plinth (drag handle) */}
      <rect data-tauri-drag-region x="34" y="4" width="572" height="38" rx="6" fill={pal.lid} fillOpacity=".94" stroke={pal.lidStroke} strokeOpacity=".55" style={{ cursor: "grab" }} />
      <rect x="46" y="10" width="548" height="5" rx="2.5" fill="#fff" fillOpacity=".09" pointerEvents="none" />

      {/* plinth (drag handle) */}
      <g filter={`url(#${idSoft})`}>
        <rect x="12" y="32" width="616" height="460" rx="22" fill={`url(#${idAlu})`} />
      </g>
      <rect data-tauri-drag-region x="12" y="32" width="616" height="460" rx="22" fill={`url(#${idBrush})`} style={{ cursor: "grab" }} />
      <rect x="14" y="34" width="612" height="456" rx="20" fill="none" stroke={pal.rimStroke} strokeOpacity={pal.rimOpacity} strokeWidth="1.4" pointerEvents="none" />
      {[108, 532].map((x) => (
        <rect key={x} x={x - 18} y="26" width="36" height="15" rx="3" fill="#2a2420" stroke={pal.rimStroke} strokeOpacity=".35" pointerEvents="none" />
      ))}
      {[[36, 56], [604, 56], [36, 468], [604, 468]].map(([x, y]) => (
        <g key={x + "-" + y} pointerEvents="none">
          <circle cx={x} cy={y} r="4.2" fill={pal.screwFill} />
          <line x1={x - 2.5} y1={y} x2={x + 2.5} y2={y} stroke={pal.screwSlot} strokeWidth="1" />
        </g>
      ))}
      <g pointerEvents="none">
        <text x="48" y="76" fontFamily="Newsreader, Georgia, serif" fontStyle="italic" fontWeight="600" fontSize="24" fill={pal.brand}>Lyra</text>
        <text x="49" y="89" fontFamily="'DM Mono', monospace" fontSize="6.8" letterSpacing="3.2" fill={pal.brandSub}>TURNTABLE</text>
      </g>

      {/* platter with strobe dots */}
      <circle cx={C.x} cy={C.y + 4} r={R_PLATTER} fill="#000" fillOpacity=".35" />
      <circle cx={C.x} cy={C.y} r={R_PLATTER} fill={`url(#${idPlatter})`} />
      <g className={playing ? "spin" : "spin paused"} style={{ transformOrigin: `${C.x}px ${C.y}px` }}>
        {Array.from({ length: 90 }, (_, i) => {
          const a = (i / 90) * Math.PI * 2;
          const x = C.x + Math.cos(a) * (R_PLATTER - 5.5), y = C.y + Math.sin(a) * (R_PLATTER - 5.5);
          return <rect key={i} x={x - 1} y={y - 1.6} width="2" height="3.2" fill={pal.strobe} transform={`rotate(${(a * 180) / Math.PI} ${x} ${y})`} />;
        })}
        <circle cx={C.x} cy={C.y} r={R_VINYL} fill={`url(#${idVinyl})`} />
        <circle cx={C.x} cy={C.y} r={R_VINYL} fill={`url(#${idGroove})`} />
        <circle cx={C.x} cy={C.y} r={R_VINYL - 2} fill="none" stroke="#2c2926" strokeWidth="2.5" />
        <circle cx={C.x} cy={C.y} r={R_LABEL} fill="#9c2f22" />
        {p.art ? (
          <image href={p.art} x={C.x - R_LABEL} y={C.y - R_LABEL} width={R_LABEL * 2} height={R_LABEL * 2} clipPath={`url(#${idLabelClip})`} preserveAspectRatio="xMidYMid slice" />
        ) : (
          <g fontFamily="'DM Mono', monospace" textAnchor="middle" fill="#f3e6d2">
            <circle cx={C.x} cy={C.y} r={R_LABEL - 6} fill="none" stroke="#f3e6d2" strokeOpacity=".4" />
            <text x={C.x} y={C.y - 26} fontSize="7.5" letterSpacing="2">LYRA · SIDE A</text>
            <text x={C.x} y={C.y + 30} fontSize="9.5" fontFamily="'Newsreader', serif" fontStyle="italic">{labelText}</text>
          </g>
        )}
      </g>
      {/* sheen stays still while the record turns */}
      <path d={`M ${C.x} ${C.y} L ${C.x - 134} ${C.y - 134} A ${R_VINYL} ${R_VINYL} 0 0 1 ${C.x - 42} ${C.y - 186} Z`} fill="#fff" fillOpacity=".08" pointerEvents="none" />
      <path d={`M ${C.x} ${C.y} L ${C.x + 132} ${C.y + 132} A ${R_VINYL} ${R_VINYL} 0 0 1 ${C.x + 42} ${C.y + 186} Z`} fill="#fff" fillOpacity=".05" pointerEvents="none" />
      <circle cx={C.x} cy={C.y} r="5.5" fill={pal.knob0} stroke="#3b3630" strokeWidth="1.2" />
      {/* needle-drop target */}
      <circle cx={C.x} cy={C.y} r={R_START + 6} fill="transparent" style={{ cursor: p.duration ? "crosshair" : "default" }} onClick={drop} />

      {/* arm rest + lift lever */}
      <rect x="480" y="346" width="34" height="14" rx="5" fill="#2a2420" stroke={pal.rimStroke} strokeOpacity=".35" transform="rotate(11 497 353)" />
      <path d="M 592 158 l 0 46" stroke="#2a2420" strokeWidth="6" strokeLinecap="round" />
      <circle cx="592" cy="158" r="6.5" fill={pal.knob0} stroke="#2a2420" strokeWidth="2" />

      {/* tonearm */}
      <g style={{ transition: "transform 1.1s cubic-bezier(.65,0,.35,1)", transform: `rotate(${deg}deg)`, transformOrigin: `${PIV.x}px ${PIV.y}px` }} filter={`url(#${idLift})`} pointerEvents="none">
        <rect x={PIV.x - 62} y={PIV.y - 11} width="40" height="22" rx="5" fill="#3a332e" stroke={pal.rimStroke} strokeOpacity=".35" />
        <rect x={PIV.x - 58} y={PIV.y - 11} width="3" height="22" fill="#6b655d" />
        <rect x={PIV.x - 22} y={PIV.y - 3.8} width={L - 6} height="7.6" rx="3.8" fill={`url(#${idArm})`} stroke={pal.armStroke} strokeWidth=".9" />
        <g transform={`translate(${PIV.x + L - 18} ${PIV.y}) rotate(-22)`}>
          <rect x="-6" y="-11" width="40" height="22" rx="3.5" fill={pal.headshell} />
          <rect x="22" y="-14" width="16" height="6" rx="2" fill={pal.headshell} />
          <rect x="10" y="-5" width="9" height="10" rx="1.5" fill={pal.cartridge} />
        </g>
      </g>
      <circle cx={PIV.x} cy={PIV.y} r="26" fill={pal.gimbalOuter} stroke={pal.gimbalStroke} strokeWidth="1.4" />
      <circle cx={PIV.x} cy={PIV.y} r="16" fill={`url(#${idGimbal})`} stroke={pal.gimbalStroke} strokeWidth="1.1" />
      <circle cx={PIV.x} cy={PIV.y} r="4.5" fill="#2a2420" />

      {/* speed switch (decorative) + power lamp */}
      <g fontFamily="'DM Mono', monospace" fontSize="9.5" fill={pal.ctrlText} pointerEvents="none">
        <text x="58" y="440">33</text>
        <text x="86" y="440">45</text>
        <rect x="58" y="446" width="44" height="13" rx="6.5" fill={pal.ctrlBg} stroke={pal.rimStroke} strokeOpacity=".35" />
        <circle cx="66" cy="452.5" r="5" fill={pal.knob0} />
        <circle cx="128" cy="452.5" r="5" fill={playing ? "#f2a33a" : "#7c766b"} className={playing ? "lamp" : ""} />
        <text x="139" y="455.5">POWER</text>
      </g>

      {/* bit-perfect badge, centred-low on the fascia (hidden for the foobar backend) */}
      <Badge p={p} x={455} y={408} />

      {/* volume knob */}
      <VolumeKnob p={p} svgRef={svg} cx={560} cy={432} volumeLocked={volumeLocked} knobGradientId={idKnob} tickColor={pal.ctrlText} />
    </svg>
  );
}
