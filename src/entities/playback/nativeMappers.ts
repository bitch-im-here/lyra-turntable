import { fileName } from "../../shared/lib/format";
import { nfc, type Track } from "./types";

const STR = {
  waiting: "Starting Lyra Engine…",
  ready: "Lyra Engine · bit-perfect",
  unknownTitle: "Unknown title",
} as const;

export const NATIVE_STATUS_WAITING = STR.waiting;

export type EngineState = "playing" | "paused" | "stopped";

export type EngineEvent =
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
  | { kind: "loopPass"; index: number; pass: number; total: number }
  | { kind: "error"; message: string };

export type PlaylistDto = { id: string; title: string; isCurrent: boolean; itemCount: number };
export type TrackDto = { title: string; artist: string; album: string; length: number; key: string; loopCount?: number; rowId?: number; available?: boolean };

// The engine play queue: the playlist's available rows in order (one store read).
export type QueueSpec = { rowIds: number[]; paths: string[]; loops: number[] };
export const EMPTY_QUEUE: QueueSpec = { rowIds: [], paths: [], loops: [] };

export type UiCommand =
  | { type: "play" | "pause" | "stop" | "next" | "prev" }
  | { type: "playAt"; index: number }
  | { type: "seek"; seconds: number }
  | { type: "setQueue" | "updateQueue"; paths: string[] }
  | { type: "syncQueueOrder"; paths: string[]; loops: number[]; currentIndex?: number }
  | { type: "setQueueLoops"; loops: number[] }
  | { type: "setTrackLoop"; index: number; loops: number };

export const baseName = fileName;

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

export function trackFromDto(it: TrackDto, key: string): Track {
  const loopCount = Math.max(1, Math.min(99, Math.round(it.loopCount ?? 1)));
  return {
    title: nfc(it.title),
    artist: nfc(it.artist),
    album: nfc(it.album),
    length: it.length,
    key,
    path: it.key || undefined,
    loopCount,
    rowId: it.rowId,
    available: it.available !== false,
  };
}

export function statusFor(badge: string | null): string {
  return badge ? `Lyra Engine · ${badge}` : STR.ready;
}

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

export function isDeviceError(message: string): boolean {
  return /endpoint with id|\{0\.0\.0\.|device error:|wasapi|audio device/i.test(message);
}
