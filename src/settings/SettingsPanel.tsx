// Settings as a right-side feature panel (menu-001, resolves BACKLOG U4): replaces
// the old modal. Audio/engine settings are pending until Apply (R14) — an unsaved
// badge shows when the draft differs from what's saved, Apply is disabled when
// nothing changed, Apply persists via `settings_set` and confirms with a toast, and
// Reset reverts the draft. Leaving with unsaved changes is guarded by App.
//
// Appearance (menu style + chart styles) is a separate, apply-instantly section
// (design-005 "switching styles is instant"): it persists to localStorage and
// previews live, so it is not part of the Apply batch.

import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { S } from "../strings";
import { Dropdown } from "../Dropdown";
import { DsdDelivery, type DsdPref, defaultPref } from "../DsdDelivery";
import type { Appearance, TrackChart, LibChart } from "../appearance";
import type { PlayerPrefs, PlayerStyle, CassetteColour, MeterStyle } from "../player";

type Backend = "foobar" | "native";
type Mode = "exclusive" | "shared";
type DsdMode = "auto" | "dop" | "native" | "pcm";

type AppSettings = {
  backend: Backend;
  deviceId: string;
  deviceName: string;
  mode: Mode;
  dsdMode: DsdMode;
  dsdDevices: Record<string, DsdPref>;
  vuMeters: boolean;
  // ui-007 — player skin (part of the Apply batch, persisted in settings.json).
  playerStyle: PlayerStyle;
  cassetteColour: CassetteColour;
  meterStyle: MeterStyle;
};

type FormatDto = { rate: number; format: string; validBits: number };
type DeviceDto = {
  id: string;
  name: string;
  isDefault: boolean;
  exclusiveFormats: FormatDto[];
  dopCapable: boolean;
  nativeDsdRates: string[];
};

const inTauri = "__TAURI_INTERNALS__" in window;
const KEY = "tt.settings";
const DEFAULTS: AppSettings = { backend: "native", deviceId: "", deviceName: "", mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true, playerStyle: "turntable", cassetteColour: "orange", meterStyle: "vu" };

function loadLocal(): AppSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const s = JSON.parse(raw);
      return { ...DEFAULTS, ...s, mode: s.mode === "shared" ? "shared" : "exclusive" };
    }
  } catch {
    /* storage unavailable */
  }
  return { ...DEFAULTS };
}

function maxRateKHz(d: DeviceDto): number | null {
  if (!d.exclusiveFormats.length) return null;
  return Math.max(...d.exclusiveFormats.map((f) => f.rate)) / 1000;
}

export function SettingsPanel({
  onBackendChange,
  onVuChange,
  onPlayerChange,
  onOpenEq,
  onToast,
  onDirty,
  onOutputApply,
  openDeviceName,
  appearance,
  onAppearanceChange,
}: {
  onBackendChange?: (b: Backend) => void;
  onVuChange?: (on: boolean) => void;
  /** Applied player skin changed (style / colour / meters) — ui-007. */
  onPlayerChange?: (p: PlayerPrefs) => void;
  onOpenEq?: () => void;
  onToast?: (msg: string) => void;
  /** Report the unsaved-changes state up so App can guard navigation away. */
  onDirty?: (dirty: boolean) => void;
  /** Applied output config changed (device/mode/DSD) — re-open the stream now (A1). */
  onOutputApply?: (cfg: { backend: Backend; deviceId: string; deviceName: string; mode: Mode; dsdMode: DsdMode }) => void;
  /** The endpoint the engine is ACTUALLY playing on, for the honest "Playing on …" line (A1). */
  openDeviceName?: string | null;
  appearance: Appearance;
  onAppearanceChange: (patch: Partial<Appearance>) => void;
}) {
  const [saved, setSaved] = useState<AppSettings>(DEFAULTS);
  const [draft, setDraft] = useState<AppSettings>(DEFAULTS);
  const [devices, setDevices] = useState<DeviceDto[]>([]);

  // Load current settings + devices on open into both saved and draft.
  useEffect(() => {
    let alive = true;
    (async () => {
      if (inTauri) {
        try {
          const cur = await invoke<AppSettings>("settings_get");
          if (alive) {
            const s = { ...DEFAULTS, ...cur };
            setSaved(s);
            setDraft(s);
          }
        } catch {
          if (alive) {
            const s = loadLocal();
            setSaved(s);
            setDraft(s);
          }
        }
        try {
          const ds = await invoke<DeviceDto[]>("devices");
          if (alive) setDevices(ds);
        } catch {
          /* no engine / no audio */
        }
      } else {
        const s = loadLocal();
        setSaved(s);
        setDraft(s);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved]);
  const lastDirty = useRef<boolean>(false);
  useEffect(() => {
    if (lastDirty.current !== dirty) {
      lastDirty.current = dirty;
      onDirty?.(dirty);
    }
  }, [dirty, onDirty]);
  // Make sure App's guard is cleared when the panel unmounts.
  useEffect(() => () => onDirty?.(false), [onDirty]);

  // Pending edit: update the draft only.
  const edit = (patch: Partial<AppSettings>) => setDraft((d) => ({ ...d, ...patch }));

  const apply = async () => {
    // Did the OUTPUT config change (device / mode / DSD mode)? If so the running
    // stream must re-open on the new endpoint right away (A1) — saving alone kept the
    // sound on the device the engine opened at start. Compare against the previously
    // saved values before we overwrite them.
    const outputChanged =
      draft.deviceId !== saved.deviceId || draft.mode !== saved.mode || draft.dsdMode !== saved.dsdMode ||
      draft.dsdDevices[draft.deviceId] !== saved.dsdDevices[saved.deviceId];
    const settings = {
      backend: draft.backend !== saved.backend ? draft.backend : undefined,
      deviceId: draft.deviceId !== saved.deviceId ? draft.deviceId : undefined,
      deviceName: draft.deviceName !== saved.deviceName ? draft.deviceName : undefined,
      mode: draft.mode !== saved.mode ? draft.mode : undefined,
      dsdMode: draft.dsdMode !== saved.dsdMode ? draft.dsdMode : undefined,
      vuMeters: draft.vuMeters !== saved.vuMeters ? draft.vuMeters : undefined,
      playerStyle: draft.playerStyle !== saved.playerStyle ? draft.playerStyle : undefined,
      cassetteColour: draft.cassetteColour !== saved.cassetteColour ? draft.cassetteColour : undefined,
      meterStyle: draft.meterStyle !== saved.meterStyle ? draft.meterStyle : undefined,
      dsdDevices: Object.fromEntries(Object.entries(draft.dsdDevices)
        .filter(([id, pref]) => pref !== saved.dsdDevices[id])),
    };
    let applied = draft;
    try {
      if (inTauri) applied = (await invoke<AppSettings>("settings_set", { settings })) ?? draft;
    } catch (err) {
      onToast?.(String(err));
      return;
    }
    setSaved(applied);
    setDraft(applied);
    try {
      localStorage.setItem(KEY, JSON.stringify(applied));
    } catch {
      /* storage unavailable */
    }
    if (settings.backend !== undefined) onBackendChange?.(applied.backend);
    if (settings.vuMeters !== undefined) onVuChange?.(applied.vuMeters);
    onPlayerChange?.({ style: applied.playerStyle, colour: applied.cassetteColour, meters: applied.meterStyle });
    if (outputChanged) onOutputApply?.({ backend: applied.backend, deviceId: applied.deviceId, deviceName: applied.deviceName, mode: applied.mode, dsdMode: applied.dsdMode });
    onToast?.(S.settingsApplied);
  };
  const reset = () => setDraft(saved);

  const dev = devices.find((d) => d.id === draft.deviceId) ?? null;
  const deviceName = dev ? dev.name : S.deviceSystemDefault;
  const signature = dev ? `${dev.name}|${maxRateKHz(dev) ?? "?"}` : "default";
  const pref: DsdPref = draft.dsdDevices[draft.deviceId] ?? defaultPref;
  const savePref = (p: DsdPref) => edit({ dsdDevices: { ...draft.dsdDevices, [draft.deviceId]: p } });

  return (
    <section className="featpanel set-panel" aria-label={S.settingsTitle}>
      <header className="featpanel-head set-head">
        <div>
          <p className="kicker">{S.settingsBtn}</p>
          <h1 className="featpanel-title">{S.settingsTitle}</h1>
        </div>
        {dirty && <span className="set-unsaved" role="status">● {S.unsavedLabel}</span>}
      </header>

      <div className="set-body">
        {/* ---- Appearance (applied instantly) ---- */}
        <fieldset className="sfield set-appearance">
          <legend>{S.appearanceLabel}</legend>
          <p className="hint">{S.appearanceInstant}</p>
          <Segmented<TrackChart>
            label={S.trackChartLabel}
            name="track-chart"
            value={appearance.trackChart}
            onChange={(v) => onAppearanceChange({ trackChart: v })}
            options={[
              { value: "a2", label: S.chartA2 },
              { value: "a1", label: S.chartA1 },
              { value: "a3", label: S.chartA3 },
            ]}
          />
          <Segmented<LibChart>
            label={S.libChartLabel}
            name="lib-chart"
            value={appearance.libChart}
            onChange={(v) => onAppearanceChange({ libChart: v })}
            options={[
              { value: "b1", label: S.chartB1 },
              { value: "b3", label: S.chartB3 },
              { value: "b2", label: S.chartB2 },
            ]}
          />
        </fieldset>

        {/* ---- Player style (ui-007) — pending until Apply, like the other audio
            settings. Colour only shows when Cassette is chosen; switching style sets the
            style's default meter (Cassette → Segmented LED, Turntable → Needle VU). ---- */}
        <fieldset className="sfield set-player">
          <legend>{S.playerLabel}</legend>
          <Segmented<PlayerStyle>
            label={S.playerStyleLabel}
            name="player-style"
            value={draft.playerStyle}
            onChange={(v) => edit({ playerStyle: v, meterStyle: v === "cassette" ? "led" : "vu" })}
            options={[
              { value: "turntable", label: S.playerTurntable },
              { value: "cassette", label: S.playerCassette },
            ]}
          />
          {draft.playerStyle === "cassette" && (
            <Segmented<CassetteColour>
              label={S.playerColourLabel}
              name="cassette-colour"
              value={draft.cassetteColour}
              onChange={(v) => edit({ cassetteColour: v })}
              options={[
                { value: "orange", label: S.playerColourOrange },
                { value: "black", label: S.playerColourBlack },
              ]}
            />
          )}
          <Segmented<MeterStyle>
            label={S.playerMetersLabel}
            name="meter-style"
            value={draft.meterStyle}
            onChange={(v) => edit({ meterStyle: v })}
            options={[
              { value: "vu", label: S.playerMetersVu },
              { value: "led", label: S.playerMetersLed },
            ]}
          />
          <p className="hint">{S.playerHint}</p>
        </fieldset>

        {/* ---- Backend ---- */}
        <fieldset className="sfield">
          <legend>{S.backendLabel}</legend>
          <div className="radios">
            <label>
              <input type="radio" name="backend" checked={draft.backend === "native"} onChange={() => edit({ backend: "native" })} />
              <span>{S.backendNative}</span>
            </label>
          </div>
          <p className="hint">{S.backendHint}</p>
          <details className="advanced" open={draft.backend === "foobar"}>
            <summary>{S.backendLegacyLabel}</summary>
            <div className="radios">
              <label>
                <input type="radio" name="backend" checked={draft.backend === "foobar"} onChange={() => edit({ backend: "foobar" })} />
                <span>{S.backendFoobar}</span>
              </label>
            </div>
            <p className="hint">{S.backendLegacyHint}</p>
          </details>
        </fieldset>

        {/* ---- Output device ---- */}
        <fieldset className="sfield">
          <legend><label htmlFor="set-device">{S.deviceLabel}</label></legend>
          <Dropdown
            id="set-device"
            value={draft.deviceId}
            onChange={(v) => edit({ deviceId: v, deviceName: v ? devices.find((d) => d.id === v)?.name ?? "" : "" })}
            options={[
              { value: "", label: S.deviceSystemDefault },
              ...devices.map((d) => {
                const khz = maxRateKHz(d);
                const tag = d.isDefault ? ` ${S.deviceDefaultTag}` : "";
                const rate = khz ? ` · ${S.maxRate} ${khz} kHz` : "";
                return { value: d.id, label: d.name + tag + rate };
              }),
            ]}
          />
          {openDeviceName ? (
            <p className="hint set-playing-on" role="status">{S.playingOn} <b>{openDeviceName}</b></p>
          ) : null}
        </fieldset>

        {/* ---- Output mode ---- */}
        <fieldset className="sfield">
          <legend><label htmlFor="set-mode">{S.modeLabel}</label></legend>
          <Dropdown<Mode>
            id="set-mode"
            value={draft.mode}
            onChange={(v) => edit({ mode: v })}
            options={[
              { value: "exclusive", label: S.modeExclusive },
              { value: "shared", label: S.modeShared },
            ]}
          />
          <p className="hint">{S.modeHint}</p>
        </fieldset>

        {/* ---- DSD delivery (design-003); Test DoP panel beside when wide ---- */}
        <div className="set-dsd-wrap">
          <DsdDelivery
            deviceId={draft.deviceId}
            deviceName={deviceName}
            signature={signature}
            pref={pref}
            onSave={savePref}
            onToast={onToast}
          />
        </div>

        {/* ---- VU meters ---- */}
        <fieldset className="sfield">
          <legend>{S.vuMetersLabel}</legend>
          <div className="radios">
            <label>
              <input type="checkbox" checked={draft.vuMeters} onChange={(e) => edit({ vuMeters: e.target.checked })} />
              <span>{draft.vuMeters ? S.vuOn : S.vuOff}</span>
            </label>
          </div>
          <p className="hint">{S.vuMetersHint}</p>
        </fieldset>

        {/* ---- Equalizer mirror ---- */}
        {onOpenEq && (
          <fieldset className="sfield">
            <legend>{S.eqSettingsLabel}</legend>
            <button type="button" className="eq-btn" onClick={onOpenEq}>{S.eqSettingsOpen}</button>
          </fieldset>
        )}
      </div>

      {/* ---- Apply bar (R14) ---- */}
      <div className="set-applybar">
        <span className="set-applybar-note">{dirty ? S.unsavedLabel : S.settingsAllSaved}</span>
        <div className="set-applybar-btns">
          <button type="button" className="ghost" onClick={reset} disabled={!dirty}>{S.resetBtn}</button>
          <button type="button" className="primary" onClick={apply} disabled={!dirty}>{S.applyBtn}</button>
        </div>
      </div>
    </section>
  );
}

// Small accessible segmented radio group used for the Appearance choices.
function Segmented<T extends string>({
  label,
  name,
  value,
  onChange,
  options,
}: {
  label: string;
  name: string;
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
}) {
  return (
    <div className="set-seg" role="group" aria-label={label}>
      <span className="set-seg-label">{label}</span>
      <div className="set-seg-opts">
        {options.map((o) => (
          <label key={o.value} className={"set-seg-opt" + (value === o.value ? " on" : "")}>
            <input
              type="radio"
              name={name}
              checked={value === o.value}
              onChange={() => onChange(o.value)}
            />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
