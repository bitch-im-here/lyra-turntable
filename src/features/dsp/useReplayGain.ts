import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { inTauri, invokeTauri } from "../../shared/api/tauri";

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
  capped: boolean;
  silent: boolean;
  linear: number;
  digitalDb: number;
  trackGainDb: number | null;
  albumGainDb: number | null;
  trackPeak: number | null;
  albumPeak: number | null;
  measured: boolean;
};

export type RgTrack = { title: string; path: string; album?: string };
export type WriteResult = { path: string; written: boolean; error: string | null };

export type RgIo = {
  get: () => Promise<RgSettings>;
  set: (s: RgSettings) => Promise<void>;
  resolve: (path: string, isAlbumInOrder: boolean, deviceVolumeAvailable: boolean) => Promise<ResolvedGain>;
  scan: (paths: string[], album: boolean) => Promise<number>;
  cancel: () => Promise<void>;
  writeTags: (paths: string[]) => Promise<WriteResult[]>;
};

const SCAN_CHANNEL = "replaygain://progress";

const defaultIo: RgIo = {
  get: () => invokeTauri<RgSettings>("replaygain_get").catch(() => ({ ...defaultRg })),
  set: (settingsIn) => invokeTauri<void>("replaygain_set", { settingsIn }).then(() => undefined).catch(() => undefined),
  resolve: (path, isAlbumInOrder, deviceVolumeAvailable) =>
    invokeTauri<ResolvedGain>("replaygain_resolve", { path, isAlbumInOrder, deviceVolumeAvailable }),
  scan: (paths, album) => invokeTauri<number>("replaygain_scan", { paths, album }),
  cancel: () => invokeTauri<void>("replaygain_cancel").then(() => undefined).catch(() => undefined),
  writeTags: (paths) => invokeTauri<WriteResult[]>("replaygain_write_tags", { paths }),
};

export function isAlbumInOrder(tracks: RgTrack[]): boolean {
  if (tracks.length < 2) return false;
  const album = tracks[0].album;
  if (!album) return false;
  return tracks.every((t) => t.album === album);
}

export function useReplayGain({
  tracks,
  deviceVolumeAvailable,
  onModeChange,
  onChanged,
  onToast,
  io,
  confirmWrite,
}: {
  tracks: RgTrack[];
  deviceVolumeAvailable: boolean;
  onModeChange?: (mode: RgMode) => void;
  onChanged?: () => void;
  onToast?: (msg: string) => void;
  io?: RgIo;
  confirmWrite?: (files: string[]) => boolean;
}) {
  const ioRef = io ?? defaultIo;
  const [rg, setRg] = useState<RgSettings>(defaultRg);
  const [rows, setRows] = useState<{ t: RgTrack; r: ResolvedGain }[]>([]);
  const [scanning, setScanning] = useState(false);
  const [done, setDone] = useState(0);
  const [total, setTotal] = useState(0);
  const [writeConfirm, setWriteConfirm] = useState<string[] | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const lastMode = useRef<RgMode | null>(null);
  const touched = useRef(false);

  const albumInOrder = isAlbumInOrder(tracks);

  useEffect(() => {
    let alive = true;
    void ioRef.get().then((s) => { if (alive && !touched.current) setRg({ ...defaultRg, ...s }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (lastMode.current !== rg.mode) {
      lastMode.current = rg.mode;
      onModeChange?.(rg.mode);
    }
  }, [rg.mode, onModeChange]);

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
        if (!p.cancelled) setRefreshKey((k) => k + 1);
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

  const askWriteTags = () => {
    const paths = tracks.filter((t) => t.path).map((t) => t.path);
    if (!paths.length) { onToast?.("No files selected to write tags to."); return; }
    if (confirmWrite) { if (confirmWrite(paths)) void doWriteTags(paths); return; }
    setWriteConfirm(paths);
  };

  return {
    ioRef,
    rg,
    rows,
    scanning,
    done,
    total,
    writeConfirm,
    setWriteConfirm,
    albumInOrder,
    commit,
    startScan,
    askWriteTags,
    doWriteTags,
  };
}
