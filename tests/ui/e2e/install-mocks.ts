// P8.3b e2e — install a mocked Tauri IPC surface BEFORE the app module evaluates.
// This module is imported first by mock-entry.tsx; ES modules evaluate imports in
// order, so window.__TAURI_INTERNALS__ (and the native-backend choice) are in place
// before App.tsx reads its module-load-time `inTauri` const.
//
// Every invoked command and its args are recorded on window.__ipc so the Playwright
// specs can assert exactly which commands ran with which arguments (as the gate
// spec requires). window.__emitEngine pushes engine://event payloads to the app.
import { mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";

// Rows carry a stable id like the Rust store (never reused). Unavailable rows (drive
// gone, network location) are listed without a path and left out of the play queue.
type Dto = { title: string; artist: string; album: string; length: number; key: string; loopCount?: number; rowId?: number; available?: boolean };
let nextRow = 1;
const mk = (t: string): Dto => ({ title: t, artist: "", album: "", length: 123, key: t, loopCount: 1, rowId: nextRow++ });

// A specific DoP-capable device is pre-selected so the per-device DSD section is
// exercised deterministically (the async device-dropdown pick is covered by the
// jsdom settings.test.tsx instead).
const settings = { backend: "native", deviceId: "dev-xmos", mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true };
try { localStorage.setItem("tt.settings", JSON.stringify(settings)); } catch { /* ignore */ }

let playlists = [
  { id: "mix", title: "Mixtape", isCurrent: true, itemCount: 3 },
  { id: "eve", title: "Evening Set", isCurrent: false, itemCount: 12 },
  { id: "def", title: "Default Playlist", isCurrent: false, itemCount: 0 },
];
// A realistic 12-track playlist so the panel is not mostly empty in screenshots. Track 0
// is the long Vietnamese title Hoai hit, so the SAME track is in the list, marked current,
// in the Now-playing card and on the deck (fixture consistency, Round 5), and it still
// exercises long-title truncation in the list row.
const mkFull = (t: string, artist: string, len: number): Dto => ({ title: t, artist, album: "Evening Set", length: len, key: t });
export const EVE_PLAYING = { title: "Cò Lả Remix Yanbi , Yến Lê , T Akayz , DJ DSmall 1", artist: "Yanbi · Yến Lê", key: "co-la", length: 254 };
const items: Record<string, Dto[]> = {
  mix: [mk("Alpha Track"), mk("Bravo Song"), mk("Charlie Tune")],
  eve: [
    { title: EVE_PLAYING.title, artist: EVE_PLAYING.artist, album: "Remix", length: EVE_PLAYING.length, key: EVE_PLAYING.key },
    mkFull("Blue in Green", "Miles-style quartet", 327),
    mkFull("Köln Concert, Pt. I", "Keith-style piano", 1543),
    mkFull("So What", "Modal quintet", 562),
    mkFull("Naima", "Coltrane-style", 268),
    mkFull("Take Five", "West-coast combo", 324),
    mkFull("A Love Supreme, Pt. 1", "Spiritual jazz", 445),
    mkFull("My Favorite Things", "Soprano trio", 834),
    mkFull("Round Midnight", "Late-night sextet", 371),
    mkFull("Spain", "Fusion ensemble", 592),
    mkFull("Chameleon", "Headhunters-style", 941),
    mkFull("Birdland", "Big-band revival", 346),
  ],
  def: [],
};
for (const list of Object.values(items)) for (const t of list) t.rowId ??= nextRow++;
const devices = [
  {
    id: "dev-xmos",
    name: "XMOS USB DAC",
    isDefault: true,
    exclusiveFormats: [{ rate: 96000, format: "s24", validBits: 24 }, { rate: 192000, format: "s32", validBits: 24 }],
    dopCapable: true,
    nativeDsdRates: [],
  },
];
let endpointVolume = 0.5;
let defaultTouched = false;
let cur = { ...settings };

// dsp-ui-001: per-device crossfeed, ReplayGain settings and a live signal path so the
// Crossfeed / ReplayGain / Signal path panels render deterministically in the matrix.
const crossfeedDefault = { enabled: false, preset: "natural", cutFreqHz: 700, feedDb: -4 };
const crossfeed: Record<string, typeof crossfeedDefault> = {};
let rgSettings = { mode: "off", preampWithRgDb: 0, preampWithoutRgDb: -6, preventClipping: true };
// Soulseek plugin mock state (slsk-ui). Off by default; specs flip it via __slskSet.
let slsk: Record<string, unknown> = {
  enabled: false, running: false, slskdVersion: "0.26.2", serverState: null,
  hasCredentials: false, downloadsDir: "C:\\Users\\You\\AppData\\Roaming\\com.hoai.turntable\\soulseek\\downloads", pid: null,
};
let slskLastCfg: Record<string, unknown> | null = null;
// Library roots the share picker offers (slsk-polish task 1). Empty by default (no
// scans / playlists in most specs → just "+ Add a folder to share…"); specs that want
// the picker populated set them via window.__slskSetRoots.
let slskRoots: string[] = [];
function signalPath() {
  const eqOn = false;
  const cf = crossfeed[cur.deviceId] ?? crossfeed[""] ?? crossfeedDefault;
  const cfOn = cf.enabled;
  const rgOn = rgSettings.mode !== "off";
  // Option B: ReplayGain is applied as digital gain (processed) whenever it is on.
  const processed = eqOn || cfOn || rgOn;
  return {
    bitPerfect: !processed,
    stages: [
      { name: "Source", format: "FLAC 24/96", detail: null, quality: "bitPerfect" },
      { name: "Decoder", format: null, detail: "Symphonia", quality: "bitPerfect" },
      { name: "ReplayGain", format: null, detail: rgOn ? "digital -6.2 dB" : "off", quality: rgOn ? "processed" : "off" },
      { name: "EQ", format: null, detail: eqOn ? "active" : "off", quality: eqOn ? "processed" : "off" },
      { name: "Crossfeed", format: null, detail: cfOn ? "Natural" : "off", quality: cfOn ? "processed" : "off" },
      { name: "Output", format: "24/96", detail: "WASAPI exclusive", quality: "bitPerfect" },
      { name: "Device", format: null, detail: "XMOS USB DAC", quality: processed ? "processed" : "bitPerfect" },
    ],
  };
}

// fix-ux-003 test support. Default-empty so existing specs are unaffected; the journeys
// spec sets these via the helpers below to exercise folders, drag-drop and the cached
// Library restore (B3/B4/B6).
//   __folders:   folder path -> the audio files inside it (so playlists_add expands it,
//                mirroring the Rust expand_paths; a folder is NEVER added as one item).
//   scannedCache: cached (path, verdict) rows quality_cached_results returns (B3 restore).
//   __mockDialog: when true, the file/folder pickers return fixtures instead of null.
const folders: Record<string, string[]> = {};
let scannedCache: { path: string; verdict: string }[] = [];
(window as unknown as { __folders: typeof folders }).__folders = folders;
const AUDIO_EXT = /\.(flac|wav|wave|aif|aiff|mp3|m4a|mp4|aac|alac|ogg|oga|opus|ape|wv|mpc|dsf|dff)$/i;
// Expand any folder paths in `paths` to their files (natural order as registered),
// keep plain files — the same contract as the Rust `expand_paths` (fix-ux-003 B4/B5).
function expandPaths(paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    if (folders[p]) out.push(...folders[p]);
    else out.push(p);
  }
  return out;
}

type Call = { cmd: string; args: Record<string, unknown> };
(window as unknown as { __ipc: Call[] }).__ipc = [];

mockIPC((cmd, args: Record<string, unknown> = {}) => {
  // Only record app commands, not the Tauri plugin plumbing.
  if (!cmd.startsWith("plugin:")) (window as unknown as { __ipc: Call[] }).__ipc.push({ cmd, args });
  switch (cmd) {
    case "settings_get": return cur;
    case "settings_set": cur = { ...cur, ...args.settings as Partial<typeof cur> }; return null;
    case "default_touched_get": return defaultTouched; // R5: Default-Playlist keep flag (settings.json)
    case "default_touched_set": defaultTouched = args.touched as boolean; return null;
    case "engine_running": return true;
    case "devices": return devices;
    case "take_pending": return [];
    case "artwork_read": return null;
    case "playlists_list": return playlists.map((p) => ({ ...p, itemCount: items[p.id]?.length ?? 0 }));
    case "playlists_queue": {
      const queue = (items[args.id as string] ?? []).filter((t) => t.available !== false);
      return { rowIds: queue.map((t) => t.rowId), paths: queue.map((t) => t.key), loops: queue.map((t) => t.loopCount ?? 1) };
    }
    case "playlists_items": return (items[args.id as string] ?? []).map((t) => (t.available === false ? { ...t, key: "" } : t));
    case "playlists_create": {
      const id = "pl" + (playlists.length + 1);
      playlists = [...playlists, { id, title: args.title as string, isCurrent: false, itemCount: 0 }];
      items[id] = [];
      return id;
    }
    case "playlists_reorder": {
      const a = items[args.id as string] ?? [];
      const from = a.findIndex((t) => t.rowId === args.rowId);
      if (from < 0 || args.beforeRowId === args.rowId) return false;
      const [moved] = a.splice(from, 1);
      const to = args.beforeRowId == null ? a.length : a.findIndex((t) => t.rowId === args.beforeRowId);
      if (to < 0) { a.splice(from, 0, moved); return false; }
      a.splice(to, 0, moved);
      return true;
    }
    case "playlists_reorder_list": {
      const a = items[args.id as string] ?? [];
      const ids = args.rowIds as number[];
      const byId = new Map(a.map((t) => [t.rowId, t]));
      if (ids.length !== a.length || new Set(ids).size !== ids.length || ids.some((r) => !byId.has(r))) return false;
      items[args.id as string] = ids.map((r) => byId.get(r)!);
      return true;
    }
    case "playlists_set_loop": {
      const a = items[args.id as string] ?? [];
      const i = a.findIndex((t) => t.rowId === args.rowId);
      if (i < 0) return false;
      a[i] = { ...a[i], loopCount: Math.max(1, Math.min(99, Math.round((args.loopCount as number) || 1))) };
      return true;
    }
    case "playlists_remove": {
      const ids = new Set(args.rowIds as number[]);
      const before = items[args.id as string] ?? [];
      items[args.id as string] = before.filter((t) => !ids.has(t.rowId!));
      return before.length - items[args.id as string].length;
    }
    case "playlists_add": {
      // Mirror the Rust pipeline: expand folders into their audio files (fix-ux-003 B4),
      // then de-dup (feat-ui-002) — skip paths already present or repeated in the batch,
      // so a duplicate add never adds a row and a folder never becomes one bogus item.
      const id = args.id as string;
      const list = items[id] ?? (items[id] = []);
      const seen = new Set(list.map((t) => t.key));
      const before = list.length;
      const paths = expandPaths((args.paths as string[]) ?? []);
      for (const p of paths) {
        if (!seen.has(p)) { seen.add(p); list.push(mk(p)); }
      }
      return { firstRowId: paths.length ? list.find((t) => t.key === paths[0])?.rowId ?? null : null, added: list.length - before };
    }
    case "playlists_clear": items[args.id as string] = []; return null;
    case "endpoint_volume_get": return endpointVolume;
    case "endpoint_volume_set": endpointVolume = args.level as number; return null;
    case "dsd_test_play": return "C:/tmp/dop-test-dsd64.dsf";
    case "dsd_test_stop": return null;
    case "dsd_test_arm_restore": return null; // R20: crash-safe restore (persisted on disk)
    case "dsd_test_disarm_restore": return null;
    case "eq_get": return null;
    // Audio-quality analyzer (menu-001). A deterministic fake Analysis so the Quality
    // panel renders its ruler + chart + verdict + metrics for the layout matrix.
    case "quality_scanning": return false;
    case "quality_cancel": return null;
    case "quality_scan_library": return null;
    // fix-ux-003 B3: cached verdicts restored on panel-switch / restart.
    case "quality_cached_results": return scannedCache;
    case "quality_analyze_track":
      return {
        path: args.path, fileSize: 1000, mtime: 0, codec: "flac", containerExt: "flac",
        sampleRate: 96000, channels: 2, declaredBits: 24, effectiveBits: 16,
        durationSeconds: 254, analyzedSeconds: 30, fullTrack: false,
        spectrogram: { timesSec: [0, 1, 2], freqsHz: [100, 1000, 10000], db: [[-10, -20, -80], [-12, -22, -82], [-11, -21, -81]], dbMin: -90, dbMax: 0 },
        avgSpectrum: { freqsHz: [100, 1000, 10000, 22050], db: [-10, -20, -40, -75] },
        cutoffHz: 22050, cutoffConfidence: 0.9, nyquistHz: 48000, rolloffDbPerKhz: -40,
        lossy: { detected: false, shelfHz: null, kind: null, score: 0 },
        dr: 12.3, integratedLufs: -14.2, truePeakDbtp: -1.1, samplePeakDbfs: -1.5, clippedSamples: 0,
        verdict: "upsampled", verdictConfidence: 0.88, reason: "Content ends near 22 kHz but the file is declared 96 kHz — upsampled.",
        analysisMs: 42,
      };
    // dsp-ui-001 — Crossfeed (per output), ReplayGain, Signal path.
    case "crossfeed_get": return crossfeed[(args.deviceId as string) ?? ""] ?? { ...crossfeedDefault };
    case "crossfeed_set": crossfeed[(args.deviceId as string) ?? ""] = args.crossfeed as typeof crossfeedDefault; return null;
    case "replaygain_get": return rgSettings;
    case "replaygain_set": rgSettings = args.settingsIn as typeof rgSettings; return null;
    case "replaygain_resolve":
    case "replaygain_apply": {
      // The RAW measured values are always present (as after a scan), shown in the table
      // regardless of the mode; "Applied as" follows the mode. Option B: digital when on.
      const measured = { trackGainDb: -6.2, albumGainDb: -6.2, trackPeak: 0.97, albumPeak: 0.97, measured: true, capped: false, silent: false };
      return rgSettings.mode === "off"
        ? { gainDb: 0, peak: null, source: "none", basis: "none", clippingPrevented: false, linear: 1, digitalDb: 0, ...measured }
        : { gainDb: -6.2, peak: 0.97, source: "digital", basis: "album", clippingPrevented: false, linear: 0.49, digitalDb: -6.2, ...measured };
    }
    case "replaygain_scanning": return false;
    case "replaygain_cancel": return null;
    case "replaygain_scan": {
      const paths = (args.paths as string[]) ?? [];
      paths.forEach((p, i) => void emit("replaygain://progress", { done: i + 1, total: paths.length, path: p, trackGainDb: -6.2, finished: false, cancelled: false }));
      void emit("replaygain://progress", { done: paths.length, total: paths.length, path: "", trackGainDb: null, finished: true, cancelled: false });
      return paths.length;
    }
    case "replaygain_write_tags":
      return ((args.paths as string[]) ?? []).map((p) => ({ path: p, written: true, error: null }));
    case "signal_path_get": return signalPath();
    // Soulseek plugin (slsk-ui). OFF by default so the first-run setup shows; specs flip
    // it on and push mock search/transfer events via the window.__slsk* helpers below.
    // No network, no slskd, no credentials are ever used here.
    case "soulseek_status": return slsk;
    case "soulseek_enable": {
      slsk = { ...slsk, enabled: true, running: true, hasCredentials: true, username: (slsk.username as string) ?? "hoai_listens", serverState: "Connected, LoggedIn", pid: 4321 };
      if (args.cfg) slskLastCfg = args.cfg as Record<string, unknown>;
      void emit("soulseek://enable", { phase: "ready" });
      return slsk;
    }
    case "soulseek_disable": slsk = { ...slsk, enabled: false, running: false, serverState: null, pid: null }; return null;
    case "soulseek_set_credentials": slsk = { ...slsk, hasCredentials: true, username: (args.username as string) ?? "hoai_listens" }; return null;
    case "soulseek_library_roots": return slskRoots; // share-picker candidates (slsk-polish task 1); specs set via __slskSetRoots
    case "soulseek_search": return "srch-1";
    case "soulseek_set_search_filters": return null; // filtering re-emit is backend-side; specs push updates via __slskEmitSearch
    case "soulseek_download": return ["t-new"];
    case "soulseek_cancel": return null;
    case "soulseek_clear_finished": return 0;
    case "plugin:dialog|open": {
      // Gated file/folder picker fixtures (journeys spec sets __mockDialog). Returns the
      // same shapes the real plugin does: a string, or an array when `multiple`.
      if (!(window as unknown as { __mockDialog?: boolean }).__mockDialog) return null;
      const o = ((args.options as Record<string, unknown>) ?? args) as { directory?: boolean; multiple?: boolean };
      const picks = (window as unknown as { __nextPick?: string[] }).__nextPick ?? [];
      if (!picks.length) return o.directory || o.multiple ? [] : null;
      return o.multiple ? picks : picks[0];
    }
    default: return null; // engine_send, engine_shutdown, plugin:* window/webview/dialog/http, ...
  }
}, { shouldMockEvents: true });

// getCurrentWindow()/getCurrentWebview() read __TAURI_INTERNALS__.metadata, which
// mockIPC does not populate. Provide a single "main" window/webview so App.tsx's
// module-load-time getCurrentWindow() call does not throw.
const internals = (window as unknown as { __TAURI_INTERNALS__: Record<string, unknown> }).__TAURI_INTERNALS__;
internals.metadata = {
  currentWindow: { label: "main" },
  currentWebview: { windowLabel: "main", label: "main" },
};

(window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine = (payload) => {
  void emit("engine://event", payload);
};

// --- fix-ux-003 journeys-spec helpers (no-ops unless the spec calls them) ---------
type W = Window & typeof globalThis & {
  __registerFolder: (dir: string, files: string[]) => void;
  __setNextPick: (paths: string[]) => void;
  __scanResults: (rows: { path: string; verdict: string }[]) => void;
  __nextPick?: string[];
  __folders: Record<string, string[]>;
  __audioExt: RegExp;
};
const w = window as unknown as W;
w.__audioExt = AUDIO_EXT;
// Register a folder so playlists_add/drag-drop expand it to these files (B4).
w.__registerFolder = (dir, files) => { folders[dir] = files; };
// Queue what the next file/folder picker returns (B4 Add folder…/Add files…).
w.__setNextPick = (paths) => { w.__nextPick = paths; };
// Simulate a completed library scan: emit progress rows AND seed the cache that
// quality_cached_results returns, so a panel switch/restart restores them (B3).
w.__scanResults = (rows) => {
  scannedCache = rows.slice();
  rows.forEach((r, i) => void emit("quality://progress", { done: i + 1, total: rows.length, path: r.path, verdict: r.verdict, finished: false, cancelled: false }));
  void emit("quality://progress", { done: rows.length, total: rows.length, path: "", verdict: "", finished: true, cancelled: false });
};

// --- Soulseek (slsk-ui) spec helpers ----------------------------------------
type SlskW = Window & typeof globalThis & {
  __slskSet: (partial: Record<string, unknown>) => void;
  __slskEmitSearch: (update: Record<string, unknown>) => void;
  __slskEmitTransfers: (transfers: unknown[]) => void;
  __slskEmitImport: (item: Record<string, unknown>) => void;
  __slskLastCfg: () => Record<string, unknown> | null;
  __slskSetRoots: (roots: string[]) => void;
};
const sw = window as unknown as SlskW;
sw.__slskSet = (partial) => { slsk = { ...slsk, ...partial }; };
sw.__slskSetRoots = (roots) => { slskRoots = roots; };
sw.__slskEmitSearch = (update) => void emit(`soulseek://search/${(update.id as string) ?? "srch-1"}`, update);
sw.__slskEmitTransfers = (transfers) => void emit("soulseek://transfer", { transfers });
sw.__slskEmitImport = (item) => void emit("soulseek://import", item);
sw.__slskLastCfg = () => slskLastCfg;
