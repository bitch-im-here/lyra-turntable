import { useMemo, useRef } from "react";
import { S } from "../../shared/i18n";
import { clamp } from "../../shared/lib/math";
import { configMagnitudeDb, type EqConfig, type EqFilter, GRAPHIC_FREQS, MAX_BAND_DB } from "./eqDsp";

export const CURVE_W = 720;
export const CURVE_H = 210;
export const F_MIN = 20;
export const F_MAX = 20000;
export const DB_RANGE = MAX_BAND_DB + 3;
export const NODE_COLORS = ["#9c2f22", "#2f6b3a", "#9c6a1e", "#3a6ea5", "#7a4fa0", "#b5661f", "#4a7a7a"];

const logF = (f: number) => Math.log10(Math.max(F_MIN, Math.min(F_MAX, f)));
const xOf = (f: number) => ((logF(f) - logF(F_MIN)) / (logF(F_MAX) - logF(F_MIN))) * (CURVE_W - 44) + 36;
const fOf = (x: number) => Math.pow(10, ((x - 36) / (CURVE_W - 44)) * (logF(F_MAX) - logF(F_MIN)) + logF(F_MIN));
const yOf = (db: number) => CURVE_H / 2 - (db / DB_RANGE) * (CURVE_H / 2 - 10);
const dbOfY = (y: number) => ((CURVE_H / 2 - y) / (CURVE_H / 2 - 10)) * DB_RANGE;

export function EqCurveSvg({
  mode,
  shown,
  filters,
  onFilterChange,
  onFilterAdd,
  onSelectFilter,
}: {
  mode: EqConfig["mode"];
  shown: EqConfig;
  filters: EqFilter[];
  onFilterChange: (index: number, patch: Partial<EqFilter>) => void;
  onFilterAdd: (filter: EqFilter) => void;
  onSelectFilter: (index: number) => void;
}) {
  const curveRef = useRef<SVGSVGElement>(null);

  const curvePath = useMemo(() => {
    const pts: string[] = [];
    const N = 180;
    for (let i = 0; i <= N; i++) {
      const f = Math.pow(10, logF(F_MIN) + (i / N) * (logF(F_MAX) - logF(F_MIN)));
      const db = clamp(configMagnitudeDb(shown, f), -DB_RANGE, DB_RANGE);
      pts.push(`${i === 0 ? "M" : "L"} ${xOf(f).toFixed(1)} ${yOf(db).toFixed(1)}`);
    }
    return pts.join(" ");
  }, [shown]);

  const curveArea = useMemo(
    () => `${curvePath} L ${xOf(F_MAX).toFixed(1)} ${(CURVE_H - 4).toFixed(1)} L ${xOf(F_MIN).toFixed(1)} ${(CURVE_H - 4).toFixed(1)} Z`,
    [curvePath],
  );

  const svgPoint = (e: { clientX: number; clientY: number }) => {
    const svg = curveRef.current!;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    return pt.matrixTransform(svg.getScreenCTM()!.inverse());
  };

  const nodeDrag = (i: number) => (e: React.PointerEvent) => {
    e.stopPropagation();
    onSelectFilter(i);
    (e.target as Element).setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const p = svgPoint(ev);
      onFilterChange(i, {
        freq: Math.round(clamp(fOf(p.x), F_MIN, F_MAX)),
        gainDb: +clamp(dbOfY(p.y), -MAX_BAND_DB, MAX_BAND_DB).toFixed(1),
      });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const addFilterAt = (e: React.MouseEvent) => {
    if (mode !== "parametric") return;
    const p = svgPoint(e);
    onFilterAdd({
      kind: "peak",
      freq: Math.round(clamp(fOf(p.x), F_MIN, F_MAX)),
      gainDb: +clamp(dbOfY(p.y), -MAX_BAND_DB, MAX_BAND_DB).toFixed(1),
      q: 1.0,
      enabled: true,
    });
  };

  return (
    <div className="eq-curve">
      <svg
        ref={curveRef}
        viewBox={`0 0 ${CURVE_W} ${CURVE_H}`}
        width="100%"
        onDoubleClick={addFilterAt}
        aria-label={S.eqCurveAria}
        style={{ cursor: mode === "parametric" ? "crosshair" : "default" }}
      >
        {[MAX_BAND_DB, MAX_BAND_DB / 2, 0, -MAX_BAND_DB / 2, -MAX_BAND_DB].map((db) => (
          <g key={db}>
            <line
              x1="34"
              y1={yOf(db)}
              x2={CURVE_W - 6}
              y2={yOf(db)}
              stroke={db === 0 ? "var(--color-border)" : "var(--color-border-subtle)"}
              strokeWidth={db === 0 ? 1.2 : 1}
              strokeDasharray={db === 0 ? "4 3" : undefined}
            />
            <text x="4" y={yOf(db) + 3} className="eq-gt">{db > 0 ? `+${db}` : db}</text>
          </g>
        ))}
        {[31, 100, 300, 1000, 3000, 10000].map((f) => (
          <text key={f} x={xOf(f)} y={CURVE_H - 2} textAnchor="middle" className="eq-gt">{f >= 1000 ? `${f / 1000}k` : f}</text>
        ))}
        <path d={curveArea} className="eq-cf" />
        <path d={curvePath} fill="none" stroke="var(--color-crimson)" strokeWidth="2.4" />
        {mode === "graphic"
          ? GRAPHIC_FREQS.map((f, i) => (
              <circle key={f} cx={xOf(f)} cy={yOf(clamp(shown.graphicGainsDb[i] ?? 0, -DB_RANGE, DB_RANGE))} r="3.2" fill="var(--color-crimson)" />
            ))
          : filters.map((flt, i) => (
              <g
                key={i}
                onPointerDown={nodeDrag(i)}
                style={{ cursor: "grab" }}
                onWheel={(e) => {
                  e.preventDefault();
                  onFilterChange(i, { q: +clamp(flt.q * (e.deltaY < 0 ? 1.1 : 0.9), 0.1, 12).toFixed(2) });
                }}
              >
                <circle
                  cx={xOf(flt.freq)}
                  cy={yOf(clamp(flt.gainDb, -DB_RANGE, DB_RANGE))}
                  r="10"
                  fill={NODE_COLORS[i % NODE_COLORS.length]}
                  fillOpacity={flt.enabled ? 0.9 : 0.3}
                  stroke="#fff"
                  strokeWidth="1.5"
                />
                <text x={xOf(flt.freq)} y={yOf(clamp(flt.gainDb, -DB_RANGE, DB_RANGE)) + 3.5} textAnchor="middle" className="eq-node-n">
                  {i + 1}
                </text>
              </g>
            ))}
      </svg>
    </div>
  );
}
