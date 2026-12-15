// ReplayGain panel (design-004 ReplayGain, ADR-021, ROADMAP "option C"). Volume
// leveling that NEVER changes the user's audio files by default:
//   * Mode = Off / Track / Album / Auto (Auto = Album when the queue is a full album
//     in order, else Track).
//   * Applied PREFERABLY as device volume (bit-perfect, badge stays green); only a
//     boosted track with no volume headroom (shared mode / positive gain) falls back
//     to digital gain in 32-bit float (badge amber). The panel says which.
//   * Preamp for tagged + untagged files; "Prevent clipping".
//   * "Scan missing ReplayGain tags" measures loudness and stores it in Lyra's
//     library ONLY — the audio files are read, never written.
//   * "Write tags to files…" is a SEPARATE, explicit action behind a confirmation
//     dialog that names the files and the tags it will add — never implicit.
//
// Settings commit live via `replaygain_set`; `replaygain_apply` (App) pushes the
// per-track decision to the engine so the deck badge + signal path update live.

import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type RgMode = "off" | "track" | "album" | "auto";
export type RgSettings = {
  mode: RgMode;
  preampWithRgDb: number;
  preampWithoutRgDb: number;
  preventClipping: boolean;
};
export const defaultRg: RgSettings = { mode: "off", preampWithRgDb: 0, preampWithoutRgDb: -6, preventClipping: true };

export type ResolvedGain = {
  gainDb: number;
  peak: number | null;
  source: "none" | "deviceVolume" | "digital";
  basis: "none" | "track" | "album" | "untagged";
  clippingPrevented: boolean;
  // Hearing safety (review-5): `capped` = the +12 dB boost cap limited the gain;
  // `silent` = the file is silent / below the loudness gate (0 dB applied).
  capped: boolean;
  silent: boolean;
  linear: number;
  digitalDb: number;
  // Raw measured/stored values (scan or tags) — shown in the table regardless of mode.
  trackGainDb: number | null;
  albumGainDb: number | null;
  trackPeak: number | null;
  albumPeak: number | null;
  measured: boolean;
};

export type RgTrack = { title: string; path: string; album?: string };

const SCAN_CHANNEL = "replaygain://progress";
const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

type WriteResult = { path: string; written: boolean; error: string | null };

type Io = {
  get: () => Promise<RgSettings>;
  set: (s: RgSettings) => Promise<void>;
  resolve: (path: string, isAlbumInOrder: boolean, deviceVolumeAvailable: boolean) => Promise<ResolvedGain>;
  scan: (paths: string[], album: boolean) => Promise<number>;
  cancel: () => Promise<void>;
  writeTags: (paths: string[]) => Promise<WriteResult[]>;
};

const defaultIo: Io = {
  get: () => invoke<RgSettings>("replaygain_get").catch(() => ({ ...defaultRg })),
  set: (settingsIn) => invoke<void>("replaygain_set", { settingsIn }).then(() => undefined).catch(() => undefined),
  resolve: (path, isAlbumInOrder, deviceVolumeAvailable) =>
    invoke<ResolvedGain>("replaygain_resolve", { path, isAlbumInOrder, deviceVolumeAvailable }),
  scan: (paths, album) => invoke<number>("replaygain_scan", { paths, album }),
  cancel: () => invoke<void>("replaygain_cancel").then(() => undefined).catch(() => undefined),
  writeTags: (paths) => invoke<WriteResult[]>("replaygain_write_tags", { paths }),
};

const MODES: { id: RgMode; label: string }[] = [
  { id: "off", label: "Off" },
  { id: "track", label: "Track" },
  { id: "album", label: "Album" },
  { id: "auto", label: "Auto" },
];

/** True when `tracks` are one album in track order (for Auto → Album). */
export function isAlbumInOrder(tracks: RgTrack[]): boolean {
  if (tracks.length < 2) return false;
  const album = tracks[0].album;
  if (!album) return false;
  return tracks.every((t) => t.album === album);
}

// Option B (Hoai 2026-12-15): leveling is applied as digital gain, never device volume.
// `deviceVolume` should not occur (the app resolves with deviceVolumeAvailable=false), but
// map it to "digital gain" too so the table can never claim a bit-perfect device-volume path.
const sourceLabel: Record<ResolvedGain["source"], string> = {
  none: "—",
  deviceVolume: "digital gain",
  digital: "digital gain",
};

export function ReplayGain({
  tracks,
  // Option B (Hoai 2026-12-15): leveling is realized as digital gain, so resolve never
  // chooses the device-volume path. Device-volume leveling is backlog (planned).
  deviceVolumeAvailable = false,
  onModeChange,
  onChanged,
  onToast,
  io,
  confirmWrite,
}: {
  /** The current playlist's tracks, for the per-track leveling table + "Write tags". */
  tracks: RgTrack[];
  /** Option A hook (device-volume leveling) — kept for the planned bit-perfect path.
   *  Ships false for option B: leveling resolves to digital gain. */
  deviceVolumeAvailable?: boolean;
  /** Report the mode up so the menu dot follows (on when mode ≠ off). */
  onModeChange?: (mode: RgMode) => void;
  /** Fired after any setting commit so the app re-applies RG for the current track
   *  (updates the deck badge + signal path live). */
  onChanged?: () => void;
  onToast?: (msg: string) => void;
  io?: Io;
  /** Injected in tests to auto-answer the confirm dialog (returns true to proceed). */
  confirmWrite?: (files: string[]) => boolean;
}) {
  const ioRef = io ?? defaultIo;
  const [rg, setRg] = useState<RgSettings>(defaultRg);
  const [rows, setRows] = useState<{ t: RgTrack; r: ResolvedGain }[]>([]);
  const [scanning, setScanning] = useState(false);
  const [done, setDone] = useState(0);
  const [total, setTotal] = useState(0);
  const [writeConfirm, setWriteConfirm] = useState<string[] | null>(null);
  // Bumped after a scan or a tag write so the per-track table RE-RESOLVES and shows the
  // freshly measured gain/peak without the user reopening the panel (review-4 #1).
  const [refreshKey, setRefreshKey] = useState(0);
  const lastMode = useRef<RgMode | null>(null);
  // Guards the async initial load from clobbering a user edit that landed first.
  const touched = useRef(false);

  const albumInOrder = isAlbumInOrder(tracks);

  // Load settings on mount.
  useEffect(() => {
    let alive = true;
    void ioRef.get().then((s) => { if (alive && !touched.current) setRg({ ...defaultRg, ...s }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Report the mode up (only on real changes).
  useEffect(() => {
    if (lastMode.current !== rg.mode) {
      lastMode.current = rg.mode;
      onModeChange?.(rg.mode);
    }
  }, [rg.mode, onModeChange]);

  // Resolve the per-track leveling for the shown tracks whenever the mode/preamps or
  // the track list changes. Read-only (resolve never writes). Capped so a huge
  // playlist cannot fire thousands of calls.
  useEffect(() => {
    let alive = true;
    const shown = tracks.filter((t) => t.path).slice(0, 40);
    if (!inTauri || shown.length === 0) { setRows([]); return; }
    void (async () => {
      const out: { t: RgTrack; r: ResolvedGain }[] = [];
      for (const t of shown) {
        try {
          const r = await ioRef.resolve(t.path, albumInOrder, deviceVolumeAvailable);
          out.push({ t, r });
        } catch { /* skip a file that cannot be read */ }
      }
      if (alive) setRows(out);
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rg.mode, rg.preampWithRgDb, rg.preampWithoutRgDb, rg.preventClipping, tracks, deviceVolumeAvailable, refreshKey]);

  // Follow scan progress for the panel's lifetime.
  useEffect(() => {
    if (!inTauri) return;
    let alive = true;
    const un = listen<{ done: number; total: number; finished: boolean; cancelled: boolean }>(SCAN_CHANNEL, (e) => {
      if (!alive) return;
      const p = e.payload;
      setDone(p.done);
      if (p.total) setTotal(p.total);
      if (p.finished) {
        setScanning(false);
        if (!p.cancelled) setRefreshKey((k) => k + 1); // re-resolve so the table shows the new values
        onToast?.(p.cancelled ? "ReplayGain scan cancelled." : `Scanned ${p.done} file(s) — stored in Lyra's library.`);
      }
    });
    return () => { alive = false; void un.then((f) => f()); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const commit = (patch: Partial<RgSettings>) => {
    touched.current = true;
    const next = { ...rg, ...patch };
    setRg(next);
    void ioRef.set(next).then(() => onChanged?.());
  };

  const startScan = async () => {
    const paths = tracks.filter((t) => t.path).map((t) => t.path);
    if (!paths.length) { onToast?.("No files to scan — add tracks to a playlist first."); return; }
    setDone(0);
    setTotal(paths.length);
    setScanning(true);
    try {
      const n = await ioRef.scan(paths, rg.mode === "album" || (rg.mode === "auto" && albumInOrder));
      setTotal(n);
      if (n === 0) setScanning(false);
    } catch (e) {
      setScanning(false);
      onToast?.(`Could not start scan: ${String(e)}`);
    }
  };

  // The explicit, confirmed tag-writing action (never implicit).
  const askWriteTags = () => {
    const paths = tracks.filter((t) => t.path).map((t) => t.path);
    if (!paths.length) { onToast?.("No files selected to write tags to."); return; }
    // Test hook: auto-answer; otherwise open the confirmation dialog.
    if (confirmWrite) { if (confirmWrite(paths)) void doWriteTags(paths); return; }
    setWriteConfirm(paths);
  };
  const doWriteTags = async (paths: string[]) => {
    setWriteConfirm(null);
    try {
      const res = await ioRef.writeTags(paths);
      const written = res.filter((r) => r.written).length;
      const skipped = res.length - written;
      onToast?.(`Wrote ReplayGain tags to ${written} file(s)${skipped ? ` · ${skipped} skipped` : ""}.`);
    } catch (e) {
      onToast?.(`Could not write tags: ${String(e)}`);
    }
  };

  const pct = total ? Math.min(100, (done / total) * 100) : 0;
  const digitalExample = rows.find((x) => x.r.source === "digital");

  return (
    <section className="featpanel rg-panel" aria-label="ReplayGain">
      <header className="featpanel-head">
        <p className="kicker">Volume leveling</p>
        <h1 className="featpanel-title">ReplayGain</h1>
      </header>

      {/* mode */}
      <div className="rg-mode">
        <div className="rg-seg" role="tablist" aria-label="ReplayGain mode">
          {MODES.map((m) => (
            <button
              key={m.id}
              role="tab"
              aria-selected={rg.mode === m.id}
              className={"rg-seg-opt" + (rg.mode === m.id ? " on" : "")}
              onClick={() => commit({ mode: m.id })}
            >
              {m.label}
            </button>
          ))}
        </div>
        <p className="rg-mode-cap hint">
          {rg.mode === "auto"
            ? <><b>Auto</b> = Album gain when the queue is a full album in order, otherwise Track gain{albumInOrder ? " — this queue is an album, so Album gain." : "."}</>
            : rg.mode === "off" ? "Off — every track plays at its own level."
            : rg.mode === "album" ? "Album gain — one gain for the whole album keeps track-to-track balance."
            : "Track gain — each track leveled independently."}
        </p>
      </div>

      {/* how it is applied (option B — Hoai 2026-12-15: digital gain in the float DSP
          stage). When the mode is Off the path is bit-perfect, so the status is NEUTRAL,
          not amber "Processed" (review-4 #2); it turns amber only when on. */}
      <div className="rg-applied rg-applied-one">
        <div className={"rg-applied-card " + (rg.mode === "off" ? "off" : "proc")}>
          {rg.mode === "off" ? (
            <>
              <span className="rg-applied-pill off">Off · bit-perfect</span>
              <p><b>Off</b> — every track plays at its own level; the signal stays bit-perfect (badge green). When you turn ReplayGain on, leveling is applied as <b>digital gain</b> in the 64-bit-float DSP stage (badge amber).</p>
            </>
          ) : (
            <>
              <span className="rg-applied-pill proc">Processed · ReplayGain{digitalExample ? ` ${digitalExample.r.gainDb.toFixed(1)} dB` : ""}</span>
              <p>Leveling is applied as <b>digital gain</b> in the 64-bit-float DSP stage, so the signal is processed — the deck badge turns <b>amber</b> while it is on. Turn the mode Off for a bit-perfect path.</p>
            </>
          )}
          <p className="rg-planned">Bit-perfect leveling via device volume — <b>planned</b>.</p>
        </div>
      </div>

      {/* preamp */}
      <div className="rg-card rg-preamp">
        <p className="cf-card-h">Preamp</p>
        <div className="rg-faders">
          <RgFader label="Tagged files" value={rg.preampWithRgDb} min={-12} max={12} step={0.5}
            onChange={(v) => commit({ preampWithRgDb: v })} caption="Added on top of the file's RG value." />
          <RgFader label="Untagged files" value={rg.preampWithoutRgDb} min={-12} max={12} step={0.5}
            onChange={(v) => commit({ preampWithoutRgDb: v })} caption="Flat gain for files with no RG tags." />
        </div>
      </div>

      {/* prevent clipping */}
      <label className="rg-clip">
        <input type="checkbox" checked={rg.preventClipping} onChange={(e) => commit({ preventClipping: e.target.checked })} />
        <span className="rg-switch" aria-hidden />
        <span className="rg-clip-txt">
          <b>Prevent clipping</b>
          <span className="hint"> Lower the gain further if a track's peak would clip after leveling.</span>
        </span>
      </label>

      {/* scan (DB only, read-only on files) */}
      <div className="rg-scanrow">
        <button type="button" className="rg-scan-btn" onClick={scanning ? () => void ioRef.cancel() : () => void startScan()}>
          {scanning ? "Cancel scan" : "⟳ Scan missing ReplayGain tags"}
        </button>
        {scanning || done > 0 ? (
          <div className="rg-progress">
            <div className="rg-bar"><i style={{ width: `${pct}%` }} /></div>
            <span className="rg-progress-n mono">{done} / {total}</span>
          </div>
        ) : null}
      </div>
      <p className="hint rg-scan-hint">Scan measures loudness and stores it in Lyra's library — your audio files are read, never changed.</p>

      {/* explicit tag writing */}
      <div className="rg-writerow">
        <button type="button" className="eq-btn" onClick={askWriteTags}>Write tags to files…</button>
        <span className="hint">Writes standard <code>REPLAYGAIN_TRACK_GAIN</code> / <code>ALBUM_GAIN</code> tags (read the same way by foobar2000) — only when you confirm.</span>
      </div>

      {/* per-track leveling */}
      <div className="rg-card rg-leveling">
        <p className="cf-card-h">
          Per-track leveling
          {rows.length > 0 && albumInOrder && tracks[0]?.album ? <span className="cf-card-h-note"> {tracks[0].album}</span> : null}
        </p>
        {rows.length === 0 ? (
          <p className="hint">Add tracks to a playlist to see how each one is leveled.</p>
        ) : (
          <table className="rg-level-t">
            <thead>
              <tr><th>#</th><th>Track</th><th>Gain</th><th>Peak</th><th>Applied as</th></tr>
            </thead>
            <tbody>
              {rows.map(({ t, r }, i) => {
                // Measured (scan/tags) values — shown regardless of the mode, so the table
                // never reads "—" after a successful scan (review-4 #1).
                const measuredGain = r.trackGainDb ?? r.albumGainDb;
                const measuredPeak = r.trackPeak ?? r.albumPeak;
                // "Applied as" depends on the MODE + safety: Off = nothing (neutral); a
                // silent file = "silent" (0 dB); a boost that hit the +12 dB cap = "capped";
                // otherwise digital gain (or the untagged preamp).
                const appliedOff = rg.mode === "off";
                const applied = appliedOff ? "off"
                  : r.silent ? "silent"
                  : r.capped ? "capped +12 dB"
                  : r.basis === "untagged" ? `preamp ${rg.preampWithoutRgDb}` : sourceLabel[r.source];
                const chipCls = appliedOff || r.silent ? "rg-none" : r.capped ? "rg-capped" : "rg-digital";
                return (
                  <tr key={t.path + i}>
                    <td className="mono">{i + 1}</td>
                    <td className="rg-level-title" title={t.title}>{t.title}</td>
                    <td className="mono">
                      {r.silent
                        ? <span className="rg-notmeasured" title="Silent / below the −70 LUFS loudness gate — no gain applied">silent</span>
                        : r.measured
                          ? (measuredGain != null ? `${measuredGain.toFixed(1)} dB` : "—")
                          : <span className="rg-notmeasured" title="No ReplayGain value yet — run the scan or the file has tags removed">not measured</span>}
                    </td>
                    <td className="mono">{measuredPeak != null ? measuredPeak.toFixed(2) : "—"}</td>
                    <td>
                      <span className={"rg-applied-chip " + chipCls}>{applied}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <p className="hint">A boosted track with no headroom uses digital gain; an untagged file uses the untagged preamp. For your hearing, any boost is limited to <b>+12 dB</b> (shown as "capped"), and a silent file is never boosted.</p>
      </div>

      {/* write-tags confirmation (names the files + tags; never implicit) */}
      {writeConfirm && (
        <div className="modal" onClick={() => setWriteConfirm(null)}>
          <div className="dialog rg-write-dlg" role="alertdialog" aria-label="Write ReplayGain tags" onClick={(e) => e.stopPropagation()}>
            <h2>Write ReplayGain tags to {writeConfirm.length} file(s)?</h2>
            <p className="dlg-body">
              This changes your audio files. It adds <code>REPLAYGAIN_TRACK_GAIN</code>, <code>REPLAYGAIN_TRACK_PEAK</code>
              {" "}(and <code>ALBUM_GAIN</code> / <code>ALBUM_PEAK</code> when scanned as an album) from Lyra's stored values.
              Files with no stored values, or in the read-only music corpus, are skipped.
            </p>
            <ul className="rg-write-files">
              {writeConfirm.slice(0, 8).map((p) => (<li key={p} className="mono" title={p}>{p.split(/[\\/]/).pop()}</li>))}
              {writeConfirm.length > 8 && <li className="hint">…and {writeConfirm.length - 8} more</li>}
            </ul>
            <div className="dlgbtns">
              <button type="button" className="ghost" onClick={() => setWriteConfirm(null)}>Cancel</button>
              <button type="button" className="primary" onClick={() => void doWriteTags(writeConfirm)}>Write tags</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function RgFader({
  label, value, min, max, step, caption, onChange,
}: {
  label: string; value: number; min: number; max: number; step: number; caption: string;
  onChange: (v: number) => void;
}) {
  return (
    <div className="rg-fader">
      <div className="rg-fader-top">
        <span className="rg-fader-lab">{label}</span>
        <span className="rg-fader-val mono">{value > 0 ? `+${value.toFixed(1)}` : value.toFixed(1)} dB</span>
      </div>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(+e.target.value)} aria-label={label} />
      <p className="hint">{caption}</p>
    </div>
  );
}
