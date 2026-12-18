// Crossfeed panel (design-004 Crossfeed, ADR-020). Headphone crossfeed inside the
// DSP area: an ON toggle (off ⇒ back to bit-perfect, badge green), Bauer/Chu-Moy
// presets Natural / Classic / Strong / Custom, Cut frequency + Feed level faders, a
// top-down head diagram (near-ear direct, far-ear delayed + low-passed), a
// cross-channel response curve, a per-output on/off list (headphones on, speakers
// off) and a "what each preset does" table.
//
// Crossfeed is a per-output setting (ADR-020): the value is keyed by endpoint id and
// shares the per-device store with DSD delivery. Editing commits via `crossfeed_set`,
// which persists the per-device value AND pushes it to the running engine live, so
// the deck badge and the signal path update without a restart. It never computes
// audio itself — the engine owns the DSP; this panel only edits the config.

import { useEffect, useMemo, useRef, useState } from "react";
import { invokeTauri, type DeviceDto } from "../../shared/api/tauri";
import { clamp } from "../../shared/lib/math";
import {
  CROSSFEED_PRESETS as PRESETS,
  CrossfeedResponseSvg,
  HeadDiagram,
  PresetComparisonTable,
  type CrossfeedSettings,
} from "./CrossfeedDiagrams";

export type { CrossfeedSettings };

export const defaultCrossfeed: CrossfeedSettings = {
  enabled: false,
  preset: "natural",
  cutFreqHz: 700,
  feedDb: -4,
};

const CUT_MIN = 300, CUT_MAX = 1200;
const FEED_MIN = -8, FEED_MAX = 0;

/** Guess the output kind from its name, for the per-output list labels. */
export function deviceKind(name: string): "headphones" | "speakers" | "virtual" {
  const n = name.toLowerCase();
  if (/cable|vb-?audio|virtual|voicemeeter|loopback/.test(n)) return "virtual";
  if (/speaker|monitor|display|hdmi|tv/.test(n)) return "speakers";
  return "headphones";
}

type CrossfeedDevice = Pick<DeviceDto, "id" | "name" | "isDefault">;

type Io = {
  get: (deviceId: string) => Promise<CrossfeedSettings>;
  set: (deviceId: string, cf: CrossfeedSettings) => Promise<void>;
  devices: () => Promise<CrossfeedDevice[]>;
};

const defaultIo: Io = {
  get: (deviceId) => invokeTauri<CrossfeedSettings>("crossfeed_get", { deviceId: deviceId || null }).catch(() => ({ ...defaultCrossfeed })),
  set: (deviceId, crossfeed) => invokeTauri<void>("crossfeed_set", { deviceId: deviceId || null, crossfeed }).then(() => undefined).catch(() => undefined),
  devices: () => invokeTauri<DeviceDto[]>("devices").catch(() => []),
};

export function Crossfeed({
  deviceId,
  deviceName,
  onEnabledChange,
  io,
}: {
  /** The active output device id ("" = system default) the panel edits. */
  deviceId: string;
  deviceName: string;
  /** Report the on/off state up so the menu dot + deck badge follow (live). */
  onEnabledChange?: (enabled: boolean) => void;
  io?: Io;
}) {
  const ioRef = io ?? defaultIo;
  const [cf, setCf] = useState<CrossfeedSettings>(defaultCrossfeed);
  const [abOff, setAbOff] = useState(false); // A/B: temporarily preview the bit-perfect (off) signal
  const [outputs, setOutputs] = useState<{ dev: CrossfeedDevice; enabled: boolean }[]>([]);
  const lastEnabled = useRef<boolean | null>(null);
  // Guards the async initial load from clobbering a user edit that landed first.
  const touched = useRef(false);

  // Load this device's crossfeed on mount / device change.
  useEffect(() => {
    let alive = true;
    touched.current = false;
    void ioRef.get(deviceId).then((s) => { if (alive && !touched.current) setCf({ ...defaultCrossfeed, ...s }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId]);

  // Load the per-output list (each device + whether crossfeed is on for it).
  useEffect(() => {
    let alive = true;
    void (async () => {
      const devs = await ioRef.devices();
      const rows = await Promise.all(
        devs.map(async (dev) => ({ dev, enabled: (await ioRef.get(dev.id)).enabled })),
      );
      if (alive) setOutputs(rows);
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId, cf.enabled]);

  // Report the enabled state up (only on real changes) so the menu dot + badge follow.
  useEffect(() => {
    if (lastEnabled.current !== cf.enabled) {
      lastEnabled.current = cf.enabled;
      onEnabledChange?.(cf.enabled);
    }
  }, [cf.enabled, onEnabledChange]);

  // Commit a change: update the UI at once and persist + live-apply via crossfeed_set.
  const commit = (next: CrossfeedSettings) => {
    touched.current = true;
    setCf(next);
    void ioRef.set(deviceId, next);
  };

  const params = cf.preset === "custom"
    ? { cut: cf.cutFreqHz, feed: cf.feedDb }
    : (() => { const p = PRESETS.find((x) => x.id === cf.preset)!; return { cut: p.cut, feed: p.feed }; })();

  const setPreset = (id: CrossfeedSettings["preset"]) => {
    if (id === "custom") { commit({ ...cf, preset: "custom", cutFreqHz: params.cut, feedDb: params.feed }); return; }
    const p = PRESETS.find((x) => x.id === id)!;
    commit({ ...cf, preset: id, cutFreqHz: p.cut, feedDb: p.feed });
  };
  // Dragging a fader switches the preset to Custom (design).
  const setCut = (hz: number) => commit({ ...cf, preset: "custom", cutFreqHz: Math.round(clamp(hz, CUT_MIN, CUT_MAX)) });
  const setFeed = (db: number) => commit({ ...cf, preset: "custom", feedDb: +clamp(db, FEED_MIN, FEED_MAX).toFixed(1) });

  const shownOn = cf.enabled && !abOff;
  const speakerWarn = cf.enabled && deviceKind(deviceName) === "speakers";

  // Cross-channel response curve: flat up to the cut frequency, then a low-pass roll
  // toward the feed floor (left → right ear). Illustrative, matches the design shape.
  const cutDelta = useMemo(() => params.cut - PRESETS[0].cut, [params.cut]);
  void cutDelta;

  return (
    <section className="featpanel cf-panel" aria-label="Crossfeed">
      <header className="featpanel-head">
        <p className="kicker">Headphone stage</p>
        <h1 className="featpanel-title">Crossfeed</h1>
      </header>

      {/* top controls: toggle + badge + A/B + headphones-only */}
      <div className="cf-top">
        <label className="cf-toggle">
          <input type="checkbox" checked={cf.enabled} onChange={(e) => commit({ ...cf, enabled: e.target.checked })} aria-label="Crossfeed on" />
          <span className="cf-switch" aria-hidden />
          <span className="cf-toggle-txt">{cf.enabled ? "Crossfeed ON" : "Crossfeed OFF"}</span>
        </label>
        <span className={"cf-statechip " + (shownOn ? "proc" : "ok")}>
          {shownOn ? "not bit-perfect · 32-bit float" : "bit-perfect · off"}
        </span>
        <span className="cf-sp" />
        <button
          type="button"
          className="eq-btn cf-ab"
          onPointerDown={() => setAbOff(true)}
          onPointerUp={() => setAbOff(false)}
          onPointerLeave={() => setAbOff(false)}
          disabled={!cf.enabled}
          title="Hold to hear the signal with crossfeed off (A/B)"
        >
          A / B · crossfeed off ↔ on
        </button>
        <span className="cf-forhp">For headphones only</span>
      </div>

      {speakerWarn && (
        <div className="cf-warn" role="status">
          Crossfeed is a headphone tool — <b>{deviceName}</b> looks like speakers. Consider turning it off for this output.
        </div>
      )}

      {/* preset tabs */}
      <div className="cf-presets" role="tablist" aria-label="Crossfeed preset">
        {PRESETS.map((p) => (
          <button
            key={p.id}
            role="tab"
            aria-selected={cf.preset === p.id}
            className={"cf-preset" + (cf.preset === p.id ? " on" : "")}
            onClick={() => setPreset(p.id)}
          >
            {p.label}
          </button>
        ))}
        <span className="cf-presets-note">Bauer / Chu Moy presets · widen or narrow the image</span>
      </div>

      <div className="cf-grid">
        {/* signal routing + per output */}
        <div className="cf-card cf-routing">
          <p className="cf-card-h">Signal routing</p>
          <HeadDiagram on={shownOn} />
          <p className="cf-routing-cap">cross feed · delayed + low-passed</p>

          <p className="cf-card-h cf-card-h2">Crossfeed per output</p>
          <ul className="cf-outputs">
            {outputs.length === 0 && <li className="cf-output cf-output-empty">No output devices listed.</li>}
            {outputs.map(({ dev, enabled }) => {
              const kind = deviceKind(dev.name);
              return (
                <li key={dev.id} className="cf-output">
                  <span className="cf-output-name" title={dev.name}>{dev.name}</span>
                  <span className="cf-output-kind">· {kind}</span>
                  <button
                    type="button"
                    className={"cf-output-toggle" + (enabled ? " on" : "")}
                    aria-pressed={enabled}
                    aria-label={`Crossfeed for ${dev.name}`}
                    disabled={kind === "virtual"}
                    onClick={async () => {
                      const cur = await ioRef.get(dev.id);
                      const next = { ...cur, enabled: !cur.enabled };
                      await ioRef.set(dev.id, next);
                      setOutputs((rows) => rows.map((r) => (r.dev.id === dev.id ? { ...r, enabled: next.enabled } : r)));
                      if (dev.id === deviceId) setCf(next);
                    }}
                  >
                    {kind === "virtual" ? "n/a" : enabled ? "on" : "off"}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        {/* controls + response */}
        <div className="cf-card cf-controls">
          <p className="cf-card-h">Controls</p>
          <div className="cf-faders">
            <Fader
              label="Cut frequency" value={params.cut} unit="Hz"
              min={CUT_MIN} max={CUT_MAX} step={10}
              onChange={setCut}
            />
            <Fader
              label="Feed level" value={params.feed} unit="dB" decimals={1}
              min={FEED_MIN} max={FEED_MAX} step={0.5}
              onChange={setFeed}
            />
          </div>

          <p className="cf-card-h cf-card-h2">Cross-channel response <span className="cf-card-h-note">left → right ear</span></p>
          <CrossfeedResponseSvg cutHz={params.cut} feedDb={params.feed} />
        </div>
      </div>

      <PresetComparisonTable cf={cf} />
    </section>
  );
}

// A labelled horizontal slider that reads its value (design "Cut frequency … 700 Hz").
function Fader({
  label, value, unit, min, max, step, decimals = 0, onChange,
}: {
  label: string; value: number; unit: string; min: number; max: number; step: number; decimals?: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="cf-fader">
      <div className="cf-fader-top">
        <span className="cf-fader-lab">{label}</span>
        <span className="cf-fader-val">{value.toFixed(decimals)} {unit}</span>
      </div>
      <input
        type="range" min={min} max={max} step={step} value={value}
        onChange={(e) => onChange(+e.target.value)}
        aria-label={label}
      />
    </div>
  );
}
