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
import { invoke } from "@tauri-apps/api/core";

export type CrossfeedSettings = {
  enabled: boolean;
  preset: "natural" | "classic" | "strong" | "custom";
  cutFreqHz: number;
  feedDb: number;
};

export const defaultCrossfeed: CrossfeedSettings = {
  enabled: false,
  preset: "natural",
  cutFreqHz: 700,
  feedDb: -4,
};

// Preset parameters (match lyra_core::CrossfeedConfig::effective_params + design table).
const PRESETS: { id: CrossfeedSettings["preset"]; label: string; cut: number; feed: number; character: string }[] = [
  { id: "natural", label: "Natural", cut: 700, feed: -4, character: "Gentle — relaxes hard-panned stereo, closest to speakers" },
  { id: "classic", label: "Classic", cut: 650, feed: -3, character: "Chu Moy style — stronger centre, warmer" },
  { id: "strong", label: "Strong", cut: 500, feed: -2, character: "Narrow image for aggressive panning / old mixes" },
  { id: "custom", label: "Custom", cut: 700, feed: -4, character: "Your own cut + feed level (faders above)" },
];

const CUT_MIN = 300, CUT_MAX = 1200;
const FEED_MIN = -8, FEED_MAX = 0;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Guess the output kind from its name, for the per-output list labels. */
export function deviceKind(name: string): "headphones" | "speakers" | "virtual" {
  const n = name.toLowerCase();
  if (/cable|vb-?audio|virtual|voicemeeter|loopback/.test(n)) return "virtual";
  if (/speaker|monitor|display|hdmi|tv/.test(n)) return "speakers";
  return "headphones";
}

type DeviceDto = { id: string; name: string; isDefault: boolean };

type Io = {
  get: (deviceId: string) => Promise<CrossfeedSettings>;
  set: (deviceId: string, cf: CrossfeedSettings) => Promise<void>;
  devices: () => Promise<DeviceDto[]>;
};

const defaultIo: Io = {
  get: (deviceId) => invoke<CrossfeedSettings>("crossfeed_get", { deviceId: deviceId || null }).catch(() => ({ ...defaultCrossfeed })),
  set: (deviceId, crossfeed) => invoke<void>("crossfeed_set", { deviceId: deviceId || null, crossfeed }).then(() => undefined).catch(() => undefined),
  devices: () => invoke<DeviceDto[]>("devices").catch(() => []),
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
  const [outputs, setOutputs] = useState<{ dev: DeviceDto; enabled: boolean }[]>([]);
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
  const curve = useMemo(() => crossChannelPath(params.cut, params.feed), [params.cut, params.feed]);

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
          <svg className="cf-response" viewBox="0 0 320 150" width="100%" aria-label="Cross-channel response curve">
            <line x1="30" y1="24" x2="312" y2="24" className="cf-grid-l" />
            <line x1="30" y1="75" x2="312" y2="75" className="cf-grid-l" />
            <line x1="30" y1="126" x2="312" y2="126" className="cf-grid-l" />
            <text x="24" y="28" className="cf-ax">0</text>
            <text x="20" y="79" className="cf-ax">−6</text>
            <text x="16" y="130" className="cf-ax">−12</text>
            <line x1={curve.cutX} y1="18" x2={curve.cutX} y2="132" className="cf-cut-l" />
            <text x={curve.cutX} y="146" textAnchor="middle" className="cf-ax">{Math.round(params.cut)} Hz</text>
            <path d={curve.d} className="cf-response-line" fill="none" />
          </svg>
        </div>
      </div>

      {/* what each preset does */}
      <div className="cf-card cf-table">
        <p className="cf-card-h">What each preset does</p>
        <table className="cf-preset-t">
          <thead>
            <tr><th>Preset</th><th>Cut freq</th><th>Feed level</th><th>Character</th></tr>
          </thead>
          <tbody>
            {PRESETS.map((p) => {
              const isActive = cf.preset === p.id;
              const cut = p.id === "custom" ? cf.cutFreqHz : p.cut;
              const feed = p.id === "custom" ? cf.feedDb : p.feed;
              return (
                <tr key={p.id} className={isActive ? "active" : ""}>
                  <td>{p.label}{isActive && cf.enabled && <span className="cf-active-tag"> ▸ active</span>}</td>
                  <td>{Math.round(cut)} Hz</td>
                  <td>{feed} dB</td>
                  <td>{p.character}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="hint">Dragging a fader switches the preset to Custom. Off restores a bit-perfect signal.</p>
      </div>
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

// Top-down head (design-004): near-ear DIRECT feed (red, solid) + far-ear CROSS feed
// (amber, dashed, curved under the chin — delayed + low-passed). L/R source boxes on the
// sides, arrowheads on every path. The cross paths brighten when crossfeed is on.
function HeadDiagram({ on }: { on: boolean }) {
  return (
    <svg className={"cf-head" + (on ? " on" : "")} viewBox="0 0 320 170" width="100%" aria-hidden
      preserveAspectRatio="xMidYMid meet">
      <defs>
        <marker id="cf-ah-red" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0 0 L10 5 L0 10 z" className="cf-ah-red" />
        </marker>
        <marker id="cf-ah-amber" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0 0 L10 5 L0 10 z" className="cf-ah-amber" />
        </marker>
      </defs>
      {/* head + ears */}
      <ellipse cx="160" cy="80" rx="58" ry="64" className="cf-head-shape" />
      <ellipse cx="104" cy="88" rx="11" ry="20" className="cf-ear" />
      <ellipse cx="216" cy="88" rx="11" ry="20" className="cf-ear" />
      {/* nose (orientation) */}
      <path d="M160 16 l-7 12 h14 z" className="cf-nose" />
      {/* L / R source boxes */}
      <rect x="20" y="70" width="40" height="32" rx="7" className="cf-chan" />
      <text x="40" y="91" textAnchor="middle" className="cf-chan-t">L</text>
      <rect x="260" y="70" width="40" height="32" rx="7" className="cf-chan" />
      <text x="280" y="91" textAnchor="middle" className="cf-chan-t">R</text>
      {/* direct (near-ear) paths — solid red, straight */}
      <path d="M60 84 L92 88" className="cf-direct" markerEnd="url(#cf-ah-red)" fill="none" />
      <path d="M260 84 L228 88" className="cf-direct" markerEnd="url(#cf-ah-red)" fill="none" />
      {/* cross (far-ear) paths — dashed amber, curved under the chin */}
      <path d="M60 94 Q160 176 206 94" className="cf-cross" markerEnd="url(#cf-ah-amber)" fill="none" />
      <path d="M260 94 Q160 176 114 94" className="cf-cross" markerEnd="url(#cf-ah-amber)" fill="none" />
    </svg>
  );
}

// Build the cross-channel response path (0..-12 dB over 300px wide, log-ish x).
function crossChannelPath(cutHz: number, feedDb: number): { d: string; cutX: number } {
  const X0 = 30, X1 = 312, W = X1 - X0;
  const fMin = 100, fMax = 20000;
  const lx = (f: number) => X0 + ((Math.log10(f) - Math.log10(fMin)) / (Math.log10(fMax) - Math.log10(fMin))) * W;
  const y = (db: number) => 24 + (-db / 12) * 102; // 0 dB at y=24, -12 at y=126
  const floor = Math.max(-12, feedDb - 6); // the low-passed far-ear settles below the feed level
  const pts: string[] = [];
  const N = 60;
  for (let i = 0; i <= N; i++) {
    const f = Math.pow(10, Math.log10(fMin) + (i / N) * (Math.log10(fMax) - Math.log10(fMin)));
    // First-order low-pass magnitude (dB) past the cut frequency; flat before it. The
    // curve stays near a small headroom reference up to the cut, then rolls to the floor.
    const lp = -10 * Math.log10(1 + (f / cutHz) * (f / cutHz));
    const shown = f <= cutHz ? -1.5 : Math.max(floor, -1.5 + lp);
    pts.push(`${i === 0 ? "M" : "L"} ${lx(f).toFixed(1)} ${y(shown).toFixed(1)}`);
  }
  return { d: pts.join(" "), cutX: +lx(cutHz).toFixed(1) };
}
