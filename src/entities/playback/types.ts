// The interface the UI depends on. Two implementations live behind it (ADR-001):
// FoobarBackend (foobar2000 + Beefweb) and NativeBackend (native lyra-engine).
// The UI must only ever speak this surface.

// rowId: the native store's stable row id (row actions name the row by it, never by
// its position). available: false = listed but skipped (drive gone, network location).
export type Track = { title: string; artist: string; album: string; length: number; key: string; path?: string; loopCount?: number; rowId?: number; available?: boolean };
export type Playlist = { id: string; title: string; isCurrent: boolean; itemCount: number };

export type MeterLevel = { peakL: number; peakR: number; rmsL: number; rmsR: number };

export type PlayerBackend = {
  connected: boolean;
  status: string;
  state: "playing" | "paused" | "stopped";
  track: Track | null;
  position: number;
  duration: number;
  volume: number; // 0..1
  art: string | null;
  playlists: Playlist[];
  selected: string | null;
  list: Track[];
  current: number;
  playPause: () => void;
  next: () => void;
  prev: () => void;
  seek: (sec: number) => void;
  setVolume: (v: number) => void;
  playAt: (i: number) => void;
  selectPlaylist: (id: string) => Promise<void>;
  newPlaylist: (title: string) => Promise<string | null>;
  removeItems: (idx: number[]) => Promise<void>;
  moveItem?: (from: number, to: number) => Promise<void>;
  sortItems?: (order: number[]) => Promise<void>;
  setTrackLoop?: (index: number, loopCount: number) => Promise<void>;
  loopPass?: { index: number; pass: number; total: number } | null;
  deletePlaylist?: (id: string) => Promise<void>;
  lastError?: { message: string; seq: number } | null;
  lastNotice?: { message: string; seq: number } | null;
  clearPlaylist: () => Promise<void>;
  reopenOutput?: (cfg?: { deviceId: string; mode: string; dsdMode: string }) => Promise<void>;
  openDevice?: { id: string; name: string } | null;
  refresh: () => Promise<void>;
  waitForItems: (atLeast: number, ms?: number) => Promise<boolean>;
  ensureDefault: () => Promise<{ id: string; count: number } | null>;
  clearById: (id: string) => Promise<void>;
  playIn: (id: string, i: number) => void;
  playRowIn?: (id: string, rowId: number) => void;
  playingPlaylist: string | null;
  format?: string | null;
  bitPerfect?: boolean;
  underruns?: number;
  level?: MeterLevel | null;
};

export type PlayerView = PlayerBackend;

// Normalize text to NFC (precomposed) so NFD tags render with precomposed glyphs.
export const nfc = (s: string | null | undefined): string => (s ? s.normalize("NFC") : s ?? "");

// foobar2000 names its scratch playlist "Default" (older) or "Default Playlist"
export const isDefault = (title: string) => /^default( playlist)?$/i.test(title.trim());

export const BASE = "http://localhost:8880";
