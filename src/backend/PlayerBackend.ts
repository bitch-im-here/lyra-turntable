// The interface the UI depends on. Two implementations live behind it (ADR-001):
// FoobarBackend (foobar2000 + Beefweb, today's path) and, from P4, NativeBackend.
// The UI (App.tsx, Turntable.tsx) must only ever speak this surface.

// `key` is a unique React list key (`playlistId:index` for list rows, so duplicate paths
// stay distinct). `path` is the track's real file path when known (native backend) — used
// both to match cached quality verdicts for the playlist-row pill (ux-005 #3) and by the
// ReplayGain panel to scan / resolve / write tags (dsp-ui-001). `path` is absent for
// streams / the foobar2000 backend, which carries no local path here.
export type Track = { title: string; artist: string; album: string; length: number; key: string; path?: string };
export type Playlist = { id: string; title: string; isCurrent: boolean; itemCount: number };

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
  selected: string | null;   // playlist shown (= foobar2000's active playlist, where /add puts files)
  list: Track[];
  current: number;           // index of the playing track in the shown playlist, -1 if it plays elsewhere
  playPause: () => void;
  next: () => void;
  prev: () => void;
  seek: (sec: number) => void;
  setVolume: (v: number) => void;
  playAt: (i: number) => void;
  selectPlaylist: (id: string) => Promise<void>;
  newPlaylist: (title: string) => Promise<string | null>;
  removeItems: (idx: number[]) => Promise<void>;
  // Move one item (drag-to-reorder). Optional: backends without it disable dragging.
  moveItem?: (from: number, to: number) => Promise<void>;
  // Delete a whole playlist (not the Default Playlist). Optional: Lyra backend only.
  deletePlaylist?: (id: string) => Promise<void>;
  // Last playback error with a counter so the same message can be shown again.
  lastError?: { message: string; seq: number } | null;
  // Last friendly, non-error notice (e.g. "device not connected — playing on …"),
  // with a counter so the same message can be re-shown. Native backend only.
  lastNotice?: { message: string; seq: number } | null;
  clearPlaylist: () => Promise<void>;
  // Re-open the output on a new device/mode/DSD mode without losing the user's place
  // (A1). Native backend only; foobar2000 re-opens its own output on a device change.
  reopenOutput?: (cfg?: { deviceId: string; mode: string; dsdMode: string }) => Promise<void>;
  // The endpoint audio is actually playing on (A1). Native backend only; null until a
  // device opens. Drives the "Playing on …" line so the UI tells the truth.
  openDevice?: { id: string; name: string } | null;
  refresh: () => Promise<void>;
  waitForItems: (atLeast: number, ms?: number) => Promise<boolean>;
  ensureDefault: () => Promise<{ id: string; count: number } | null>;
  clearById: (id: string) => Promise<void>;
  playIn: (id: string, i: number) => void;
  playingPlaylist: string | null;
  // Forward-looking fields for the native engine (P4+). FoobarBackend leaves them unset.
  format?: string | null;    // e.g. "FLAC 24/96 → 24/96"
  bitPerfect?: boolean;
  underruns?: number;
  // Live stereo output level for the VU meters (feat-ui-002). Linear 0..1,
  // read non-destructively from the PCM going to the device (bit-perfect kept).
  // Unset on the foobar backend; null between meter events (needles rest).
  level?: MeterLevel | null;
};

// One VU metering sample: per-channel peak + RMS, linear 0..1 [L, R].
export type MeterLevel = { peakL: number; peakR: number; rmsL: number; rmsR: number };

// Backward-compat alias so older `import type { PlayerView }` keeps working.
export type PlayerView = PlayerBackend;

// Normalize text to NFC (precomposed) before it reaches the UI. Tags can arrive in
// NFD (decomposed) form — e.g. "Yến" as y + combining marks — which some fonts/
// renderers show as "Yê´n". NFC composes them to the precomposed code points the
// bundled fonts render cleanly. Safe no-op for already-composed or ASCII text.
export const nfc = (s: string | null | undefined): string => (s ? s.normalize("NFC") : s ?? "");

// foobar2000 names its scratch playlist "Default" (older) or "Default Playlist"
export const isDefault = (title: string) => /^default( playlist)?$/i.test(title.trim());

export const BASE = "http://localhost:8880";
