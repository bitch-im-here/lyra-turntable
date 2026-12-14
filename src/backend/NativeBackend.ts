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
  | { kind: "deviceReturned"; message: string; resume?: boolean }
  | { kind: "deviceLost"; message: string }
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
  | { type: "setQueue"; paths: string[] };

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
  };
}

// NFC-normalize a playlist-item DTO's display text (title/artist/album) before it
// reaches the UI; the `key` (path) is left byte-exact so look-ups still match.
function trackFromDto(it: TrackDto, key: string): Track {
  return { title: nfc(it.title), artist: nfc(it.artist), album: nfc(it.album), length: it.length, key };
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

// The output settings the user saved (device / mode / DSD), for (re)starting the engine.
function savedOutputCfg(): { deviceId: string; mode: string; dsdMode: string } {
  try {
    const s = JSON.parse(localStorage.getItem("tt.settings") || "{}");
    return { deviceId: s.deviceId || "", mode: s.mode || "exclusive", dsdMode: s.dsdMode || "auto" };
  } catch {
    return { deviceId: "", mode: "exclusive", dsdMode: "auto" };
  }
}

// The engine's render loop lost its device (control.rs: Device("device lost")) — an
// unplug, as opposed to any other device error (ux-005).
export function isDeviceLost(message: string): boolean {
  return /device error: device lost/i.test(message);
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
  const posRef = useRef(0); // latest position (seconds), for resume-after-device-switch
  posRef.current = pos;
  const trackPath = useRef<string>(""); // current track path, for artwork fetches
  // ux-005 device loss/return. `resumePoint` = where to continue when the next Play
  // comes (set when the playing device is unplugged, or when the output re-opened while
  // paused); `lostRef` = the output device is gone, so the engine must be restarted on
  // what is available before anything plays (rule 2).
  const resumePoint = useRef<{ id: string; idx: number; at: number } | null>(null);
  const lostRef = useRef(false);
  // ux-005 rule 2: the device is still gone → restart on what is available now (the
  // engine falls back to the Windows default with a friendly "isn't connected — playing
  // on …" notice; never an error). No-op when nothing was lost.
  const restartIfLost = async () => {
    if (!lostRef.current) return;
    lostRef.current = false;
    await invoke("engine_start", { config: savedOutputCfg() }).catch(() => {});
  };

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

  const loadList = useCallback(async (id: string) => {
    if (!inTauri) return;
    try {
      const items = (await invoke("playlists_items", { id })) as TrackDto[];
      // Index-composite keys keep React list keys unique even with duplicate paths.
      setList(items.map((it, i) => trackFromDto(it, `${id}:${i}`)));
      // Keep the picker's "title · N" count in step with the list just loaded.
      setPlaylists((pls) => pls.map((p) => (p.id === id ? { ...p, itemCount: items.length } : p)));
      if (id === queueOwner.current) queuePaths.current = items.map((it) => it.key);
    } catch {
      setList([]);
    }
  }, []);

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
      const items = (await invoke("playlists_items", { id })) as TrackDto[];
      return items.map((it) => it.key);
    } catch {
      return [];
    }
  }, []);

  // Load `id`'s paths into the engine queue and play `i`.
  const play = useCallback(
    async (id: string, i: number) => {
      const paths = await pathsOf(id);
      if (!paths.length) return;
      resumePoint.current = null; // the user picked a track: no stale resume point
      await restartIfLost();
      // Always (re)load the queue before PlayAt. The engine can be restarted behind
      // our back — e.g. switching to the foobar2000 backend shuts it down — and then
      // its queue is empty while our cached owner still matched, giving
      // "PlayAt(i) out of range" (2026-11-27). PlayAt starts a new track anyway, so
      // re-sending the queue costs nothing audible.
      queueOwner.current = id;
      queuePaths.current = paths;
      send({ type: "setQueue", paths });
      setPlayingPl(id);
      setPlayingIdx(i);
      send({ type: "playAt", index: i });
    },
    [pathsOf, send],
  );

  // Start playlist `id` at track `idx` and, if `at` > 0.5 s, seek there — as a strict
  // AWAITED sequence (setQueue → playAt → wait until playing → seek) so the seek lands
  // AFTER the track is queued and started. Firing them concurrently let the seek race
  // the playAt and playback restarted at 0 (ux-004 A1). Used by the device re-open and
  // the resume-after-unplug paths (ux-005).
  const startAt = useCallback(async (id: string, idx: number, at: number) => {
    const paths = await pathsOf(id);
    if (!paths.length) return;
    const i = Math.min(Math.max(0, idx), paths.length - 1);
    queueOwner.current = id;
    queuePaths.current = paths;
    setPlayingPl(id);
    setPlayingIdx(i);
    await invoke("engine_send", { cmd: { type: "setQueue", paths } }).catch(() => {});
    await invoke("engine_send", { cmd: { type: "playAt", index: i } }).catch(() => {});
    if (at > 0.5) {
      // Wait until the new track is actually PLAYING: the seek is converted with the
      // engine's source rate, which is 0 on a freshly-restarted engine until the Track
      // event lands — seeking too early went to frame 0 (ux-004 A1).
      const t0 = Date.now();
      while (Date.now() - t0 < 5000) {
        const st = await invoke<{ state: string }>("engine_status", {}).catch(() => null);
        if (st?.state === "playing") break;
        await new Promise((r) => setTimeout(r, 80));
      }
      setPos(at);
      await invoke("engine_send", { cmd: { type: "seek", seconds: at } }).catch(() => {});
    }
  }, [pathsOf]);

  // Transport keys. If the engine had to be restarted (e.g. after the foobar2000
  // backend shut it down) its queue is empty: reload it and play the intended track.
  const transport = useCallback(
    async (type: "play" | "pause" | "next" | "prev") => {
      if (!inTauri) return;
      const rp = resumePoint.current;
      if (rp) {
        // Paused by an unplug (or the output re-opened while paused): the engine has no
        // live stream/queue for this track. Continue from the remembered place.
        if (type === "pause") return; // already paused
        const n = (await pathsOf(rp.id)).length;
        if (!n) return;
        // Next on the last track: nothing after it — stay paused (don't replay it from 0).
        if (type === "next" && rp.idx + 1 >= n) return;
        resumePoint.current = null;
        await restartIfLost();
        const i = type === "next" ? Math.min(n - 1, rp.idx + 1) : type === "prev" ? Math.max(0, rp.idx - 1) : Math.min(rp.idx, n - 1);
        await startAt(rp.id, i, type === "play" && i === rp.idx ? rp.at : 0);
        return;
      }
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
    [pathsOf, play, startAt],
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
  const reopenOutput = useCallback(async (cfg?: { deviceId: string; mode: string; dsdMode: string }, opts?: { resume?: boolean }) => {
    if (!inTauri) return;
    const next = cfg ?? savedOutputCfg();
    // Only re-open when the native engine is actually up; otherwise the next play
    // starts it on the freshly-saved settings anyway (no spurious device open).
    const running = await invoke<boolean>("engine_running", {}).catch(() => false);
    if (!running) return;
    // Where the user is: a remembered resume point (paused by an unplug) wins over the
    // live refs, which may already have been reset by the engine's "stopped".
    const rp = resumePoint.current;
    const wasPlaying = stateRef.current === "playing" && !lostRef.current;
    const wasPaused = stateRef.current === "paused" || rp != null;
    const id = rp?.id ?? queueOwner.current ?? selRef.current;
    const idx = rp?.idx ?? Math.max(0, playingIdxRef.current);
    const at = rp?.at ?? posRef.current;
    await invoke("engine_start", { config: next }).catch(() => {}); // tears down + re-opens on `next`
    lostRef.current = false;
    if (!id) return;
    if (wasPlaying || opts?.resume) {
      // Keep playing (rule 3) / resume after the unplug (rule 4) at the same place.
      resumePoint.current = null;
      await startAt(id, idx, at);
    } else if (wasPaused) {
      // User-paused: stay paused on the new device; the next Play continues here.
      // (Before ux-005 a re-open while paused started playback — surprising.)
      resumePoint.current = { id, idx, at };
      setState("paused");
    }
  }, [startAt]);

  // ux-005 rule 1: the device audio was playing on was unplugged → pause and remember
  // the place. Idempotent: the watcher's notice and the engine's own "device lost"
  // error can both arrive, in either order.
  const markLost = useCallback((message: string) => {
    if (!lostRef.current) {
      lostRef.current = true;
      const id = queueOwner.current ?? selRef.current;
      if (id && !resumePoint.current) {
        resumePoint.current = { id, idx: Math.max(0, playingIdxRef.current), at: posRef.current };
      }
      // The stream may still be alive for a moment (or, in a simulation, for real):
      // never let it keep playing after a loss.
      send({ type: "pause" });
    }
    setState("paused");
    setLevel(null);
    setStatus(message);
    setLastNotice((n) => ({ message, seq: (n?.seq ?? 0) + 1 }));
  }, [send]);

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
          // A device loss leaves the engine "stopped", but for the user it is paused
          // at a remembered place (ux-005) — show paused, not stopped.
          if (ev.state === "stopped" && resumePoint.current) {
            setState("paused");
            setLevel(null);
            break;
          }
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
          if (idx >= 0) setPlayingIdx(idx);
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
          // Not an error: the engine fell back to the default device (missing at start)
          // or the saved device was lost during playback. Friendly info toast + status.
          setStatus(ev.message);
          setLastNotice((n) => ({ message: ev.message, seq: (n?.seq ?? 0) + 1 }));
          break;
        case "deviceReturned":
          // The chosen device is back / new headphones became the default: switch to it
          // now (rule 3), resuming if we were paused by the unplug (rule 4).
          setStatus(ev.message);
          setLastNotice((n) => ({ message: ev.message, seq: (n?.seq ?? 0) + 1 }));
          void reopenOutput(undefined, { resume: !!ev.resume });
          break;
        case "deviceLost":
          markLost(ev.message);
          break;
        case "deviceOpened":
          // The engine opened a concrete endpoint — record where audio actually plays (A1).
          setOpenDevice({ id: ev.deviceId, name: ev.deviceName });
          break;
        case "error": {
          // The engine's render loop lost the device while we were playing (it can beat
          // the watcher's notice): that is an unplug, not an error → pause (ux-005).
          // Only the render loop's actual loss signal — an open/negotiation failure
          // ("device accepts no exclusive container …") is a real error, shown as one.
          // Paused counts too: the render thread keeps running while paused, so unplugging
          // a paused device also reports it — keep the place, never a raw error. (The
          // Rust policy only arms auto-resume for a loss while PLAYING.)
          if (isDeviceLost(ev.message) && (stateRef.current !== "stopped" || lostRef.current)) {
            markLost("The audio device was disconnected — playback paused.");
            break;
          }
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
  }, [loadArt, refresh, reopenOutput, markLost]);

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
    playPause: () => void transport(stateRef.current === "playing" ? "pause" : "play"),
    next: () => void transport("next"),
    prev: () => void transport("prev"),
    seek: (s) => {
      setPos(s); // optimistic; the next position event confirms it
      if (resumePoint.current) {
        // Paused after an unplug: no live stream — just move the resume point.
        resumePoint.current = { ...resumePoint.current, at: s };
        return;
      }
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
    // Native adds write synchronously, but poll like FoobarBackend so callers that
    // add then wait (Open-with / Default Playlist flow) keep working unchanged.
    waitForItems: async (atLeast, ms = 6000) => {
      if (!inTauri) return false;
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const id = selRef.current;
        if (id) {
          try {
            const items = (await invoke("playlists_items", { id })) as TrackDto[];
            if (items.length >= atLeast) {
              setList(items.map((it, i) => trackFromDto(it, `${id}:${i}`)));
              // Keep the picker's "title · N" count in step with the list just loaded
              // (fix-ux-003 B6: the count showed "· 0" while a row was listed because this
              // fast path updated `list` but not the playlist's itemCount).
              setPlaylists((pls) => pls.map((p) => (p.id === id ? { ...p, itemCount: items.length } : p)));
              if (id === queueOwner.current) queuePaths.current = items.map((it) => it.key);
              return true;
            }
          } catch {
            /* keep polling */
          }
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      return false;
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
      if (id === selRef.current) await loadList(id);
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
