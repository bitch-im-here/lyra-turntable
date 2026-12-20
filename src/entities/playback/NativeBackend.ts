import { useCallback, useEffect, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { inTauri, invokeTauri as invoke, readSettingsMirror } from "../../shared/api/tauri";
import { uiLog } from "../../uiLog";
import type { MeterLevel, PlayerBackend, Track } from "./types";
import {
  friendlyEngineError,
  isDeviceError,
  NATIVE_STATUS_WAITING,
  statusFor,
  trackFromEvent,
  type EngineEvent,
  type QueueSpec,
  type UiCommand,
} from "./nativeMappers";
import { useNativePlaylists } from "./useNativePlaylists";

const sameList = <T,>(a: T[], b: T[]) => a.length === b.length && a.every((x, i) => x === b[i]);

// The playing track is tracked by its playlist row id, never by a position: the shown
// list (every row), the store and the engine queue (available rows only) can number
// rows differently. Positions are derived for the UI (`current`) and the engine queue.
export function useNativeBackend(): PlayerBackend {
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState<string>(NATIVE_STATUS_WAITING);
  const [state, setState] = useState<PlayerBackend["state"]>("stopped");
  const [track, setTrack] = useState<Track | null>(null);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(0);
  const [format, setFormat] = useState<string | null>(null);
  const [bitPerfect, setBitPerfect] = useState<boolean | undefined>(undefined);
  const [underruns, setUnderruns] = useState(0);
  const [art, setArt] = useState<string | null>(null);
  const [level, setLevel] = useState<MeterLevel | null>(null);
  const [lastError, setLastError] = useState<{ message: string; seq: number } | null>(null);
  const [lastNotice, setLastNotice] = useState<{ message: string; seq: number } | null>(null);
  const [openDevice, setOpenDevice] = useState<{ id: string; name: string } | null>(null);
  const [volume, setVolumeState] = useState(1);

  const volDevice = () => readSettingsMirror({ deviceId: "" }).deviceId || null;
  useEffect(() => {
    if (!inTauri) return;
    void invoke<number>("endpoint_volume_get", { deviceId: volDevice() }).then(setVolumeState).catch(() => {});
  }, [connected]);

  const queueOwner = useRef<string | null>(null);
  // The engine queue as last sent: paths, and the playlist row behind each entry.
  const queuePaths = useRef<string[]>([]);
  const queueRows = useRef<number[]>([]);
  const [playingPl, setPlayingPl] = useState<string | null>(null);
  const [playingRowId, setPlayingRowId] = useState<number | null>(null);
  const [loopPass, setLoopPass] = useState<{ rowId: number; pass: number; total: number } | null>(null);
  const playingRow = useRef<number | null>(null);
  const markPlaying = useCallback((rowId: number | null) => {
    playingRow.current = rowId;
    setPlayingRowId(rowId);
  }, []);
  const stateRef = useRef<PlayerBackend["state"]>("stopped");
  stateRef.current = state;
  const autoPausedByLoss = useRef(false);
  const manuallyPaused = useRef(false);
  const reopenWhenPlaying = useRef(false);
  const posRef = useRef(0);
  posRef.current = pos;
  const trackPath = useRef<string>("");

  const send = useCallback((cmd: UiCommand) => {
    if (!inTauri) return;
    void invoke("engine_send", { cmd }).catch((e) => uiLog("error", "engine.send_failed", { cmd: cmd.type, error: String(e) }));
  }, []);

  const adoptQueue = useCallback((spec: QueueSpec) => {
    queuePaths.current = spec.paths;
    queueRows.current = spec.rowIds;
  }, []);

  const syncQueue = useCallback((id: string, spec: QueueSpec) => {
    if (queueOwner.current !== id) return;
    if (sameList(spec.paths, queuePaths.current) && sameList(spec.rowIds, queueRows.current)) return;
    const pathsChanged = !sameList(spec.paths, queuePaths.current);
    adoptQueue(spec);
    const playing = playingRow.current;
    if (playing == null || !spec.rowIds.includes(playing)) {
      markPlaying(null);
      autoPausedByLoss.current = false;
      manuallyPaused.current = false;
      reopenWhenPlaying.current = false;
      setState("stopped");
      setTrack(null);
      trackPath.current = "";
      setPos(0);
      setDur(0);
      setArt(null);
      setLevel(null);
      setLoopPass(null);
    }
    if (pathsChanged) send({ type: "updateQueue", paths: spec.paths });
  }, [adoptQueue, markPlaying, send]);

  const pl = useNativePlaylists(queueOwner, queuePaths, syncQueue);

  const loadArt = useCallback(async (path: string) => {
    if (!inTauri || !path) {
      setArt(null);
      return;
    }
    try {
      const url = (await invoke("artwork_read", { path })) as string | null;
      setArt(url ?? null);
    } catch {
      setArt(null);
    }
  }, []);

  // Play the row `rowId` of playlist `id`. The queue and the index come from one
  // fresh store read, so the engine starts exactly that row. A row that is listed
  // but unavailable is skipped: the next available row after it plays. A row that
  // no longer exists plays nothing; the list is reloaded instead.
  const play = useCallback(
    async (id: string, rowId: number) => {
      const spec = await pl.queueSpecOf(id);
      let target = rowId;
      let i = spec.rowIds.indexOf(target);
      if (i < 0) {
        const shown = await pl.loadList(id);
        const at = shown.findIndex((t) => t.rowId === rowId);
        const next = at < 0 ? undefined : shown.slice(at + 1).find((t) => t.rowId != null && spec.rowIds.includes(t.rowId));
        if (next?.rowId == null) {
          uiLog("info", "playlist.play_skipped", { rowId, reason: at < 0 ? "row gone" : "no available row after it" });
          return;
        }
        target = next.rowId;
        i = spec.rowIds.indexOf(target);
      }
      manuallyPaused.current = false;
      reopenWhenPlaying.current = false;
      autoPausedByLoss.current = false;
      queueOwner.current = id;
      adoptQueue(spec);
      send({ type: "setQueue", paths: spec.paths });
      send({ type: "setQueueLoops", loops: spec.loops });
      setPlayingPl(id);
      markPlaying(target);
      const total = spec.loops[i] ?? 1;
      setLoopPass(total > 1 ? { rowId: target, pass: 1, total } : null);
      send({ type: "playAt", index: i });
    },
    [adoptQueue, markPlaying, pl.loadList, pl.queueSpecOf, send],
  );

  const transport = useCallback(
    async (type: "play" | "pause" | "next" | "prev") => {
      if (!inTauri) return;
      const fresh = await invoke<boolean>("engine_send", { cmd: { type } }).catch(() => false);
      if (!fresh) return;
      if (type === "pause") {
        setState("stopped");
        return;
      }
      const id = queueOwner.current ?? pl.selRef.current;
      if (!id) return;
      const rows = (await pl.queueSpecOf(id)).rowIds;
      const n = rows.length;
      if (!n) return;
      const cur = Math.max(0, playingRow.current == null ? -1 : rows.indexOf(playingRow.current));
      const i = type === "next" ? Math.min(n - 1, cur + 1) : type === "prev" ? Math.max(0, cur - 1) : cur;
      await play(id, rows[i]);
    },
    [pl.queueSpecOf, pl.selRef, play],
  );

  const reopenOutput = useCallback(async (cfg?: { deviceId: string; mode: string; dsdMode: string }, resume = false) => {
    if (!inTauri) return;
    if (manuallyPaused.current) {
      reopenWhenPlaying.current = true;
      return;
    }
    let next = cfg;
    if (!next) {
      const s = readSettingsMirror({ deviceId: "", mode: "exclusive", dsdMode: "auto" });
      next = { deviceId: s.deviceId || "", mode: s.mode === "shared" ? "shared" : "exclusive", dsdMode: s.dsdMode || "auto" };
    }
    const running = await invoke<boolean>("engine_running", {}).catch(() => false);
    if (!running) return;
    if (manuallyPaused.current) {
      reopenWhenPlaying.current = true;
      return;
    }
    const wasPlaying = stateRef.current === "playing" || resume;
    const id = queueOwner.current ?? pl.selRef.current;
    const rowId = playingRow.current;
    const at = posRef.current;
    await invoke("engine_start", { config: next }).catch((e) => uiLog("error", "engine.start_failed", { config: next, error: String(e) }));
    if (wasPlaying && id) {
      const spec = await pl.queueSpecOf(id);
      if (spec.paths.length) {
        const idx = Math.max(0, rowId == null ? -1 : spec.rowIds.indexOf(rowId));
        queueOwner.current = id;
        adoptQueue(spec);
        setPlayingPl(id);
        markPlaying(spec.rowIds[idx]);
        await invoke("engine_send", { cmd: { type: "setQueue", paths: spec.paths } }).catch((e) => uiLog("error", "engine.reopen_setqueue_failed", String(e)));
        await invoke("engine_send", { cmd: { type: "setQueueLoops", loops: spec.loops } }).catch(() => {});
        await invoke("engine_send", { cmd: { type: "playAt", index: idx } }).catch((e) => uiLog("error", "engine.reopen_playat_failed", { index: idx, error: String(e) }));
        if (at > 0.5) {
          const t0 = Date.now();
          while (Date.now() - t0 < 5000) {
            const st = await invoke<{ state: string }>("engine_status", {}).catch(() => null);
            if (st?.state === "playing") break;
            await new Promise((r) => setTimeout(r, 80));
          }
          await invoke("engine_send", { cmd: { type: "seek", seconds: at } }).catch((e) => uiLog("error", "engine.reopen_seek_failed", { seconds: at, error: String(e) }));
        }
      }
    }
  }, [adoptQueue, markPlaying, pl.queueSpecOf, pl.selRef]);

  useEffect(() => {
    if (!inTauri) {
      setConnected(false);
      return;
    }
    let alive = true;
    let unlisten: UnlistenFn | null = null;
    const onEvent = (ev: EngineEvent) => {
      setConnected(true);
      switch (ev.kind) {
        case "state":
          stateRef.current = ev.state;
          setState(ev.state);
          if (ev.state === "stopped") { setLevel(null); setLoopPass(null); }
          break;
        case "position":
          setPos(ev.seconds);
          break;
        case "track": {
          setTrack(trackFromEvent(ev));
          if (ev.durationSeconds != null) setDur(ev.durationSeconds);
          if (ev.path !== trackPath.current) {
            trackPath.current = ev.path;
            void loadArt(ev.path);
          }
          const rowId = queueRows.current[queuePaths.current.indexOf(ev.path)];
          if (rowId != null) {
            markPlaying(rowId);
            setLoopPass((cur) => (cur && cur.rowId === rowId ? cur : null));
          }
          break;
        }
        case "format":
          setFormat(ev.badge);
          setBitPerfect(ev.bitPerfect);
          setStatus(statusFor(ev.badge));
          break;
        case "underrun":
          setUnderruns(ev.count);
          break;
        case "meter":
          setLevel({ peakL: ev.peakL, peakR: ev.peakR, rmsL: ev.rmsL, rmsR: ev.rmsR });
          break;
        case "deviceFallback":
          setStatus(ev.message);
          setLastNotice((n) => ({ message: ev.message, seq: (n?.seq ?? 0) + 1 }));
          break;
        case "deviceLost":
          setStatus(ev.message);
          setLastNotice((n) => ({ message: ev.message, seq: (n?.seq ?? 0) + 1 }));
          if (manuallyPaused.current) {
            reopenWhenPlaying.current = true;
          } else if (stateRef.current !== "stopped") {
            autoPausedByLoss.current = true;
            stateRef.current = "paused";
            setState("paused");
          }
          break;
        case "deviceReturned": {
          setStatus(ev.message);
          setLastNotice((n) => ({ message: ev.message, seq: (n?.seq ?? 0) + 1 }));
          const interrupted = autoPausedByLoss.current;
          autoPausedByLoss.current = false;
          void reopenOutput(undefined, interrupted);
          break;
        }
        case "deviceOpened":
          setOpenDevice({ id: ev.deviceId, name: ev.deviceName });
          break;
        case "loopPass": {
          // The engine numbers loop passes by its queue entry; map it to the row.
          const rowId = queueRows.current[ev.index];
          setLoopPass(ev.total > 1 && rowId != null ? { rowId, pass: ev.pass, total: ev.total } : null);
          break;
        }
        case "error": {
          const msg = friendlyEngineError(ev.message);
          setStatus(msg);
          if (isDeviceError(ev.message)) { setState("stopped"); setLevel(null); }
          setLastError((e) => ({ message: msg, seq: (e?.seq ?? 0) + 1 }));
          break;
        }
      }
    };
    listen<EngineEvent>("engine://event", (e) => {
      if (alive) onEvent(e.payload);
    }).then((u) => {
      if (alive) unlisten = u;
      else u();
    });

    void invoke("engine_running", {})
      .then(() => setConnected(true))
      .catch(() => {});
    void pl.refresh();

    return () => {
      alive = false;
      if (unlisten) unlisten();
    };
  }, [loadArt, markPlaying, pl.refresh, reopenOutput]);

  // After a reorder or sort of the playing playlist, resend the engine queue in the
  // new order and point it at the row that is playing.
  const resyncOrder = useCallback(async (id: string | null) => {
    if (!id || id !== queueOwner.current) return;
    const spec = await pl.queueSpecOf(id);
    adoptQueue(spec);
    const playing = playingRow.current;
    const idx = playing == null ? -1 : spec.rowIds.indexOf(playing);
    if (idx >= 0) send({ type: "syncQueueOrder", paths: spec.paths, loops: spec.loops, currentIndex: idx });
    else send({ type: "setQueueLoops", loops: spec.loops });
  }, [adoptQueue, pl.queueSpecOf, send]);

  const showingPlaying = !!playingPl && playingPl === pl.selected;
  const indexOfRow = (rowId: number | null | undefined) => (rowId == null ? -1 : pl.list.findIndex((t) => t.rowId === rowId));
  const loopPassIndex = showingPlaying && loopPass ? indexOfRow(loopPass.rowId) : -1;

  return {
    connected,
    status,
    state,
    track,
    position: pos,
    duration: dur,
    volume,
    openDevice,
    art: connected && track ? art : null,
    playlists: pl.playlists,
    selected: pl.selected,
    list: pl.list,
    current: showingPlaying ? indexOfRow(playingRowId) : -1,
    playPause: () => {
      const pause = stateRef.current === "playing";
      manuallyPaused.current = pause;
      if (!pause && (autoPausedByLoss.current || reopenWhenPlaying.current)) {
        autoPausedByLoss.current = false;
        reopenWhenPlaying.current = false;
        void reopenOutput(undefined, true);
        return;
      }
      void transport(pause ? "pause" : "play");
    },
    next: () => void transport("next"),
    prev: () => void transport("prev"),
    seek: (s) => {
      setPos(s);
      send({ type: "seek", seconds: s });
    },
    setVolume: (v) => {
      setVolumeState(v);
      if (inTauri) void invoke("endpoint_volume_set", { deviceId: volDevice(), level: v }).catch(() => {});
    },
    playAt: (i) => {
      const rowId = pl.listRef.current[i]?.rowId;
      if (pl.selected && rowId != null) void play(pl.selected, rowId);
    },
    selectPlaylist: pl.selectPlaylist,
    newPlaylist: pl.newPlaylist,
    removeItems: pl.removeItems,
    deletePlaylist: pl.deletePlaylist,
    moveItem: async (from: number, to: number) => {
      const id = pl.selRef.current;
      await pl.moveItem(from, to);
      await resyncOrder(id);
    },
    sortItems: async (order: number[]) => {
      const id = pl.selRef.current;
      await pl.reorderList(order);
      await resyncOrder(id);
    },
    setTrackLoop: async (index: number, loopCount: number) => {
      const clamped = Math.max(1, Math.min(99, Math.round(loopCount) || 1));
      const rowId = await pl.setItemLoop(index, clamped);
      if (rowId == null || pl.selRef.current !== queueOwner.current) return;
      const queued = queueRows.current.indexOf(rowId);
      if (queued >= 0) send({ type: "setTrackLoop", index: queued, loops: clamped });
    },
    loopPass: loopPass && loopPassIndex >= 0 ? { index: loopPassIndex, pass: loopPass.pass, total: loopPass.total } : null,
    clearPlaylist: pl.clearPlaylist,
    refresh: pl.refresh,
    reopenOutput,
    waitForItems: pl.waitForItems,
    ensureDefault: pl.ensureDefault,
    clearById: pl.clearById,
    playIn: (id, i) => {
      void pl.loadList(id).then((shown) => {
        const rowId = shown[i]?.rowId;
        if (rowId != null) void play(id, rowId);
      });
    },
    playRowIn: (id, rowId) => void play(id, rowId),
    playingPlaylist: playingPl,
    lastError,
    lastNotice,
    format,
    bitPerfect,
    underruns,
    level,
  };
}

export const useNative = useNativeBackend;
