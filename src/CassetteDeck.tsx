import { useRef } from "react";
import type { PlayerView } from "./backend/PlayerBackend";
import type { CassetteColour } from "./player";
import { Badge } from "./Badge";
import { VolumeKnob } from "./VolumeKnob";

// Cassette deck — the alternative left-column player (ui-007 / design-006). A COSMETIC
// skin only: the decode → output path and the bit-perfect badge are untouched (per the
// "never change the audio path" rule). Same viewBox / class / size as the Turntable, so
// the deck-column geometry (the layout invariants anchor on `.deck-svg`) is identical.
//
// Hoai 2026-12-16 01:41 — a bolder, FLAT 1980s compact-cassette look (crisp shapes, no
// gradients/gloss). ORIGINAL ART, no real brand: flat charcoal shell with corner screw
// dots + a trapezoid bottom + white guide holes; a thin white index strip near the top
// (the only writing area; the handwritten track title sits here); and one bold saturated
// band across the full width holding a black reel window (black left reel + white right
// reel hub, both spinning only while playing), a tape-window strip, big bold "LYRA" /
// "C-90" lettering, a tiny print line and a "SIDE A" box. No Philips/Compact-Cassette
// name, logo or copied layout — only the visual language (flat band + index strip + type).

const W = 640, H = 500;

type Palette = {
  band: string; // the bold band across the cassette (orange / black)
  bandInk: string; // big LYRA / C-90 lettering + small print on the band
  bandInkSoft: string; // the tiny print line
};

const PALETTES: Record<CassetteColour, Palette> = {
  // Orange band, black lettering (default) — bold and flat.
  orange: { band: "#ef7d1a", bandInk: "#1a1208", bandInkSoft: "#5c3a0f" },
  // Black band, red lettering — the high-contrast alternative.
  black: { band: "#141012", bandInk: "#e0392a", bandInkSoft: "#8a2b22" },
};

// Fixed (non-palette) parts of the flat cassette: charcoal shell, white index strip,
// black reel window. These stay the same in both colourways.
const SHELL = "#2b2b2f";
const SHELL_EDGE = "#121216";
const SCREW = "#15151a";
const STRIP = "#f4f1ea";
const STRIP_RULE = "#cdc7ba";
const WINDOW = "#0c0c0f";
const HAND = '"Caveat","Ink Free","Segoe Script",cursive';

// One reel: a toothed ring + hub + spokes, flat. `dark` = the black left reel; otherwise
// the white right reel hub. Spins (CSS) only while playing; frozen on pause / reduced
// motion. On the black reel window both need an outline to read.
function Reel({ cx, cy, r, playing, dark }: { cx: number; cy: number; r: number; playing: boolean; dark: boolean }) {
  const fill = dark ? "#1b1b1f" : "#f3ead9";
  const ink = dark ? "#55555c" : "#2a2622";
  return (
    <g>
      <circle cx={cx} cy={cy} r={r} fill={fill} stroke={ink} strokeWidth="1.5" />
      <g className={"reel" + (playing ? "" : " paused")} style={{ transformOrigin: `${cx}px ${cy}px` }}>
        {/* toothed hub */}
        {Array.from({ length: 12 }, (_, i) => {
          const a = (i / 12) * Math.PI * 2;
          const x = cx + Math.cos(a) * (r - 4), y = cy + Math.sin(a) * (r - 4);
          return <rect key={i} x={x - 1.4} y={y - 1.4} width="2.8" height="2.8" fill={ink} transform={`rotate(${(a * 180) / Math.PI} ${x} ${y})`} />;
        })}
        {Array.from({ length: 3 }, (_, i) => (
          <rect key={"s" + i} x={cx - 1.6} y={cy - (r - 6)} width="3.2" height={(r - 6) * 2} rx="1.6" fill={ink} transform={`rotate(${i * 60} ${cx} ${cy})`} />
        ))}
        <circle cx={cx} cy={cy} r="4" fill={ink} />
      </g>
    </g>
  );
}

export function CassetteDeck({ p, colour, volumeLocked }: { p: PlayerView; colour: CassetteColour; volumeLocked?: boolean }) {
  const svg = useRef<SVGSVGElement>(null);
  const pal = PALETTES[colour];
  const playing = p.state === "playing";
  const paused = p.state === "paused";
  const title = (p.track?.title || "—").slice(0, 18) + ((p.track?.title?.length ?? 0) > 18 ? "…" : "");

  // Tape counter: a cosmetic 4-digit readout driven by the playback position.
  const secs = Math.max(0, Math.floor(p.position));
  const counter = String(secs % 10000).padStart(4, "0").split("");

  // --- Cassette geometry (centred in the deck, dark deck around it) --------------
  const S = { x: 132, y: 112, w: 376, h: 232 };
  const cx = S.x + S.w / 2; // 320
  const TB = 24, TN = 44; // trapezoid: vertical drop + horizontal inset at the bottom
  const shellPath = `M ${S.x} ${S.y} L ${S.x + S.w} ${S.y} L ${S.x + S.w} ${S.y + S.h - TB} L ${S.x + S.w - TN} ${S.y + S.h} L ${S.x + TN} ${S.y + S.h} L ${S.x} ${S.y + S.h - TB} Z`;

  // White index strip (~20% of the cassette height), the only writing area.
  const strip = { x: S.x + 16, y: S.y + 16, w: S.w - 32, h: 46 };
  // Bold band across the FULL width, below the strip.
  const band = { x: S.x, y: strip.y + strip.h + 10, w: S.w, h: 116 };
  const reelY = band.y + 82;
  const reelL = cx - 52, reelR = cx + 52;
  const screws: [number, number][] = [
    [S.x + 16, S.y + 16], [S.x + S.w - 16, S.y + 16],
    [S.x + TN + 2, S.y + S.h - 12], [S.x + S.w - TN - 2, S.y + S.h - 12],
  ];

  return (
    <svg ref={svg} viewBox={`0 0 ${W} ${H}`} className="deck-svg" role="group" aria-label="Cassette deck">
      <defs>
        <linearGradient id="casfascia" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#34302c" />
          <stop offset="1" stopColor="#201d1a" />
        </linearGradient>
        <radialGradient id="knobg" cx=".4" cy=".35">
          <stop offset="0" stopColor="#f3efe6" />
          <stop offset="1" stopColor="#9b958a" />
        </radialGradient>
        <filter id="cassoft" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="10" stdDeviation="9" floodColor="#000" floodOpacity=".5" />
        </filter>
        <clipPath id="bandClip">
          <path d={shellPath} />
        </clipPath>
      </defs>

      {/* top strip (drag handle) */}
      <rect data-tauri-drag-region x="36" y="4" width="568" height="40" rx="6" fill="#19100c" fillOpacity=".92" stroke="#4a443c" strokeOpacity=".5" style={{ cursor: "grab" }} />

      {/* deck fascia (dark; drag handle) */}
      <g filter="url(#cassoft)">
        <rect x="20" y="36" width="600" height="452" rx="22" fill="url(#casfascia)" />
      </g>
      <rect data-tauri-drag-region x="20" y="36" width="600" height="452" rx="22" fill="transparent" style={{ cursor: "grab" }} />
      <rect x="21" y="37" width="598" height="450" rx="21" fill="none" stroke="#fff" strokeOpacity=".07" pointerEvents="none" />

      {/* brand (top-left) — original wordmark, not a real brand */}
      <g pointerEvents="none">
        <text x="58" y="84" fontFamily="Newsreader, Georgia, serif" fontStyle="italic" fontSize="22" fill="#d7a06a">Lyra</text>
        <text x="59" y="96" fontFamily="'DM Mono', monospace" fontSize="6.5" letterSpacing="3" fill="#8f877b">TAPE DECK</text>
      </g>

      {/* tape counter (top-right, where the pitch knob was) */}
      <g pointerEvents="none">
        <text x="582" y="60" textAnchor="end" fontFamily="'DM Mono', monospace" fontSize="7" letterSpacing="2" fill="#8f877b">TAPE COUNTER</text>
        <rect x="474" y="66" width="108" height="34" rx="4" fill="#0c0a09" stroke="#4a443c" />
        {counter.map((d, i) => (
          <text key={i} x={492 + i * 26} y="90" textAnchor="middle" fontFamily="'DM Mono', monospace" fontSize="20" fill="#e6a52a">{d}</text>
        ))}
      </g>

      {/* ---- the flat cassette ---- */}
      {/* charcoal shell with a trapezoid bottom */}
      <path d={shellPath} fill={SHELL} stroke={SHELL_EDGE} strokeWidth="2" strokeLinejoin="round" />
      {/* corner screw dots */}
      {screws.map(([x, y], i) => (
        <g key={i} pointerEvents="none">
          <circle cx={x} cy={y} r="4.2" fill={SCREW} />
          <line x1={x - 2.4} y1={y} x2={x + 2.4} y2={y} stroke="#4a4a52" strokeWidth="1" />
        </g>
      ))}

      {/* white index strip with ruled lines + handwritten title */}
      <g pointerEvents="none">
        <rect x={strip.x} y={strip.y} width={strip.w} height={strip.h} rx="3" fill={STRIP} />
        {[0.42, 0.72].map((f, i) => (
          <line key={i} x1={strip.x + 10} y1={strip.y + strip.h * f} x2={strip.x + strip.w - 10} y2={strip.y + strip.h * f} stroke={STRIP_RULE} strokeWidth="1" />
        ))}
        <text x={strip.x + 12} y={strip.y + strip.h * 0.42 - 3} fontFamily={HAND} fontStyle="italic" fontSize="18" fill="#2a2622">{title}</text>
        <text x={strip.x + strip.w - 10} y={strip.y + 13} textAnchor="end" fontFamily="'DM Mono', monospace" fontSize="6.5" letterSpacing="1" fill="#8a8275">SIDE A</text>
      </g>

      {/* bold band across the full width (clipped to the shell so it reaches the edges) */}
      <g clipPath="url(#bandClip)">
        <rect x={band.x} y={band.y} width={band.w} height={band.h} fill={pal.band} />
      </g>

      {/* big bold lettering — our own LYRA / C-90 */}
      <g pointerEvents="none" fontFamily="'Arial Black', 'DM Mono', sans-serif" fontWeight="900">
        <text x={S.x + 20} y={band.y + 30} fontSize="28" letterSpacing="1" fill={pal.bandInk}>LYRA</text>
        <text x={S.x + S.w - 20} y={band.y + 30} textAnchor="end" fontSize="24" letterSpacing="1" fill={pal.bandInk}>C-90</text>
      </g>
      <text x={S.x + 22} y={band.y + 44} fontFamily="'DM Mono', monospace" fontSize="7" letterSpacing="1" fill={pal.bandInkSoft} pointerEvents="none">TYPE I · NORMAL · 120 µs</text>

      {/* SIDE A box (stands in for the reference's IN/OUT boxes) */}
      <g pointerEvents="none">
        <rect x={S.x + S.w - 62} y={band.y + 35} width="44" height="14" rx="2" fill="none" stroke={pal.bandInk} strokeWidth="1.2" />
        <text x={S.x + S.w - 40} y={band.y + 45} textAnchor="middle" fontFamily="'DM Mono', monospace" fontSize="7.5" fill={pal.bandInk}>SIDE A</text>
      </g>

      {/* black reel window with the two reels + tape-window strip */}
      <rect x={cx - 104} y={band.y + 54} width="208" height="56" rx="9" fill={WINDOW} />
      <Reel cx={reelL} cy={reelY} r={24} playing={playing} dark />
      <Reel cx={reelR} cy={reelY} r={24} playing={playing} dark={false} />
      {/* tape-window strip between the reels */}
      <rect x={reelL + 20} y={reelY - 6} width={reelR - reelL - 40} height="12" rx="2" fill="#000" stroke="#2a2a30" strokeWidth="1" />
      {/* ❚❚ pause marker centred over the tape window */}
      {paused && (
        <g pointerEvents="none">
          <rect x={cx - 6} y={reelY - 23} width="4.5" height="15" rx="1.5" fill={pal.band} />
          <rect x={cx + 1.5} y={reelY - 23} width="4.5" height="15" rx="1.5" fill={pal.band} />
        </g>
      )}

      {/* white guide holes along the bottom */}
      <g pointerEvents="none">
        {[-1, 0, 1].map((k) => (
          <circle key={k} cx={cx + k * 70} cy={S.y + S.h - 12} r="4" fill="#efe9df" />
        ))}
      </g>

      {/* POWER lamp (lower-left) */}
      <g fontFamily="'DM Mono', monospace" fontSize="9" fill="#8f877b" pointerEvents="none">
        <circle cx="74" cy="432" r="5" fill={playing ? "#f2a33a" : "#5c564d"} className={playing ? "lamp" : ""} />
        <text x="85" y="435">POWER</text>
      </g>

      {/* bit-perfect badge, centred-low on the fascia (hidden for the foobar backend) */}
      <Badge p={p} x={320} y={384} />

      {/* volume knob (lower-right, dark bezel to match the metal) */}
      <VolumeKnob p={p} svgRef={svg} cx={560} cy={430} volumeLocked={volumeLocked} />
    </svg>
  );
}
