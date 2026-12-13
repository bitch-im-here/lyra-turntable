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

type Dto = { title: string; artist: string; album: string; length: number; key: string };
const mk = (t: string): Dto => ({ title: t, artist: "", album: "", length: 123, key: t });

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

type Call = { cmd: string; args: Record<string, unknown> };
(window as unknown as { __ipc: Call[] }).__ipc = [];

mockIPC((cmd, args: Record<string, unknown> = {}) => {
  // Only record app commands, not the Tauri plugin plumbing.
  if (!cmd.startsWith("plugin:")) (window as unknown as { __ipc: Call[] }).__ipc.push({ cmd, args });
  switch (cmd) {
    case "settings_get": return cur;
    case "settings_set": cur = args.settings as typeof cur; return null;
    case "default_touched_get": return defaultTouched; // R5: Default-Playlist keep flag (settings.json)
    case "default_touched_set": defaultTouched = args.touched as boolean; return null;
    case "engine_running": return true;
    case "devices": return devices;
    case "take_pending": return [];
    case "artwork_read": return null;
    case "playlists_list": return playlists.map((p) => ({ ...p, itemCount: items[p.id]?.length ?? 0 }));
    case "playlists_items": return items[args.id as string] ?? [];
    case "playlists_create": {
      const id = "pl" + (playlists.length + 1);
      playlists = [...playlists, { id, title: args.title as string, isCurrent: false, itemCount: 0 }];
      items[id] = [];
      return id;
    }
    case "playlists_reorder": {
      const a = items[args.id as string];
      const [moved] = a.splice(args.from as number, 1);
      a.splice(args.to as number, 0, moved);
      return null;
    }
    case "playlists_remove": {
      const idx = new Set(args.indices as number[]);
      items[args.id as string] = items[args.id as string].filter((_, i) => !idx.has(i));
      return null;
    }
    case "playlists_add": {
      // Mirror the Rust de-dup (feat-ui-002): skip paths already in the playlist
      // and repeats within the batch, so a duplicate add never adds a row.
      const id = args.id as string;
      const list = items[id] ?? (items[id] = []);
      const seen = new Set(list.map((t) => t.key));
      for (const p of (args.paths as string[]) ?? []) {
        if (!seen.has(p)) { seen.add(p); list.push(mk(p)); }
      }
      return null;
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
    case "quality_scan_library": return 0;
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
