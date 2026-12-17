// Native lyra-engine backend (P4.3). Mirrors FoobarBackend's hook shape so App.tsx
// can swap `useFoobar()` for `useNative()` with no other change (the actual switch
// is P4.5). Instead of foobar2000 + Beefweb, this drives the native engine through
// the Tauri commands P4.1 added (engine_send / playlists_* / tags_read /
// artwork_read) and the `engine://event` event stream.
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isDefault, nfc, type MeterLevel, type PlayerBackend, type Playlist, type Track } from "./PlayerBackend";

// Outside Tauri (Playwright/jsdom) there is no engine: degrade to connected=false.
const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

// Vietnamese UI strings. Kept inline to match FoobarBackend's current style; a
// shared string table for the English/Vietnamese toggle is a polish-backlog item.
const STR = {
  waiting: "Starting Lyra Engine…",
  ready: "Lyra Engine · bit-perfect",
  unknownTitle: "Unknown title",
} as const;

// --- Engine event payloads (mirror EnginePayload in src-tauri/src/engine.rs) ---

type EngineState = "playing" | "paused" | "stopped";

type EngineEvent =
  | { kind: "state"; state: EngineState }
  | { kind: "position"; frame: number; seconds: number }
  | {
      kind: "track";
      path: string;
      title?: string | null;
      artist?: string | null;
      album?: string | null;
      durationFrames?: number | null;
      durationSeconds?: number | null;
      source?: string | null;
    }
  | { kind: "format"; sourceDesc: string; deviceDesc: string; bitPerfect: boolean; badge: string }
  | { kind: "underrun"; count: number }
  | { kind: "meter"; peakL: number; peakR: number; rmsL: number; rmsR: number }
  | { kind: "deviceFallback"; message: string }
  | { kind: "deviceLost"; message: string }
  | { kind: "deviceReturned"; message: string }
  | { kind: "deviceOpened"; deviceId: string; deviceName: string }
  | { kind: "error"; message: string };

// DTOs returned by the Rust playlist/tag commands (src-tauri/src/library.rs).
type PlaylistDto = { id: string; title: string; isCurrent: boolean; itemCount: number };
type TrackDto = { title: string; artist: string; album: string; length: number; key: string };

// A transport command for engine_send (serde-tagged UiCommand by `type`).
type UiCommand =
  | { type: "play" | "pause" | "stop" | "next" | "prev" }
  | { type: "playAt"; index: number }
  | { type: "seek"; seconds: number }
  | { type: "setQueue" | "updateQueue"; paths: string[] };

// --- Pure mapping helpers (exported so they can be unit-tested later) ----------

// Final path component, used when a track event carries no title.
export function baseName(path: string): string {
  const m = path.split(/[\\/]/).pop();
  return m && m.length ? m : path;
}

// Build a UI Track from a `track` engine event. React needs a unique list key;
// the playlist list builds its own index-based keys, so here the key is the path.
export function trackFromEvent(ev: Extract<EngineEvent, { kind: "track" }>): Track {
  return {
    title: nfc(ev.title || baseName(ev.path) || STR.unknownTitle),
    artist: nfc(ev.artist || ""),
    album: nfc(ev.album && ev.album !== ev.title ? ev.album : ""),
    length: ev.durationSeconds ?? 0,
    key: ev.path,
    path: ev.path,
  };
}

// NFC-normalize a playlist-item DTO's display text (title/artist/album) before it
// reaches the UI; the `key` is a synthetic React list key (`playlistId:index`). The
// DTO's own `it.key` is the real FILE PATH, kept byte-exact as `path` so the quality
// verdict pill (ux-005 #3) and queue look-ups match (never shown to the user).
function trackFromDto(it: TrackDto, key: string): Track {
  // it.key is the real file path; `key` is the composite React list key.
  return { title: nfc(it.title), artist: nfc(it.artist), album: nfc(it.album), length: it.length, key, path: it.key };
}

// Status line shown next to the transport: the format badge once negotiated.
export function statusFor(badge: string | null): string {
  return badge ? `Lyra Engine · ${badge}` : STR.ready;
}

// Never show a raw WASAPI endpoint id OR a raw OS/Rust I/O error to the user
// (defense-in-depth: the engine already scrubs these in friendly_error, but a message
// that slips through — e.g. from the foobar2000 bridge — is translated here too).
// Examples: "device error: no Render endpoint with id {0.0.0.0…}.{f9ac…}" (device),
// "i/o error: Access is denied. (os error 5)" (an unreadable file — fix-ux-003 B5).
// The native engine auto-advances past a file it cannot open (control.rs
// on_track_failed), so the "skipping" wording matches what actually happens.
export function friendlyEngineError(message: string): string {
  const m = message.toLowerCase();
  if (/endpoint with id|\{0\.0\.0\.|device error: no .* endpoint/i.test(message)) {
    return "The selected audio device is no longer available.";
  }
  if (m.includes("access is denied") || m.includes("(os error 5)") || m.includes("permission denied")) {
    return "This file can’t be opened (access denied) — skipping to the next track.";
  }
  if (m.includes("is a directory") || m.includes("(os error 21)")) {
    return "That’s a folder, not a track — skipping it.";
  }
  if (m.includes("(os error 2)") || m.includes("(os error 3)") || m.includes("no such file") || m.includes("cannot find the") || m.includes("not found")) {
    return "This file is missing or was moved — skipping to the next track.";
  }
  if (m.startsWith("i/o error") || m.includes("(os error")) {
    return "This file can’t be played — skipping to the next track.";
  }
  return message;
}

// A device error means the endpoint went away (missing at start, or unplugged
// while playing). The UI pauses and shows a friendly message instead of crashing.
export function isDeviceError(message: string): boolean {
  return /endpoint|device error|no render endpoint/i.test(message);
}

// --- Hook ---------------------------------------------------------------------

export function useNativeBackend(): PlayerBackend {
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState<string>(STR.waiting);
  const [state, setState] = useState<EngineState>("stopped");
  const [track, setTrack] = useState<Track | null>(null);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(0);
  const [art, setArt] = useState<string | null>(null);
  const [format, setFormat] = useState<string | null>(null);
  const [bitPerfect, setBitPerfect] = useState<boolean>(true);
  const [underruns, setUnderruns] = useState(0);
  const [level, setLevel] = useState<MeterLevel | null>(null);
  const [lastError, setLastError] = useState<{ message: string; seq: number } | null>(null);
  const [lastNotice, setLastNotice] = useState<{ message: string; seq: number } | null>(null);
  // The endpoint the engine actually has open — the truth about where audio plays (A1).
  const [openDevice, setOpenDevice] = useState<{ id: string; name: string } | null>(null);
  // Device (endpoint) volume: applied by Windows after the render client, so the
  // stream itself stays bit-perfect. Device = the one chosen in Settings.
  const [volume, setVolumeState] = useState(1);
  const volDevice = () => { try { return (JSON.parse(localStorage.getItem("tt.settings") || "{}").deviceId as string) || null; } catch { return null; } };
  useEffect(() => {
    if (!inTauri) return;
    void invoke<number>("endpoint_volume_get", { deviceId: volDevice() }).then(setVolumeState).catch(() => {});
  }, [connected]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [list, setList] = useState<Track[]>([]);
  // The playlist whose paths are currently loaded into the engine queue, and the
  // index within it the engine is playing (derived from the track path).
  const [playingPl, setPlayingPl] = useState<string | null>(null);
  const [playingIdx, setPlayingIdx] = useState(-1);
  const playingIdxRef = useRef(-1);
  playingIdxRef.current = playingIdx;

  // Refs the event handler and the synchronous transport methods read without
  // re-subscribing on every state change.
  const selRef = useRef<string | null>(null);
  selRef.current = selected;
  const queuePaths = useRef<string[]>([]); // paths loaded into the engine queue
  const queueOwner = useRef<string | null>(null); // playlist id those paths came from
  const stateRef = useRef<EngineState>("stopped");
  stateRef.current = state;
  // ux-005 #4: true while playback is auto-paused because the output device was
  // unplugged mid-stream (case 1). Pressing Play while it is still gone re-opens on
  // whatever device is available (case 2); the saved device returning resumes on it
  // (case 4). Cleared once we re-open on any device.
  const autoPausedByLoss = useRef(false);
  const manuallyPaused = useRef(false);
  const reopenWhenPlaying = useRef(false);
  const posRef = useRef(0); // latest position (seconds), for resume-after-device-switch
  posRef.current = pos;
  const trackPath = useRef<string>(""); // current track path, for artwork fetches

  const send = useCallback((cmd: UiCommand) => {
    if (!inTauri) return;
    void invoke("engine_send", { cmd }).catch(() => {});
  }, []);

  // Album art for the current track, as a base64 data URL (no revoke needed).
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
    }
    send({ type: "updateQueue", paths });
  }, [send]);

  const loadList = useCallback(async (id: string) => {
    if (!inTauri) return 0;
    try {
      const items = await invoke<TrackDto[]>("playlists_items", { id });
      if (id === selRef.current) setList(items.map((it, i) => trackFromDto(it, `${id}:${i}`)));
      setPlaylists((pls) => pls.map((p) => (p.id === id ? { ...p, itemCount: items.length } : p)));
      syncQueue(id, items.map((it) => it.key));
      return items.length;
    } catch {
      if (id === selRef.current) setList([]);
      return 0;
    }
  }, [syncQueue]);

  const loadPlaylists = useCallback(async () => {
    if (!inTauri) return null;
    try {
      const pls = (await invoke("playlists_list", {})) as PlaylistDto[];
      const sel = selRef.current;
      setPlaylists(pls.map((p) => ({ id: p.id, title: nfc(p.title), isCurrent: p.id === sel, itemCount: p.itemCount })));
      if (!sel && pls.length) {
        setSelected(pls[0].id);
        selRef.current = pls[0].id;
        return pls[0].id;
      }
      return sel;
    } catch {
      return null;
    }
  }, []);

  const refresh = useCallback(async () => {
    const id = await loadPlaylists();
    if (id) await loadList(id);
  }, [loadPlaylists, loadList]);

  // Fetch a playlist's paths from the store (used to build the engine queue).
  const pathsOf = useCallback(async (id: string): Promise<string[]> => {
    if (!inTauri) return [];
    try {
      return await invoke<string[]>("playlists_paths", { id });
    } catch {
      return [];
    }
  }, []);

  // Load `id`'s paths into the engine queue and play `i`.
  const play = useCallback(
    async (id: string, i: number) => {
      const paths = await pathsOf(id);
      if (!paths.length) return;
      manuallyPaused.current = false;
      reopenWhenPlaying.current = false;
      autoPausedByLoss.current = false;
      // Always (re)load the queue before PlayAt. The engine can be restarted behind
      // our back — e.g. switching to the foobar2000 backend shuts it down — and then
      // its queue is empty while our cached owner still matched, giving
      // "PlayAt(i) out of range" (2026-11-27). PlayAt starts a new track anyway, so
      // re-sending the queue costs nothing audible.
      queueOwner.current = id;
      queuePaths.current = paths;
      send({ type: "setQueue", paths });
      setPlayingPl(id);
      playingIdxRef.current = i;
      setPlayingIdx(i);
      send({ type: "playAt", index: i });
    },
    [pathsOf, send],
  );

  // Transport keys. If the engine had to be restarted (e.g. after the foobar2000
  // backend shut it down) its queue is empty: reload it and play the intended track.
  const transport = useCallback(
    async (type: "play" | "pause" | "next" | "prev") => {
      if (!inTauri) return;
      const fresh = await invoke<boolean>("engine_send", { cmd: { type } }).catch(() => false);
      if (!fresh) return;
      if (type === "pause") {
        // A fresh engine is idle: show that instead of a stale "playing".
        setState("stopped");
        return;
      }
      const id = queueOwner.current ?? selRef.current;
      if (!id) return;
      const n = (await pathsOf(id)).length;
      if (!n) return;
      const cur = Math.max(0, playingIdxRef.current);
      const i = type === "next" ? Math.min(n - 1, cur + 1) : type === "prev" ? Math.max(0, cur - 1) : cur;
      await play(id, i);
    },
    [pathsOf, play],
  );

  // Re-open the output on `cfg` (a different device / mode / DSD mode) WITHOUT losing
  // the user's place: restart the engine on the new endpoint and, if it was playing,
  // reload the queue and resume the current track at its position. The Windows default
  // is never changed. Used by two paths that must both switch the sound immediately:
  //   * the user changing the output device in Settings and pressing Apply (A1 — the
  //     engine opens its device once at start, so without this a device change only
  //     took effect on the next restart and sound stayed on the old endpoint);
  //   * the hot-plug watcher: the saved device returned, or the followed Windows
  //     default changed (`resolve_device` now finds the right endpoint).
  // Mirrors foobar2000, which re-opens its output immediately on a device change.
  const reopenOutput = useCallback(async (cfg?: { deviceId: string; mode: string; dsdMode: string }, resume = false) => {
    if (!inTauri) return;
    if (manuallyPaused.current) {
      reopenWhenPlaying.current = true;
      return;
    }
    let next = cfg;
    if (!next) {
      next = { deviceId: "", mode: "exclusive", dsdMode: "auto" };
      try {
        const s = JSON.parse(localStorage.getItem("tt.settings") || "{}");
        next = { deviceId: s.deviceId || "", mode: s.mode === "shared" ? "shared" : "exclusive", dsdMode: s.dsdMode || "auto" };
      } catch { /* use defaults */ }
    }
    // Only re-open when the native engine is actually up; otherwise the next play
    // starts it on the freshly-saved settings anyway (no spurious device open).
    const running = await invoke<boolean>("engine_running", {}).catch(() => false);
    if (!running) return;
    if (manuallyPaused.current) {
      reopenWhenPlaying.current = true;
      return;
    }
    const wasPlaying = stateRef.current === "playing" || resume;
    const id = queueOwner.current ?? selRef.current;
    const idx = Math.max(0, playingIdxRef.current);
    const at = posRef.current;
    await invoke("engine_start", { config: next }).catch(() => {}); // tears down + re-opens on `next`
    if (id && wasPlaying) {
      // Resume the SAME track at its position on the new device. Send the commands in a
      // strict AWAITED order (setQueue → playAt → seek) so the seek lands AFTER the track
      // is queued and started — firing them concurrently let the seek race the playAt and
      // playback restarted at 0 instead of keeping position (ux-004 A1, keeping position).
      const paths = await pathsOf(id);
      if (paths.length) {
        queueOwner.current = id;
        queuePaths.current = paths;
        setPlayingPl(id);
        setPlayingIdx(idx);
        await invoke("engine_send", { cmd: { type: "setQueue", paths } }).catch(() => {});
        await invoke("engine_send", { cmd: { type: "playAt", index: idx } }).catch(() => {});
        if (at > 0.5) {
          // Wait until the new track is actually PLAYING before seeking: the webview sends
          // the seek in seconds and the Rust side converts it with the engine's source
          // rate, which is 0 on a freshly-restarted engine until the Track event lands —
          // seeking too early converted to frame 0 and restarted playback (ux-004 A1).
          const t0 = Date.now();
          while (Date.now() - t0 < 5000) {
            const st = await invoke<{ state: string }>("engine_status", {}).catch(() => null);
            if (st?.state === "playing") break;
            await new Promise((r) => setTimeout(r, 80));
          }
          await invoke("engine_send", { cmd: { type: "seek", seconds: at } }).catch(() => {});
        }
      }
    }
  }, [pathsOf]);

  // Subscribe to the engine event stream and map events onto React state.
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
          if (ev.state === "stopped") setLevel(null); // rest the needles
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
          // Derive the playing index from the queue the engine is playing.
          const idx = queuePaths.current.indexOf(ev.path);
          if (idx >= 0) {
            playingIdxRef.current = idx;
            setPlayingIdx(idx);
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
          // Not an error: the engine fell back to the default device because the saved
          // one was missing AT START (case 2 at launch). Friendly info toast + status;
          // playback proceeds on the default, so no state change.
          setStatus(ev.message);
          setLastNotice((n) => ({ message: ev.message, seq: (n?.seq ?? 0) + 1 }));
          break;
        case "deviceLost":
          // ux-005 #4 case 1: the device was unplugged mid-stream → PAUSE, keeping
          // position (NOT stop/error), so plugging it back resumes from the same spot.
          // Remember it was auto-paused so a manual Play re-opens on an available device.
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
        case "deviceReturned":
          // ux-005 #4 cases 3 & 4: the saved device is back → switch playback to it and
          // keep going (whether we were paused by the unplug or playing on the fallback).
          setStatus(ev.message);
          setLastNotice((n) => ({ message: ev.message, seq: (n?.seq ?? 0) + 1 }));
          const interrupted = autoPausedByLoss.current;
          autoPausedByLoss.current = false;
          void reopenOutput(undefined, interrupted);
          break;
        case "deviceOpened":
          // The engine opened a concrete endpoint — record where audio actually plays (A1).
          setOpenDevice({ id: ev.deviceId, name: ev.deviceName });
          break;
        case "error": {
          const msg = friendlyEngineError(ev.message);
          setStatus(msg);
          // A device going away mid-playback pauses rather than leaving a stale
          // "playing" state (the stream is already gone).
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

    // Probe the engine/store so `connected` and the playlist pane fill in even
    // before the first event arrives.
    void invoke("engine_running", {})
      .then(() => setConnected(true))
      .catch(() => {});
    void refresh();

    return () => {
      alive = false;
      if (unlisten) unlisten();
    };
  }, [loadArt, refresh, reopenOutput]);

  return {
    connected,
    status,
    state,
    track,
    position: pos,
    duration: dur,
    // Endpoint (device) volume - see `endpoint_volume_*`; never touches the samples.
    volume,
    // The endpoint audio is actually playing on (A1); null until a device opens.
    openDevice,
    art: connected && track ? art : null,
    playlists,
    selected,
    list,
    current: playingPl && playingPl === selected ? playingIdx : -1,
    playPause: () => {
      // ux-005 #4 case 2: pressing Play while auto-paused by an unplug re-opens on
      // whatever device is now available (the saved one is still gone → the engine
      // falls back to the default), keeping position — instead of trying to resume on
      // the dead endpoint. Any other Play/Pause is the normal transport.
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
      setPos(s); // optimistic; the next position event confirms it
      send({ type: "seek", seconds: s });
    },
    setVolume: (v) => {
      setVolumeState(v);
      if (inTauri) void invoke("endpoint_volume_set", { deviceId: volDevice(), level: v }).catch(() => {});
    },
    playAt: (i) => {
      if (selected) void play(selected, i);
    },
    selectPlaylist: async (id) => {
      setSelected(id);
      selRef.current = id; // waitForItems right after must already see this playlist
      setPlaylists((pls) => pls.map((p) => ({ ...p, isCurrent: p.id === id })));
      await loadList(id);
    },
    newPlaylist: async (title) => {
      if (!inTauri) return null;
      try {
        const id = (await invoke("playlists_create", { title })) as string;
        setSelected(id);
        selRef.current = id;
        await loadPlaylists();
        await loadList(id);
        return id;
      } catch {
        return selRef.current;
      }
    },
    removeItems: async (idx) => {
      const id = selRef.current;
      if (!id) return;
      await invoke("playlists_remove", { id, indices: idx }).catch(() => {});
      await loadList(id);
    },
    deletePlaylist: async (id) => {
      if (!inTauri) return;
      await invoke("playlists_delete", { id });
      if (queueOwner.current === id) {
        syncQueue(id, []);
        queueOwner.current = null;
        queuePaths.current = [];
      }
      if (selRef.current === id) {
        selRef.current = null;
        setSelected(null);
      }
      const next = await loadPlaylists();
      const target = next ?? selRef.current;
      if (target) await loadList(target);
      else setList([]);
    },
    moveItem: async (from, to) => {
      const id = selRef.current;
      if (!id || from === to) return;
      await invoke("playlists_reorder", { id, from, to }).catch(() => {});
      await loadList(id);
    },
    clearPlaylist: async () => {
      const id = selRef.current;
      if (!id) return;
      await invoke("playlists_clear", { id }).catch(() => {});
      await loadList(id);
    },
    refresh,
    // A1: re-open the output on a new device/mode/DSD without losing the user's place.
    reopenOutput,
    waitForItems: async (atLeast) => {
      const id = selRef.current;
      return !!id && (await loadList(id)) >= atLeast;
    },
    // Find the Default Playlist, or create an empty one (without selecting it),
    // mirroring FoobarBackend so the Default Playlist startup rules are identical.
    ensureDefault: async () => {
      if (!inTauri) return null;
      try {
        let pls = (await invoke("playlists_list", {})) as PlaylistDto[];
        let def = pls.find((p) => isDefault(p.title));
        if (!def) {
          await invoke("playlists_create", { title: "Default Playlist" });
          pls = (await invoke("playlists_list", {})) as PlaylistDto[];
          def = pls.find((p) => isDefault(p.title));
        }
        return def ? { id: def.id, count: def.itemCount } : null;
      } catch {
        return null;
      }
    },
    clearById: async (id) => {
      await invoke("playlists_clear", { id }).catch(() => {});
      if (id === selRef.current || id === queueOwner.current) await loadList(id);
    },
    playIn: (id, i) => void play(id, i),
    playingPlaylist: playingPl,
    lastError,
    lastNotice,
    // Forward-looking fields the native engine fills in (P4+).
    format,
    bitPerfect,
    underruns,
    level,
  };
}

// Alias so callers can `import { useNative }` symmetrically with `useFoobar`.
export const useNative = useNativeBackend;
