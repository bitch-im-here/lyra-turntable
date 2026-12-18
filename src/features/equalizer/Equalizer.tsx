import { useMemo, useState, type ReactNode } from "react";
import { S } from "../../shared/i18n";
import { Dropdown, SignalBadge } from "../../shared/ui";
import { clamp } from "../../shared/lib/math";
import {
  type EqConfig,
  type EqFilter,
  type FilterType,
  GRAPHIC_FREQS,
  MAX_BAND_DB,
  cascadePeakGainDb,
  autoHeadroomDb,
} from "./eqDsp";
import { BUILTIN_PRESETS, loadCustomPresets, presetById, saveCustomPreset, parseParametricEq, applyAutoEq } from "./eqPresets";
import { EqCurveSvg, NODE_COLORS } from "./EqCurveSvg";

// The Equalizer panel (ADR-018). A full-window overlay over the deck, matching the
// approved design (design-002): bypass, Graphic/Parametric tabs, a live response
// curve, 10 faders (graphic) or a draggable-node filter list (parametric), a preamp
// with an auto-headroom meter, presets, A/B compare and AutoEQ import.
//
// It never computes audio itself: it edits an `EqConfig` and hands it up via
// `onChange`; the engine applies the identical maths (`crates/lyra-eq`) and the deck
// badge tells the honest truth about the processed path.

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
  nowPlaying,
  importDialog,
  deck,
  statusInfo,
  onCollapse,
}: {
  config: EqConfig;
  onChange: (next: EqConfig) => void;
  nowPlaying?: string | null;
  importDialog?: () => Promise<string | null>;
  deck?: ReactNode;
  statusInfo?: { title: string | null; artist: string | null; format: string | null };
  onCollapse?: () => void;
}) {
  const [abFlat, setAbFlat] = useState(false);
  const [selFilter, setSelFilter] = useState(0);
  const [autoeqNote, setAutoeqNote] = useState<string | null>(null);
  const [autoeqErr, setAutoeqErr] = useState(false);

  const shown: EqConfig = abFlat
    ? { ...config, graphicGainsDb: config.graphicGainsDb.map(() => 0), filters: config.filters.map((f) => ({ ...f, enabled: false })) }
    : config;

  const customPresets = useMemo(() => loadCustomPresets(), [config.preset]);
  const peakGain = useMemo(() => cascadePeakGainDb(shown), [shown]);
  const headroom = useMemo(() => autoHeadroomDb(shown), [shown]);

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

  const faderDrag = (i: number) => (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture(e.pointerId);
    const el = e.currentTarget as HTMLElement;
    const move = (ev: PointerEvent) => {
      const r = el.getBoundingClientRect();
      const t = clamp((ev.clientY - r.top) / r.height, 0, 1);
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
    <div className={"eq-overlay" + (onCollapse && deck ? " has-drawer" : "")} role="dialog" aria-label={S.eqTitle}>
      {deck && <section className="deck eq-deck" aria-label="Turntable">{deck}</section>}
      {onCollapse && deck && (
        <button
          type="button"
          className="drawer eq-drawer"
          onClick={onCollapse}
          aria-expanded={true}
          aria-label="Hide equalizer"
          title="Hide equalizer"
        >
          <span aria-hidden>‹</span>
        </button>
      )}
      <div className="eq-panel">
        <div className="eq-head">
          <div>
            <p className="eq-kicker">{S.eqTitle}</p>
            <h1 className="eq-h1">{config.mode === "parametric" ? S.eqParametricTitle : S.eqTitle}</h1>
            {nowPlaying && <p className="eq-np">{nowPlaying}</p>}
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

        <EqCurveSvg
          mode={config.mode}
          shown={shown}
          filters={config.filters}
          onFilterChange={setFilter}
          onFilterAdd={(flt) => {
            set({ filters: [...config.filters, flt], preset: "custom" });
            setSelFilter(config.filters.length);
          }}
          onSelectFilter={setSelFilter}
        />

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
          <SignalBadge
            state={config.enabled ? "processed" : "bitPerfect"}
            label={config.enabled ? `Processed · EQ ${config.mode === "parametric" ? "Parametric" : "Graphic"}` : "Idle · EQ bypassed — bit-perfect"}
          />
          {config.enabled && headroom < 0 && <span className="chip">{`Auto headroom ${headroom.toFixed(1)} dB`}</span>}
        </div>
      )}
    </div>
  );
}
