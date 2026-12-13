import { useMemo, useRef, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { S } from "./strings";

// Window chrome shown in the docked EQ panel header (matches design-002). Guarded
// + lazy so the browser/e2e/jsdom build (no Tauri) never calls the API at import.
const inTauri = "__TAURI_INTERNALS__" in window;
const withWin = (fn: (w: ReturnType<typeof getCurrentWindow>) => void) => {
  if (!inTauri) return;
  try { fn(getCurrentWindow()); } catch { /* no window in this context */ }
};
import { Dropdown } from "./Dropdown";
import {
  type EqConfig,
  type EqFilter,
  type FilterType,
  GRAPHIC_FREQS,
  MAX_BAND_DB,
  configMagnitudeDb,
  cascadePeakGainDb,
  autoHeadroomDb,
} from "./eq-dsp";
import { BUILTIN_PRESETS, loadCustomPresets, presetById, saveCustomPreset, parseParametricEq, applyAutoEq } from "./eq-presets";

// The Equalizer panel (ADR-018). A full-window overlay over the deck, matching the
// approved design (design-002): bypass, Graphic/Parametric tabs, a live response
// curve, 10 faders (graphic) or a draggable-node filter list (parametric), a preamp
// with an auto-headroom meter, presets, A/B compare and AutoEQ import.
//
// It never computes audio itself: it edits an `EqConfig` and hands it up via
// `onChange`; the engine applies the identical maths (`crates/lyra-eq`) and the deck
// badge tells the honest truth about the processed path.

const CURVE_W = 720;
const CURVE_H = 210;
const F_MIN = 20;
const F_MAX = 20000;
const DB_RANGE = MAX_BAND_DB + 3; // a little headroom above the ±12 fader range

const logF = (f: number) => Math.log10(Math.max(F_MIN, Math.min(F_MAX, f)));
const xOf = (f: number) => ((logF(f) - logF(F_MIN)) / (logF(F_MAX) - logF(F_MIN))) * (CURVE_W - 44) + 36;
const fOf = (x: number) => Math.pow(10, ((x - 36) / (CURVE_W - 44)) * (logF(F_MAX) - logF(F_MIN)) + logF(F_MIN));
const yOf = (db: number) => CURVE_H / 2 - (db / DB_RANGE) * (CURVE_H / 2 - 10);
const dbOfY = (y: number) => ((CURVE_H / 2 - y) / (CURVE_H / 2 - 10)) * DB_RANGE;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const NODE_COLORS = ["#9c2f22", "#2f6b3a", "#9c6a1e", "#3a6ea5", "#7a4fa0", "#b5661f", "#4a7a7a"];

// A new filter lands on the next free spread band (not all on 1000 Hz), so adding
// several filters fans them across the spectrum like the design.
const SPREAD_FREQS = [80, 220, 500, 1200, 3500, 9000, 150];
function nextFilterFreq(filters: { freq: number }[]): number {
  const used = new Set(filters.map((f) => Math.round(f.freq)));
  return SPREAD_FREQS.find((f) => !used.has(f)) ?? 1000;
}

const FILTER_TYPES: { value: FilterType; label: string }[] = [
  { value: "peak", label: "Peak" },
  { value: "lowShelf", label: "Low shelf" },
  { value: "highShelf", label: "High shelf" },
  { value: "lowPass", label: "Low pass" },
  { value: "highPass", label: "High pass" },
];

export function Equalizer({
  config,
  onChange,
  onClose,
  nowPlaying,
  importDialog,
  deck,
  onSettings,
  statusInfo,
}: {
  config: EqConfig;
  onChange: (next: EqConfig) => void;
  onClose: () => void;
  nowPlaying?: string | null;
  // Injected so tests can stub the file dialog; returns the chosen file's text or null.
  importDialog?: () => Promise<string | null>;
  // The shared left deck column (VU + deck + Now playing), shown beside the EQ
  // panel so the EQ screen matches design-002 (deck on the left).
  deck?: ReactNode;
  // Opens Settings from the EQ panel's ⚙ icon (optional).
  onSettings?: () => void;
  // Bottom status strip info (design-002): now-playing summary + format.
  statusInfo?: { title: string | null; artist: string | null; format: string | null };
}) {
  const [pinned, setPinned] = useState(false);
  const [abFlat, setAbFlat] = useState(false); // A/B: temporarily show flat (B)
  const [selFilter, setSelFilter] = useState(0);
  const [autoeqNote, setAutoeqNote] = useState<string | null>(null);
  const [autoeqErr, setAutoeqErr] = useState(false);
  const curveRef = useRef<SVGSVGElement>(null);

  // The config actually shown/heard: A/B "B" shows a flat version (bypass preview).
  const shown: EqConfig = abFlat
    ? { ...config, graphicGainsDb: config.graphicGainsDb.map(() => 0), filters: config.filters.map((f) => ({ ...f, enabled: false })) }
    : config;

  const customPresets = useMemo(() => loadCustomPresets(), [config.preset]);
  const peakGain = useMemo(() => cascadePeakGainDb(shown), [shown]);
  const headroom = useMemo(() => autoHeadroomDb(shown), [shown]);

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
  // Filled area under the curve, down to the plot baseline (design-002 look).
  const curveArea = useMemo(
    () => `${curvePath} L ${xOf(F_MAX).toFixed(1)} ${(CURVE_H - 4).toFixed(1)} L ${xOf(F_MIN).toFixed(1)} ${(CURVE_H - 4).toFixed(1)} Z`,
    [curvePath],
  );

  const set = (patch: Partial<EqConfig>) => onChange({ ...config, ...patch });
  const setGain = (i: number, db: number) => {
    const g = config.graphicGainsDb.slice();
    g[i] = clamp(db, -MAX_BAND_DB, MAX_BAND_DB);
    set({ graphicGainsDb: g, preset: "custom" });
  };
  const setFilter = (i: number, patch: Partial<EqFilter>) => {
    const fs = config.filters.map((f, k) => (k === i ? { ...f, ...patch } : f));
    set({ filters: fs, preset: "custom" });
  };

  // --- fader drag (graphic) ---
  const faderDrag = (i: number) => (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture(e.pointerId);
    const el = (e.currentTarget as HTMLElement);
    const move = (ev: PointerEvent) => {
      const r = el.getBoundingClientRect();
      const t = clamp((ev.clientY - r.top) / r.height, 0, 1); // 0 top = +max
      setGain(i, (0.5 - t) * 2 * MAX_BAND_DB);
    };
    move(e.nativeEvent);
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  // --- node drag (parametric): freq (x) + gain (y); wheel = Q ---
  const svgPoint = (e: { clientX: number; clientY: number }) => {
    const svg = curveRef.current!;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    return pt.matrixTransform(svg.getScreenCTM()!.inverse());
  };
  const nodeDrag = (i: number) => (e: React.PointerEvent) => {
    e.stopPropagation();
    setSelFilter(i);
    (e.target as Element).setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const p = svgPoint(ev);
      setFilter(i, { freq: Math.round(clamp(fOf(p.x), F_MIN, F_MAX)), gainDb: +clamp(dbOfY(p.y), -MAX_BAND_DB, MAX_BAND_DB).toFixed(1) });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const addFilterAt = (e: React.MouseEvent) => {
    if (config.mode !== "parametric") return;
    const p = svgPoint(e);
    const f: EqFilter = { kind: "peak", freq: Math.round(clamp(fOf(p.x), F_MIN, F_MAX)), gainDb: +clamp(dbOfY(p.y), -MAX_BAND_DB, MAX_BAND_DB).toFixed(1), q: 1.0, enabled: true };
    set({ filters: [...config.filters, f], preset: "custom" });
    setSelFilter(config.filters.length);
  };

  const applyPreset = (id: string) => {
    if (id === "saveas") {
      const label = prompt(S.eqSaveAsPrompt);
      if (label && label.trim()) {
        const p = saveCustomPreset(label.trim(), config.graphicGainsDb);
        set({ preset: p.id });
      }
      return;
    }
    const p = presetById(id) ?? customPresets.find((c) => c.id === id);
    if (p) set({ graphicGainsDb: p.gains.slice(), mode: "graphic", preset: p.id });
  };

  const importAutoEq = async () => {
    setAutoeqErr(false);
    setAutoeqNote(null);
    try {
      const text = importDialog ? await importDialog() : null;
      if (!text) return;
      const r = parseParametricEq(text);
      if (!r) {
        setAutoeqErr(true);
        setAutoeqNote(S.eqAutoEqError);
        return;
      }
      onChange(applyAutoEq(config, r));
      setAutoeqNote(`${r.filters.length} ${S.eqAutoEqFilters} · ${S.eqPreamp} ${r.preampDb.toFixed(1)} dB`);
    } catch {
      setAutoeqErr(true);
      setAutoeqNote(S.eqAutoEqError);
    }
  };

  const basePresetOptions = [
    ...BUILTIN_PRESETS.map((p) => ({ value: p.id, label: p.label })),
    ...customPresets.map((p) => ({ value: p.id, label: p.label })),
    { value: "saveas", label: S.eqSaveAs },
  ];
  const isKnown = basePresetOptions.some((o) => o.value === config.preset);
  const presetValue = isKnown ? config.preset : "custom";
  const presetOptions = isKnown ? basePresetOptions : [{ value: "custom", label: S.eqCustom }, ...basePresetOptions];

  return (
    <div className="eq-overlay" role="dialog" aria-modal="true" aria-label={S.eqTitle}>
      {deck && <section className="deck eq-deck" aria-label="Turntable">{deck}</section>}
      <div className="eq-panel">
        <div className="eq-head">
          <div>
            <p className="eq-kicker">{S.eqTitle}</p>
            <h1 className="eq-h1">{config.mode === "parametric" ? S.eqParametricTitle : S.eqTitle}</h1>
            {nowPlaying && <p className="eq-np">{nowPlaying}</p>}
          </div>
          <div className="eq-head-sp" />
          <div className="eq-win">
            <button className="wb" aria-label={S.settingsBtn} title={S.settingsBtn} onClick={() => onSettings?.()}>⚙</button>
            <button className={"wb " + (pinned ? "on" : "")} aria-label="Always on top" aria-pressed={pinned} title="Always on top"
              onClick={() => { withWin((w) => void w.setAlwaysOnTop(!pinned)); setPinned(!pinned); }}>⊤</button>
            <button className="wb" aria-label="Minimize" title="Minimize" onClick={() => withWin((w) => void w.minimize())}>–</button>
            <button className="wb close" aria-label={S.close} title={S.close} onClick={onClose}>×</button>
          </div>
        </div>

        <div className="eq-controls">
          <label className="eq-toggle">
            <input type="checkbox" checked={config.enabled} onChange={(e) => set({ enabled: e.target.checked })} aria-label={S.eqEnable} />
            <span className="eq-switch" aria-hidden />
            <span>{config.enabled ? S.eqOn : S.eqOff}</span>
          </label>
          <span className="eq-hint">{S.eqBypassHint}</span>
          <div className="eq-head-sp" />
          <button
            className="eq-btn"
            onPointerDown={() => setAbFlat(true)}
            onPointerUp={() => setAbFlat(false)}
            onPointerLeave={() => setAbFlat(false)}
            title={S.eqAbHint}
          >
            {S.eqAb}
          </button>
        </div>

        <div className="eq-tabs" role="tablist">
          <button role="tab" aria-selected={config.mode === "graphic"} className={config.mode === "graphic" ? "on" : ""} onClick={() => set({ mode: "graphic" })}>
            {S.eqGraphic}
          </button>
          <button role="tab" aria-selected={config.mode === "parametric"} className={config.mode === "parametric" ? "on" : ""} onClick={() => set({ mode: "parametric" })}>
            {S.eqParametric}
          </button>
        </div>

        {/* response curve */}
        <div className="eq-curve">
          <svg ref={curveRef} viewBox={`0 0 ${CURVE_W} ${CURVE_H}`} width="100%"
            onDoubleClick={addFilterAt} aria-label={S.eqCurveAria} style={{ cursor: config.mode === "parametric" ? "crosshair" : "default" }}>
            {[MAX_BAND_DB, MAX_BAND_DB / 2, 0, -MAX_BAND_DB / 2, -MAX_BAND_DB].map((db) => (
              <g key={db}>
                <line x1="34" y1={yOf(db)} x2={CURVE_W - 6} y2={yOf(db)} stroke={db === 0 ? "#b9ab90" : "#e3d7bd"} strokeWidth={db === 0 ? 1.2 : 1} strokeDasharray={db === 0 ? "4 3" : undefined} />
                <text x="4" y={yOf(db) + 3} className="eq-gt">{db > 0 ? `+${db}` : db}</text>
              </g>
            ))}
            {[31, 100, 300, 1000, 3000, 10000].map((f) => (
              <text key={f} x={xOf(f)} y={CURVE_H - 2} textAnchor="middle" className="eq-gt">{f >= 1000 ? `${f / 1000}k` : f}</text>
            ))}
            <path d={curveArea} className="eq-cf" />
            <path d={curvePath} fill="none" stroke="#9c2f22" strokeWidth="2.4" />
            {config.mode === "graphic"
              ? GRAPHIC_FREQS.map((f, i) => (
                  <circle key={f} cx={xOf(f)} cy={yOf(clamp(shown.graphicGainsDb[i] ?? 0, -DB_RANGE, DB_RANGE))} r="3.2" fill="#9c2f22" />
                ))
              : config.filters.map((flt, i) => (
                  <g key={i} onPointerDown={nodeDrag(i)} style={{ cursor: "grab" }}
                    onWheel={(e) => { e.preventDefault(); setFilter(i, { q: +clamp(flt.q * (e.deltaY < 0 ? 1.1 : 0.9), 0.1, 12).toFixed(2) }); }}>
                    <circle cx={xOf(flt.freq)} cy={yOf(clamp(flt.gainDb, -DB_RANGE, DB_RANGE))} r="10" fill={NODE_COLORS[i % NODE_COLORS.length]} fillOpacity={flt.enabled ? 0.9 : 0.3} stroke="#fff" strokeWidth="1.5" />
                    <text x={xOf(flt.freq)} y={yOf(clamp(flt.gainDb, -DB_RANGE, DB_RANGE)) + 3.5} textAnchor="middle" className="eq-node-n">{i + 1}</text>
                  </g>
                ))}
          </svg>
        </div>

        {config.mode === "graphic" ? (
          <div className="eq-faders">
            {GRAPHIC_FREQS.map((f, i) => {
              const g = config.graphicGainsDb[i] ?? 0;
              const topFrac = (0.5 - g / (2 * MAX_BAND_DB)) * 100;
              return (
                <div className="eq-fader" key={f}>
                  <span className="eq-fv">{g > 0 ? `+${g.toFixed(1)}` : g.toFixed(1)}</span>
                  <div className="eq-track"
                    role="slider" tabIndex={0} aria-label={`${f} Hz`} aria-valuenow={Math.round(g)} aria-valuemin={-MAX_BAND_DB} aria-valuemax={MAX_BAND_DB}
                    onPointerDown={faderDrag(i)}
                    onKeyDown={(e) => { if (e.key === "ArrowUp") setGain(i, g + 0.5); if (e.key === "ArrowDown") setGain(i, g - 0.5); }}>
                    <span className="eq-knob" style={{ top: `${topFrac}%` }} />
                  </div>
                  <span className="eq-fl">{f >= 1000 ? `${f / 1000}k` : f}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="eq-param">
            <div className="eq-filters">
              <table>
                <colgroup>
                  <col className="c-num" /><col className="c-type" /><col className="c-n" /><col className="c-n" /><col className="c-n" /><col className="c-on" /><col className="c-del" />
                </colgroup>
                <thead><tr><th>#</th><th>{S.eqType}</th><th>{S.eqFreq}</th><th>{S.eqGain}</th><th>Q</th><th>{S.eqOnCol}</th><th /></tr></thead>
                <tbody>
                  {config.filters.map((flt, i) => (
                    <tr key={i} className={i === selFilter ? "sel" : ""} onClick={() => setSelFilter(i)}>
                      <td><span className="eq-nn" style={{ background: NODE_COLORS[i % NODE_COLORS.length] }}>{i + 1}</span></td>
                      <td>
                        <Dropdown<FilterType> value={flt.kind} options={FILTER_TYPES} onChange={(v) => setFilter(i, { kind: v })} ariaLabel={`${S.eqType} ${i + 1}`} />
                      </td>
                      <td><input className="eq-num" type="number" value={Math.round(flt.freq)} min={20} max={20000} onChange={(e) => setFilter(i, { freq: +e.target.value })} aria-label={`${S.eqFreq} ${i + 1}`} /></td>
                      <td><input className="eq-num" type="number" step="0.5" value={flt.gainDb} onChange={(e) => setFilter(i, { gainDb: +e.target.value })} aria-label={`${S.eqGain} ${i + 1}`} /></td>
                      <td><input className="eq-num" type="number" step="0.1" value={flt.q} min={0.1} max={12} onChange={(e) => setFilter(i, { q: +e.target.value })} aria-label={`Q ${i + 1}`} /></td>
                      <td><button type="button" className={"eq-on-dot" + (flt.enabled ? " on" : "")}
                        style={{ borderColor: NODE_COLORS[i % NODE_COLORS.length], background: flt.enabled ? NODE_COLORS[i % NODE_COLORS.length] : "transparent" }}
                        aria-label={`${S.eqOnCol} ${i + 1}`} aria-pressed={flt.enabled}
                        onClick={(e) => { e.stopPropagation(); setFilter(i, { enabled: !flt.enabled }); }} /></td>
                      <td><button className="eq-del" aria-label={`${S.eqRemoveFilter} ${i + 1}`} onClick={(e) => { e.stopPropagation(); set({ filters: config.filters.filter((_, k) => k !== i), preset: "custom" }); }}>×</button></td>
                    </tr>
                  ))}
                  {config.filters.length === 0 && <tr><td colSpan={7} className="eq-empty">{S.eqNoFilters}</td></tr>}
                </tbody>
              </table>
              <button className="eq-btn" onClick={() => { set({ filters: [...config.filters, { kind: "peak", freq: nextFilterFreq(config.filters), gainDb: 0, q: 1, enabled: true }], preset: "custom" }); setSelFilter(config.filters.length); }}>＋ {S.eqAddFilter}</button>
            </div>
            <div className="eq-autoeq">
              <h3>{S.eqAutoEqTitle}</h3>
              <button className="eq-btn" onClick={importAutoEq}>{S.eqImportAutoEq}</button>
              <p className="eq-hint">{S.eqAutoEqHint}</p>
              {autoeqNote && <div className={"eq-autoeq-note" + (autoeqErr ? " err" : "")}>{autoeqNote}</div>}
            </div>
          </div>
        )}

        {/* preamp + presets */}
        <div className="eq-foot">
          <div className="eq-preamp">
            <p className="eq-label">{S.eqPreamp}</p>
            <input type="range" min={-12} max={12} step={0.5} value={config.preampDb} onChange={(e) => set({ preampDb: +e.target.value })} aria-label={S.eqPreamp} />
            <div className="eq-headroom">
              <span>{S.eqAutoHeadroom}</span>
              <label className="eq-hr-toggle"><input type="checkbox" checked={config.autoHeadroom} onChange={(e) => set({ autoHeadroom: e.target.checked })} aria-label={S.eqAutoHeadroom} /></label>
              <span className="eq-hr-val">
                {headroom < 0 ? `${headroom.toFixed(1)} dB · ${S.eqNoClip}` : peakGain > 0 ? `${S.eqPeak} +${peakGain.toFixed(1)} dB` : S.eqNoBoost}
              </span>
            </div>
          </div>
          <div className="eq-preset">
            <p className="eq-label">{S.eqPreset}</p>
            <Dropdown value={presetValue} options={presetOptions} onChange={applyPreset} ariaLabel={S.eqPreset} />
          </div>
        </div>
      </div>

      {/* Full-width status strip (design-002): now playing + EQ state chips. */}
      {deck && (
        <div className="eq-statusstrip">
          <span className="dot" style={{ background: config.enabled ? "#9c6a1e" : "#2f6b3a" }} />
          <span className="eq-status-now">
            {statusInfo?.title ? (
              <>Now playing — {[statusInfo.artist, statusInfo.title].filter(Boolean).join(" · ")}{statusInfo.format ? ` · ${statusInfo.format}` : ""}</>
            ) : (
              <>Nothing playing</>
            )}
          </span>
          <span className="sp" />
          <span className="chip">{config.enabled ? `Processed · EQ ${config.mode === "parametric" ? "Parametric" : "Graphic"}` : "Idle · EQ bypassed — bit-perfect"}</span>
          {config.enabled && headroom < 0 && <span className="chip">{`Auto headroom ${headroom.toFixed(1)} dB`}</span>}
        </div>
      )}
    </div>
  );
}
