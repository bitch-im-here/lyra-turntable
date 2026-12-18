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
  type UiCommand,
} from "./nativeMappers";
import { useNativePlaylists } from "./useNativePlaylists";

function indexAfterMove(oldIndex: number, from: number, to: number): number {
  if (oldIndex < 0 || from === to) return oldIndex;
  if (oldIndex === from) return to;
  if (from < to && oldIndex > from && oldIndex <= to) return oldIndex - 1;
  if (from > to && oldIndex >= to && oldIndex < from) return oldIndex + 1;
  return oldIndex;
}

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
  const queuePaths = useRef<string[]>([]);
  const [playingPl, setPlayingPl] = useState<string | null>(null);
  const [playingIdx, setPlayingIdx] = useState(-1);
  const [loopPass, setLoopPass] = useState<{ index: number; pass: number; total: number } | null>(null);
  const playingIdxRef = useRef(-1);
  playingIdxRef.current = playingIdx;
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

  const syncQueue = useCallback((id: string, paths: string[]) => {
    if (queueOwner.current !== id) return;
    const old = queuePaths.current;
    if (paths.length === old.length && paths.every((path, i) => path === old[i])) return;
    const index = paths.indexOf(old[playingIdxRef.current]);
    queuePaths.current = paths;
    playingIdxRef.current = index;
    setPlayingIdx(index);
    if (index < 0) {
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
    send({ type: "updateQueue", paths });
  }, [send]);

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

  const play = useCallback(
    async (id: string, i: number) => {
      const { paths, loops } = await pl.queueSpecOf(id);
      if (!paths.length) return;
      manuallyPaused.current = false;
      reopenWhenPlaying.current = false;
      autoPausedByLoss.current = false;
      queueOwner.current = id;
      queuePaths.current = paths;
      send({ type: "setQueue", paths });
      send({ type: "setQueueLoops", loops });
      setPlayingPl(id);
      playingIdxRef.current = i;
      setPlayingIdx(i);
      const total = loops[i] ?? 1;
      setLoopPass(total > 1 ? { index: i, pass: 1, total } : null);
      send({ type: "playAt", index: i });
    },
    [pl.queueSpecOf, send],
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
      const n = (await pl.queueSpecOf(id)).paths.length;
      if (!n) return;
      const cur = Math.max(0, playingIdxRef.current);
      const i = type === "next" ? Math.min(n - 1, cur + 1) : type === "prev" ? Math.max(0, cur - 1) : cur;
      await play(id, i);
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
    const idx = Math.max(0, playingIdxRef.current);
    const at = posRef.current;
    await invoke("engine_start", { config: next }).catch((e) => uiLog("error", "engine.start_failed", { config: next, error: String(e) }));
    if (wasPlaying && id) {
      const { paths, loops } = await pl.queueSpecOf(id);
      if (paths.length) {
        queueOwner.current = id;
        queuePaths.current = paths;
        setPlayingPl(id);
        setPlayingIdx(idx);
        await invoke("engine_send", { cmd: { type: "setQueue", paths } }).catch((e) => uiLog("error", "engine.reopen_setqueue_failed", String(e)));
        await invoke("engine_send", { cmd: { type: "setQueueLoops", loops } }).catch(() => {});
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
  }, [pl.queueSpecOf, pl.selRef]);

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
          const idx = queuePaths.current.indexOf(ev.path);
          if (idx >= 0) {
            playingIdxRef.current = idx;
            setPlayingIdx(idx);
            setLoopPass((cur) => (cur && cur.index === idx ? cur : null));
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
        case "loopPass":
          setLoopPass(ev.total > 1 ? { index: ev.index, pass: ev.pass, total: ev.total } : null);
          break;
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
  }, [loadArt, pl.refresh, reopenOutput]);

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
    current: playingPl && playingPl === pl.selected ? playingIdx : -1,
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
      if (pl.selected) void play(pl.selected, i);
    },
    selectPlaylist: pl.selectPlaylist,
    newPlaylist: pl.newPlaylist,
    removeItems: pl.removeItems,
    deletePlaylist: pl.deletePlaylist,
    moveItem: async (from: number, to: number) => {
      const id = pl.selRef.current;
      const oldIdx = playingIdxRef.current;
      const isPlayingTarget = !!id && id === queueOwner.current && oldIdx >= 0;
      const newIdx = isPlayingTarget ? indexAfterMove(oldIdx, from, to) : oldIdx;
      await pl.moveItem(from, to);
      if (id && id === queueOwner.current) {
        const { paths, loops } = await pl.queueSpecOf(id);
        queuePaths.current = paths;
        if (isPlayingTarget) {
          setPlayingIdx(newIdx);
          setLoopPass((lp) => (lp ? { ...lp, index: newIdx } : null));
          send({ type: "syncQueueOrder", paths, loops, currentIndex: newIdx });
        } else {
          send({ type: "setQueueLoops", loops });
        }
      }
    },
    sortItems: async (order: number[]) => {
      const id = pl.selRef.current;
      const oldIdx = playingIdxRef.current;
      const isPlayingTarget = !!id && id === queueOwner.current && oldIdx >= 0;
      const mapped = isPlayingTarget ? order.indexOf(oldIdx) : -1;
      const newIdx = mapped >= 0 ? mapped : oldIdx;
      await pl.reorderList(order);
      if (id && id === queueOwner.current) {
        const { paths, loops } = await pl.queueSpecOf(id);
        queuePaths.current = paths;
        if (isPlayingTarget) {
          setPlayingIdx(newIdx);
          setLoopPass((lp) => (lp ? { ...lp, index: newIdx } : null));
          send({ type: "syncQueueOrder", paths, loops, currentIndex: newIdx });
        } else {
          send({ type: "setQueueLoops", loops });
        }
      }
    },
    setTrackLoop: async (index: number, loopCount: number) => {
      const clamped = Math.max(1, Math.min(99, Math.round(loopCount) || 1));
      await pl.setItemLoop(index, clamped);
      if (pl.selRef.current && pl.selRef.current === queueOwner.current) {
        send({ type: "setTrackLoop", index, loops: clamped });
      }
    },
    loopPass: playingPl && playingPl === pl.selected ? loopPass : null,
    clearPlaylist: pl.clearPlaylist,
    refresh: pl.refresh,
    reopenOutput,
    waitForItems: pl.waitForItems,
    ensureDefault: pl.ensureDefault,
    clearById: pl.clearById,
    playIn: (id, i) => void play(id, i),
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
