import { fileName } from "../../shared/lib/format";

// Soulseek plugin (slsk-ui) — shared types + the IO seam.
//
// The Soulseek screen talks to the Rust backend (`src-tauri/src/soulseek.rs`)
// through an injectable `SlskIo` object: the real one wraps Tauri `invoke` /
// `listen` / the folder picker; component tests pass a mock (no network, no slskd,
// no credentials — see the hard rules in the task). All payload shapes mirror what
// the backend emits (camelCase); see the p9 backend report.

export type SoulseekStatus = {
  enabled: boolean; // plugin on (sidecar supervised)
  running: boolean; // slskd answered an authed request
  slskdVersion: string; // "0.26.2"
  serverState: string | null; // e.g. "Connected, LoggedIn" | "None" (no creds)
  hasCredentials: boolean;
  username: string | null; // stored Soulseek username (never the password)
  downloadsDir: string | null;
  pid: number | null;
};

export type EnableConfig = {
  webPort?: number;
  listenPort?: number;
  downloadsDir?: string;
  shares?: string[];
};

export type SearchFilters = {
  formats?: string[]; // ["flac","dsf","dff"] (lowercase, no dot)
  losslessOnly?: boolean;
  minBitDepth?: number;
  minSampleRate?: number; // Hz
};

export type ResultFile = {
  filename: string; // FULL remote path — pass THIS back to download()
  name: string; // basename for display
  format: string; // "FLAC" / "DSF" / ...
  size: number;
  bitRate?: number;
  bitDepth?: number;
  sampleRate?: number;
  length?: number; // seconds
  isVariableBitRate?: boolean;
};

export type ResultFolder = { folder: string; files: ResultFile[] };

export type ResultGroup = {
  username: string;
  hasFreeUploadSlot: boolean;
  queueLength: number;
  uploadSpeed: number;
  fileCount: number;
  folders: ResultFolder[];
};

export type SearchUpdate = {
  id: string;
  state: string;
  isComplete: boolean;
  responseCount: number;
  fileCount: number;
  finished: boolean; // true on the terminal emit — stop the spinner
  groups: ResultGroup[]; // already filtered + grouped — replace the list each tick
  // True when `groups` is a capped subset (the backend caps the per-emit file count
  // so a 15k-file search doesn't balloon the WebView2 renderer — mem-001). The
  // counts above are still the true totals; `groups` holds the first N files.
  truncated?: boolean;
  // Files matching the active quality filters across the WHOLE result set, computed
  // in Rust BEFORE the emit cap (mem-002). The UI shows "showing N of matchCount
  // matching files". With no filter active it equals `fileCount`.
  matchCount?: number;
};

export type Transfer = {
  id: string;
  username: string;
  filename: string;
  size: number;
  bytesTransferred: number;
  bytesRemaining: number;
  percentComplete: number; // 0..100
  averageSpeed: number; // bytes/s
  state: string; // flag string
  direction: string; // "Download"
  placeInQueue?: number;
  exception?: string;
  enqueuedAt?: string;
  startedAt?: string;
  endedAt?: string;
};

export type TransferSnapshot = { transfers: Transfer[] };

export type ImportItem = { path: string; username: string; filename: string };

// Enable progress (event `soulseek://enable`) — the setup strip reads this.
export type EnableProgress = {
  phase: "downloading" | "verifying" | "starting" | "ready" | "error";
  bytes?: number;
  total?: number;
  kind?: "download" | "port" | "auth" | "other";
  message?: string;
};

export type DownloadFileReq = { filename: string; size: number };

/** The backend seam. Real impl in `io.ts`; tests pass a mock. */
export type SlskIo = {
  status: () => Promise<SoulseekStatus>;
  enable: (cfg?: EnableConfig) => Promise<SoulseekStatus>;
  disable: () => Promise<void>;
  setCredentials: (username: string, password: string) => Promise<void>;
  search: (query: string, filters?: SearchFilters) => Promise<string>;
  /** Update the quality filters for an in-flight/finished search; re-emits from the
   *  poller's latest full result (filtered before the emit cap) — no re-search (mem-002). */
  setSearchFilters: (id: string, filters: SearchFilters) => Promise<void>;
  download: (user: string, files: DownloadFileReq[]) => Promise<string[]>;
  cancel: (id: string) => Promise<void>;
  clearFinished: () => Promise<number>;
  /** Current transfers snapshot (hydrates Downloads without waiting for the next poll). */
  transfers?: () => Promise<TransferSnapshot>;
  /** Resolved local paths for completed downloads (survives panel close/reopen/restart). */
  imports?: () => Promise<ImportItem[]>;
  /** Reveal a completed file in Explorer / open the downloads directory. */
  openFolder?: (path: string) => Promise<void>;
  /** Subscribe to an event channel; resolves to an unsubscribe fn. */
  listen: <T>(channel: string, cb: (payload: T) => void) => Promise<() => void>;
  /** Native folder picker (shares / downloads dir). Null if cancelled. */
  pickFolder: (title: string) => Promise<string | null>;
  /** Library roots offered as read-only shares (may be empty). */
  libraryRoots: () => Promise<string[]>;
};

// ---- small, pure helpers (unit-tested) ------------------------------------

/** Format-badge category + colour (design-007 verdict-pill palette). */
export type BadgeKind = "lossless" | "dsd" | "lossy";
export function badgeKind(format: string): BadgeKind {
  const f = (format || "").toLowerCase();
  if (["flac", "wav", "aiff", "aif", "alac", "ape", "wv"].includes(f)) return "lossless";
  if (["dsf", "dff", "dsd"].includes(f)) return "dsd";
  return "lossy";
}
export const BADGE_COLOR: Record<BadgeKind, string> = {
  lossless: "#2f6b3a",
  dsd: "#b08400",
  lossy: "#8a7f72",
};

// Transfer state helpers (the backend emits a flag string).
export const isComplete = (t: Transfer): boolean => t.state.includes("Completed");
export const isSucceeded = (t: Transfer): boolean => isComplete(t) && t.state.includes("Succeeded");
export const isFailed = (t: Transfer): boolean => isComplete(t) && !isSucceeded(t);
export const isActive = (t: Transfer): boolean => !isComplete(t) && t.state.includes("InProgress");
export const isQueued = (t: Transfer): boolean => !isComplete(t) && !isActive(t);
/** The live badge count on the Downloads tab = active + queued. */
export const activeCount = (ts: Transfer[]): number => ts.filter((t) => !isComplete(t)).length;

/** True when slskd is logged in to the Soulseek server. */
export const isLoggedIn = (s: SoulseekStatus | null): boolean =>
  !!s?.serverState && /loggedin/i.test(s.serverState);

/**
 * The first-run setup shows (in place of the tabs) ONLY while there are no stored
 * credentials. Once credentials exist the tabs are shown even when the plugin is
 * off — the Search tab's "not running" card and the header toggle offer "Turn on"
 * (fix-slsk R61). Credentials live in the Windows Credential Manager and survive a
 * quit/relaunch, so reopening Lyra no longer drops the user back into setup.
 */
export const needsSetup = (s: SoulseekStatus | null): boolean =>
  !s || !s.hasCredentials;

export function humanSize(bytes: number): string {
  if (!isFinite(bytes) || bytes <= 0) return "0 B";
  const u = ["B", "KB", "MB", "GB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

export function humanSpeed(bytesPerSec: number): string {
  return `${humanSize(bytesPerSec)}/s`;
}

export function humanLength(seconds?: number): string {
  if (!seconds || seconds <= 0) return "";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export type EnableError = { kind: NonNullable<EnableProgress["kind"]>; message: string };

/** Short basename for a remote (backslash) path. */
export const baseName = fileName;
