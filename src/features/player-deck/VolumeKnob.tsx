import { useRef, useState, type RefObject } from "react";
import type { PlayerView } from "../../entities/playback";
import { S } from "../../shared/i18n";
import { clamp } from "../../shared/lib/math";

// Shared volume knob for the deck decks (ui-007). Extracted verbatim from the
// original Turntable knob so the Turntable and the Cassette deck use ONE knob with
// identical behaviour: vertical AND circular drag, mouse wheel, arrow keys (Shift =
// fine), a live % readout while dragging, and the bit-perfect lock (no-op + disabled).
//
// The knob drives the device (endpoint) volume, which Windows applies AFTER the
// render client, so the stream stays bit-perfect and the knob is live by default. A
// device without volume forces a lock (`volumeLocked`), where the knob is a no-op.
//
// `svgRef` is the PARENT deck <svg> (for pointer → SVG coordinate mapping used by the
// circular drag); `cx`/`cy` are the knob centre in that svg's user units.
export function VolumeKnob({
  p,
  svgRef,
  cx,
  cy,
  volumeLocked,
  knobGradientId = "knobg",
  tickColor = "#8e8577",
}: {
  p: PlayerView;
  svgRef: RefObject<SVGSVGElement | null>;
  cx: number;
  cy: number;
  volumeLocked?: boolean;
  knobGradientId?: string;
  tickColor?: string;
}) {
  const locked = volumeLocked === true;
  const vol = locked ? 1 : p.volume;
  const setVol = (v: number) => {
    if (!locked) p.setVolume(clamp(v, 0, 1));
  };
  const vAng = -135 + vol * 270;

  // Live value while dragging, so the readout and the knob never lag the pointer
  // (p.volume updates a React state asynchronously). Null when not dragging.
  const [dragVol, setDragVol] = useState<number | null>(null);
  const knob = useRef<{ cx: number; cy: number; sx: number | null; sy: number | null; v: number } | null>(null);

  // Pointer → SVG coords, or null when the matrix is unavailable (jsdom/tests):
  // circular drag is then skipped and vertical drag still works.
  const toSvgSafe = (e: { clientX: number; clientY: number }): { x: number; y: number } | null => {
    const s = svgRef.current;
    const m = s?.getScreenCTM?.();
    if (!s || !m) return null;
    const pt = s.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const q = pt.matrixTransform(m.inverse());
    return { x: q.x, y: q.y };
  };
  // Clockwise angle (deg) from straight-up to a point around the knob centre.
  const angleCW = (x: number, y: number) => (Math.atan2(x - cx, -(y - cy)) * 180) / Math.PI;
  const shortestDeg = (a: number) => ((((a + 180) % 360) + 360) % 360) - 180;

  const volDown = (e: React.PointerEvent) => {
    if (locked) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    const s = toSvgSafe(e);
    knob.current = { cx: e.clientX, cy: e.clientY, sx: s?.x ?? null, sy: s?.y ?? null, v: p.volume };
    setDragVol(p.volume);
  };
  const volMove = (e: React.PointerEvent) => {
    const k = knob.current;
    if (!k) return;
    const fine = e.shiftKey ? 5 : 1; // Shift = fine adjust (5× slower)
    // Vertical component: pull up raises, push down lowers (client px, test-safe).
    const dV = (k.cy - e.clientY) / (160 * fine);
    // Circular component: angular travel around the knob, when we have SVG coords
    // and the pointer is off the hub (a pure vertical pull keeps a near-zero arc).
    let dC = 0;
    const s = toSvgSafe(e);
    if (s && k.sx != null && k.sy != null) {
      const r = Math.hypot(s.x - cx, s.y - cy);
      if (r > 14) dC = shortestDeg(angleCW(s.x, s.y) - angleCW(k.sx, k.sy)) / (270 * fine);
    }
    // Follow whichever gesture the user is actually making this move.
    const next = clamp(k.v + (Math.abs(dC) > Math.abs(dV) ? dC : dV), 0, 1);
    k.v = next;
    k.cx = e.clientX;
    k.cy = e.clientY;
    k.sx = s?.x ?? k.sx;
    k.sy = s?.y ?? k.sy;
    setVol(next);
    setDragVol(next);
  };
  const volUp = () => {
    knob.current = null;
    setDragVol(null);
  };
  const volKey = (e: React.KeyboardEvent) => {
    if (locked) return;
    const step = e.shiftKey ? 0.01 : 0.05; // Shift = fine step
    if (e.key === "ArrowUp" || e.key === "ArrowRight") { e.preventDefault(); setVol(p.volume + step); }
    else if (e.key === "ArrowDown" || e.key === "ArrowLeft") { e.preventDefault(); setVol(p.volume - step); }
    else if (e.key === "PageUp") { e.preventDefault(); setVol(p.volume + 0.1); }
    else if (e.key === "PageDown") { e.preventDefault(); setVol(p.volume - 0.1); }
    else if (e.key === "Home") { e.preventDefault(); setVol(0); }
    else if (e.key === "End") { e.preventDefault(); setVol(1); }
  };
  const volWheel = (e: React.WheelEvent) => {
    const step = e.shiftKey ? 0.01 : 0.04; // Shift = fine step
    setVol(p.volume - Math.sign(e.deltaY) * step);
  };
  const showVol = dragVol ?? vol;

  return (
    <g
      role="slider"
      tabIndex={0}
      aria-label="Volume"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(vol * 100)}
      aria-valuetext={`${Math.round(vol * 100)}%`}
      aria-disabled={locked}
      style={{ cursor: locked ? "not-allowed" : dragVol != null ? "grabbing" : "grab", touchAction: "none" }}
      onPointerDown={volDown}
      onPointerMove={volMove}
      onPointerUp={volUp}
      onPointerCancel={volUp}
      onWheel={volWheel}
      onKeyDown={volKey}
    >
      {locked && <title>{S.volumeLockedTip}</title>}
      {/* Bigger invisible hit area so the knob is easy to grab (design brief). */}
      <circle cx={cx} cy={cy} r="46" fill="transparent" />
      {Array.from({ length: 11 }, (_, i) => {
        const a = ((-135 + i * 27 - 90) * Math.PI) / 180;
        return <line key={i} x1={cx + Math.cos(a) * 34} y1={cy + Math.sin(a) * 34} x2={cx + Math.cos(a) * 39} y2={cy + Math.sin(a) * 39} stroke={tickColor} strokeWidth={i % 5 === 0 ? 1.6 : 0.9} pointerEvents="none" />;
      })}
      <circle cx={cx} cy={cy + 3} r="28" fill="#000" fillOpacity=".25" pointerEvents="none" />
      <circle cx={cx} cy={cy} r="28" fill={`url(#${knobGradientId})`} stroke={dragVol != null ? "#9c2f22" : "#7d786f"} strokeWidth={dragVol != null ? 1.6 : 1} pointerEvents="none" />
      <g transform={`rotate(${vAng} ${cx} ${cy})`} pointerEvents="none">
        <line x1={cx} y1={cy} x2={cx} y2={cy - 22} stroke="#9c2f22" strokeWidth="3" strokeLinecap="round" />
      </g>
      <text x={cx} y={cy + 46} textAnchor="middle" fontFamily="'DM Mono', monospace" fontSize="7.5" fill={tickColor} letterSpacing="1.2" pointerEvents="none" aria-hidden>VOLUME</text>
      {/* Value tooltip while dragging (and the live % readout). */}
      {!locked && dragVol != null && (
        <g pointerEvents="none">
          <rect x={cx - 22} y={cy - 60} width="44" height="20" rx="5" fill="#2a2622" />
          <text x={cx} y={cy - 46} textAnchor="middle" fontFamily="'DM Mono', monospace" fontSize="11" fill="#f3ead9">{Math.round(showVol * 100)}%</text>
        </g>
      )}
    </g>
  );
}
