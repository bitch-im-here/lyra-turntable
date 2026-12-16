import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow, LogicalSize, currentMonitor } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as pick, save as pickSave } from "@tauri-apps/plugin-dialog";
import { DeckColumn } from "./DeckColumn";
import { Equalizer } from "./Equalizer";
import { Dropdown } from "./Dropdown";
import { Popover } from "./Popover";
import { FeatureMenu } from "./menu/FeatureMenu";
import { FEATURES, featureForKey, type PanelId } from "./menu/features";
import { ComingSoon } from "./menu/ComingSoon";
import { SettingsPanel } from "./settings/SettingsPanel";
import { QualityTrack } from "./quality/QualityTrack";
import { QualityLibrary } from "./quality/QualityLibrary";
import { Crossfeed } from "./dsp/Crossfeed";
import { ReplayGain, isAlbumInOrder as rgAlbumInOrder, type RgMode } from "./dsp/ReplayGain";
import { SignalPathPanel } from "./dsp/SignalPath";
import { SoulseekPanel } from "./features/soulseek/SoulseekPanel";
import { usePlaylistVerdicts } from "./quality/usePlaylistVerdicts";
import { verdictMeta } from "./quality/types";
import { useLibraryScan } from "./quality/useQuality";
import { loadAppearance, saveAppearance, type Appearance } from "./appearance";
import { readPlayerSync, normalizePlayer, type PlayerPrefs } from "./player";
import { S } from "./strings";
import { type EqConfig, flatConfig } from "./eq-dsp";
import { isDefault } from "./backend/PlayerBackend";
import { useFoobar } from "./backend/FoobarBackend";
import { useNativeBackend } from "./backend/NativeBackend";

const store = {
  get: (k: string, d: string) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};
// "Default Playlist" is a scratch playlist: emptied at every start, unless the user added
// songs to it themselves. The "keep it" intent is persisted in settings.json (next to the
// playlist DB) so it can't desync from the data; localStorage is only a fast mirror.
const TOUCHED = "tt.defaultTouched";
function markDefaultTouched(touched: boolean): void {
  store.set(TOUCHED, touched ? "1" : "0");
  if (inTauri) void invoke("default_touched_set", { touched }).catch(() => {});
}

const fmt = (s: number) => {
  if (!isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60);
  return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(x).padStart(2, "0");
};
const inTauri = "__TAURI_INTERNALS__" in window;
const win = inTauri ? getCurrentWindow() : null;

// Fixed design canvas (logical px). ux-006 review-1 (Hoai 2026-12-15 22:01): the window is
// ONE FIXED SIZE (not resizable / maximizable / zoomable). The composition is laid out once
// at these design sizes and shown at a single fixed scale that fits the window; there is NO
// responsive reflow, NO user zoom, and NO wide-window elastic panel. The ONLY variation is a
// one-time uniform shrink at startup if the monitor work area is smaller than the window.
const LAYOUT = {
  titlebar: 44,
  pad: 16,          // stage inner padding around the content
  gap: 24,          // deck ↔ right-column gap (holds the drawer handle)
  deckW: 560,       // deck column — dominant (deck + VU) per the design
  panelW: 428,      // playlist card / feature panel / EQ panel width (same for every view)
  // ONE content height for every view (main, feature panels, EQ). Tall enough for the EQ
  // (kicker+title+toggle+tabs+chart+10 faders+preamp+preset+status). Keeping it constant
  // means the stage — and therefore the title bar + window controls — is at the SAME place
  // and size in every screen (R19: the controls never jump when you switch views), while the
  // deck fills it in the main/feature views.
  contentH: 828,
  railW: 56,        // notional width folded into the 1fr panel column (keeps the deck + margins fixed, ux-008)
  dockH: 58,        // M2 bottom-dock band
} as const;

// ux-008 (Hoai 2026-12-16): the app always uses the Bottom dock (M2) — the header-bar (M1) and
// side-rail (M3) styles are gone. The canvas geometry is kept EXACTLY as ux-007 had it for M2 so
// the deck and the ~16 logical-px side margins do not move:
//   • the dock makes the canvas taller (dockH).
//   • the width still reserves the (now notional) `railW` band; the right-hand column is a `1fr`
//     grid track (styles.css), so that width goes into the panel — "let the right panel column
//     take the spare px". Keeping `railW` here means the deck + the fit scale + the margins are
//     byte-identical to ux-007; the panel is simply full-width (ux-008 part 2).
//   • width is scaled by the SAME h/hBase factor as ux-007 so the (height-limited) render width,
//     and therefore the tight side margins, are unchanged.
// Collapsing the drawer DOES narrow the canvas (the panel column leaves): the deck+handle group
// is shown CENTRED as a deliberate "focus on the turntable" view with symmetric breathing room
// (R8 explicitly allows breathing room around one focal element). That is the one state whose
// side margins are NOT the tight ~16px — a deck-only view can only be centred or left with a
// dead slot; centred reads as intentional, so we centre it. The window title bar is
// window-level, so the stage height excludes it.
function stageSize(opts: { right: boolean }): { w: number; h: number } {
  const hBase = LAYOUT.contentH + LAYOUT.pad * 2;
  const h = hBase + LAYOUT.dockH;
  const wBase = LAYOUT.pad * 2 + LAYOUT.deckW + LAYOUT.gap + LAYOUT.railW + (opts.right ? LAYOUT.panelW : 0);
  // Preserve stageW/stageH so the (height-limited) render width — and the side margins — are
  // exactly as ux-007 had them for the bottom dock.
  const w = Math.round((wBase * h) / hBase);
  return { w, h };
}
const AUDIO = ["flac", "wav", "mp3", "m4a", "aac", "alac", "aiff", "aif", "ape", "wv", "ogg", "opus", "dsf", "dff", "iso", "cue"];
const PLAYLIST_EXT = ["m3u", "m3u8", "pls", "fpl", "cue"];
const fbAdd = (paths: string[]) => invoke("fb_add", { paths });
const fbCommand = (name: string) => invoke("fb_command", { name });
const baseName = (p: string) => p.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "");

// Which player drives the UI. Persisted by Settings.tsx (`settings_set` + the
// `tt.settings` localStorage mirror); P4.5 reads it to pick the backend hook.
type Backend = "foobar" | "native";
const SETTINGS_KEY = "tt.settings"; // localStorage mirror of the Rust settings file
// Synchronous first guess for the initial render (before the async `settings_get`
// confirms it). Outside Tauri there is no Rust side, so this is the only source.
// P8.4 cutover: native is the default. We come up on native unless the user has
// explicitly saved the legacy foobar2000 backend.
const readBackendSync = (): Backend => {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw && JSON.parse(raw).backend === "foobar") return "foobar";
  } catch {
    /* storage unavailable */
  }
  return "native";
};

// The Default-Playlist startup pass resolves this with the Default playlist id;
// every open/add flow awaits it. Recreated on each backend switch so the new
// backend runs its own pass.
type Ready = { promise: Promise<string | null>; resolve: (id: string | null) => void };
const makeReady = (): Ready => {
  let resolve!: (id: string | null) => void;
  return { promise: new Promise<string | null>((r) => (resolve = r)), resolve };
};

type Ask = { title: string; label: string; value: string; ok: string; done: (v: string) => void } | null;

export default function App() {
  // Backend switching (P4.5). We MOUNT BOTH hooks every render (React forbids
  // conditional hooks) and pick which one drives the UI via `backend`. The
  // "never two players" rule is enforced two ways:
  //   1. Only the SELECTED backend `p` is ever sent transport/add commands. The
  //      other backend merely polls/listens (FoobarBackend polls Beefweb; Native
  //      listens to engine events) — neither makes sound unless commanded.
  //   2. On every switch we actively STOP the backend we leave (pause foobar2000 /
  //      `engine_shutdown` the native engine), so a track left playing can't keep
  //      sounding once the other backend takes over.
  const foobarP = useFoobar();
  const nativeP = useNativeBackend();
  const [backend, setBackend] = useState<Backend>(readBackendSync);
  const p = backend === "native" ? nativeP : foobarP;
  const backendRef = useRef(backend);
  backendRef.current = backend;
  const [pinned, setPinned] = useState(false);
  const [menu, setMenu] = useState(false);
  // File menu (ux-006 #1): the dropdown is rendered in a window-level portal (Popover)
  // so no scaled-stage / title-bar `overflow:hidden` can clip it. Keyboard nav moves
  // focus between items; Esc closes back to the File button.
  const fileBtnRef = useRef<HTMLButtonElement>(null);
  const fileMenuRef = useRef<HTMLUListElement>(null);
  const moveFileFocus = (dir: 1 | -1 | "first" | "last") => {
    const list = Array.from(fileMenuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]') ?? []);
    if (!list.length) return;
    const cur = list.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (dir === "first") next = 0;
    else if (dir === "last") next = list.length - 1;
    else if (cur < 0) next = dir === 1 ? 0 : list.length - 1;
    else next = (cur + dir + list.length) % list.length;
    list[next]?.focus();
  };
  // Focus the first item when the menu opens (keyboard users land inside it).
  useEffect(() => {
    if (!menu) return;
    const t = setTimeout(() => fileMenuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]')?.focus(), 0);
    return () => clearTimeout(t);
  }, [menu]);
  const [ask, setAsk] = useState<Ask>(null);
  const [dropping, setDropping] = useState(false);
  const [toast, setToast] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Feature menu + right-panel swap (menu-001). The playlist card is the default
  // right panel; opening a feature swaps it (Equalizer keeps its own overlay). The
  // deck column always stays. Appearance (menu + chart styles) applies instantly.
  const [activePanel, setActivePanel] = useState<PanelId>("playlists");
  const libraryScan = useLibraryScan(activePanel === "library");
  const [appearance, setAppearance] = useState<Appearance>(loadAppearance);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [confirmNav, setConfirmNav] = useState<PanelId | null>(null);
  const [eqOpen, setEqOpen] = useState(false);
  const [vuMeters, setVuMeters] = useState(true);
  // ui-007: the left-column player skin (turntable / cassette + colour + meter style).
  // Persisted in the Rust settings file; read synchronously from the localStorage mirror
  // for the first paint, confirmed by `settings_get` below. Applied via Settings Apply.
  const [player, setPlayer] = useState<PlayerPrefs>(readPlayerSync);
  // ux-005 #3: cached quality verdicts for the playlist rows (small pill before the
  // duration, tooltip = reason; no pill for a not-yet-analysed file).
  const { verdictFor } = usePlaylistVerdicts();
  const [eq, setEq] = useState<EqConfig>(flatConfig);
  // DSP feature state (dsp-ui-001): the menu dot/badge follow these. Crossfeed is
  // per-output (on for the active device); ReplayGain is on when its mode ≠ off.
  const [cfOn, setCfOn] = useState(false);
  const [rgMode, setRgMode] = useState<RgMode>("off");
  // The active output the DSP panels edit (device + mode), loaded from settings and
  // kept in step when Settings applies a change (A1). Mode drives whether ReplayGain
  // can stay bit-perfect via device volume (exclusive) or falls back to digital.
  const [audioOut, setAudioOut] = useState<{ deviceId: string; deviceName: string; mode: string }>({ deviceId: "", deviceName: "", mode: "exclusive" });
  const audioOutRef = useRef(audioOut);
  audioOutRef.current = audioOut;
  const eqTimer = useRef<number | undefined>(undefined);
  const listRef = useRef<HTMLOListElement>(null);
  // Playlist card selection + drag-to-reorder (foobar2000-style: click selects, double-click plays).
  const [sel, setSel] = useState<Set<number>>(new Set());
  const anchor = useRef(-1);
  // A downloaded file to reveal in the playlist once we've navigated there and the
  // Default Playlist's rows have loaded (Soulseek "Show in Library", slsk-polish task 2).
  const [revealPath, setRevealPath] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ from: number; over: number } | null>(null);
  const press = useRef<{ i: number; y: number; id: number } | null>(null);
  const justDragged = useRef(false);
  const pRef = useRef(p);
  pRef.current = p;

  const say = (t: string) => {
    setToast(t);
    setTimeout(() => setToast((x) => (x === t ? "" : x)), 2600);
  };

  // Open a feature in the right panel. Equalizer keeps its full overlay (deck left,
  // EQ panel right) — opening it is the same "feature open, deck stays" shape.
  // Guard against losing unsaved Settings when navigating away (R14).
  const selectPanel = (id: PanelId) => {
    setMenu(false);
    if (id === "equalizer") { setEqOpen(true); return; }
    // Guard unsaved changes when leaving a panel that has an Apply bar (the app's
    // Settings, or the Soulseek Settings tab — both report via onDirty→settingsDirty).
    if ((activePanel === "settings" || activePanel === "soulseek") && settingsDirty && id !== activePanel) { setConfirmNav(id); return; }
    setEqOpen(false);
    // Clicking the Playlists item while its card is collapsed re-opens the card (A4):
    // the item is inactive when collapsed (`menuActive`), and clicking it again brings
    // the card back and re-activates it. Navigating to Playlists FROM a feature panel
    // preserves the user's card state (it does not force the card open — doing so in the
    // M3 rail layout put an open card over the drawer handle).
    if (id === "playlists" && activePanel === "playlists") setShowList(true);
    setActivePanel(id);
  };
  const selectRef = useRef(selectPanel);
  selectRef.current = selectPanel;
  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  const eqOpenRef = useRef(eqOpen);
  eqOpenRef.current = eqOpen;

  // Appearance applies instantly and persists (design-005: no restart).
  const changeAppearance = useCallback((patch: Partial<Appearance>) => {
    setAppearance((a) => ({ ...a, ...patch }));
    saveAppearance(patch);
  }, []);

  // --- Fixed-size layout (ux-006 review-1, Hoai 2026-12-15 22:01) -----------------
  // The whole app is ONE fixed design composition (the ".stage") shown at a SINGLE fixed
  // scale that fits the window — scale = min(w/W, (h-titlebar)/H) — and centred. There is
  // NO user zoom and NO responsive reflow. The window is a fixed size (tauri.conf
  // resizable:false / maximizable:false), so winW/winH only ever change for the one-time
  // startup shrink when the monitor work area is smaller than the window (handled below).
  const [winH, setWinH] = useState<number>(() => (typeof window === "undefined" ? 760 : window.innerHeight));
  const [winW, setWinW] = useState<number>(() => (typeof window === "undefined" ? 948 : window.innerWidth));
  useEffect(() => {
    const onResize = () => { setWinH(window.innerHeight); setWinW(window.innerWidth); };
    onResize();
    addEventListener("resize", onResize);
    return () => removeEventListener("resize", onResize);
  }, []);
  // Disable ALL zoom (Hoai: no Ctrl +/- / 0, no Ctrl+wheel, no browser zoom). Swallow the
  // gestures so the WebView never scales the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (["+", "=", "-", "_", "0"].includes(e.key) || ["NumpadAdd", "NumpadSubtract", "Numpad0"].includes(e.code)) e.preventDefault();
    };
    const onWheel = (e: WheelEvent) => { if (e.ctrlKey || e.metaKey) e.preventDefault(); };
    addEventListener("keydown", onKey);
    addEventListener("wheel", onWheel, { passive: false });
    return () => { removeEventListener("keydown", onKey); removeEventListener("wheel", onWheel); };
  }, []);

  // Confirm the persisted backend choice from the Rust settings file (the initial
  // render used the localStorage mirror). A restart thus honours the saved choice.
  useEffect(() => {
    if (!inTauri) return;
    void invoke<{ backend?: string; vuMeters?: boolean; playerStyle?: string; cassetteColour?: string; meterStyle?: string }>("settings_get")
      .then((s) => {
        setBackend(s?.backend === "foobar" ? "foobar" : "native");
        if (s && typeof s.vuMeters === "boolean") setVuMeters(s.vuMeters);
        if (s) setPlayer(normalizePlayer(s));
      })
      .catch(() => {});
  }, []);

  // Load the persisted EQ on start. The engine lazy-starts from the same settings,
  // so the badge already reflects it; this just fills the Equalizer panel.
  useEffect(() => {
    if (!inTauri) return;
    void invoke<EqConfig>("eq_get")
      .then((cfg) => cfg && setEq({ ...flatConfig(), ...cfg }))
      .catch(() => {});
  }, []);

  // Load the active output (device + mode) and the DSP on-states (crossfeed per
  // device, ReplayGain mode) so the menu dots and the panels are right from first
  // paint. Re-read on backend switch (the native engine owns the device).
  useEffect(() => {
    if (!inTauri) return;
    void invoke<{ deviceId?: string; deviceName?: string; mode?: string }>("settings_get")
      .then((s) => {
        const deviceId = s?.deviceId ?? "";
        setAudioOut({ deviceId, deviceName: s?.deviceName ?? "", mode: s?.mode ?? "exclusive" });
        void invoke<{ enabled: boolean }>("crossfeed_get", { deviceId: deviceId || null })
          .then((c) => setCfOn(!!c?.enabled)).catch(() => {});
      })
      .catch(() => {});
    void invoke<{ mode?: RgMode }>("replaygain_get")
      .then((r) => setRgMode((r?.mode as RgMode) ?? "off")).catch(() => {});
  }, [backend]);

  // Apply ReplayGain for the current track so the deck badge + signal path reflect it
  // live (ADR-021). Option B (Hoai 2026-12-15): leveling is realized as DIGITAL gain in
  // the float DSP stage — not bit-perfect. So we resolve with `deviceVolumeAvailable:
  // false`: `replaygain_apply` records the source as "digital" and pushes the gain to the
  // engine (`SetGain`), the deck badge turns amber and the signal path shows "digital gain
  // −X dB" (never "via volume"). Device-volume (bit-perfect) leveling is backlog/planned.
  const applyRgForTrack = useCallback(async () => {
    if (!inTauri || backendRef.current !== "native") return;
    const path = pRef.current.track?.path;
    if (!path) return;
    const tracks = pRef.current.list.map((t) => ({ title: t.title, path: t.path ?? "", album: t.album || undefined }));
    await invoke("replaygain_apply", {
      path,
      isAlbumInOrder: rgAlbumInOrder(tracks),
      deviceVolumeAvailable: false,
    }).catch(() => { /* unreadable file / engine not up */ });
  }, []);
  // Re-apply on every track change (native backend) so RG follows the queue.
  useEffect(() => { void applyRgForTrack(); }, [p.track?.path, applyRgForTrack]);

  // Edit the EQ: update the UI at once, and debounce the persist + live-apply so a
  // fader drag does not spam `eq_set` (each call re-tunes the engine off the RT path).
  const applyEq = useCallback((next: EqConfig) => {
    setEq(next);
    if (!inTauri) return;
    window.clearTimeout(eqTimer.current);
    eqTimer.current = window.setTimeout(() => {
      void invoke("eq_set", { eq: next }).catch(() => {});
    }, 80);
  }, []);

  // AutoEQ import: pick a ParametricEq.txt and read its text (Rust side).
  const importEqFile = useCallback(async (): Promise<string | null> => {
    if (!inTauri) return null;
    const r = await pick({ multiple: false, title: "Import AutoEQ ParametricEq.txt", filters: [{ name: "AutoEQ", extensions: ["txt"] }] });
    if (typeof r !== "string") return null;
    return await invoke<string>("eq_read_text", { path: r }).catch(() => null);
  }, []);

  // On every backend switch, STOP the backend we are leaving so two players never
  // produce sound at once (non-negotiable). Leaving foobar2000: pause it if it is
  // playing. Leaving native: shut the engine down and release its device.
  const prevBackend = useRef(backend);
  useEffect(() => {
    const from = prevBackend.current;
    if (from === backend) return;
    prevBackend.current = backend;
    if (from === "foobar") {
      if (foobarP.state === "playing") foobarP.playPause();
    } else {
      void invoke("engine_shutdown").catch(() => {});
    }
  }, [backend]);

  // The playlist card slides out of a drawer tab on the deck's right edge; collapsing it
  // narrows the fixed STAGE (deck + handle only) and the whole thing re-scales to fit.
  const [showList, setShowList] = useState(() => store.get("tt.showList", "1") === "1");
  // The window is a FIXED size: ux-007 (Hoai 2026-12-15 23:11) tightened it to WRAP the
  // uniform composition — 948×760 logical (was 1180×760), so the side margins are ~16 logical
  // px like the top/bottom instead of ~150px empty bands. Not resizable or maximizable
  // (tauri.conf.json). Shrunk uniformly ONCE at startup if the monitor work area is smaller,
  // so the whole composition still fits a small screen.
  const DEFW = 948, DEFH = 760;
  useEffect(() => {
    store.set("tt.showList", showList ? "1" : "0");
  }, [showList]);

  // Size the window once on start: the default, or a uniform shrink to fit a small work
  // area (keeps the 948:760 aspect so the composition just scales down, no new letterbox).
  useEffect(() => {
    if (!win) return;
    void (async () => {
      let w = DEFW, h = DEFH;
      try {
        const mon = await currentMonitor();
        if (mon && typeof mon.scaleFactor === "number" && mon.size) {
          const sf = mon.scaleFactor || 1;
          const availW = mon.size.width / sf;
          const availH = mon.size.height / sf;
          const MARGIN = 48; // leave room for the taskbar + a little breathing space
          const shrink = Math.min(1, (availW - MARGIN) / DEFW, (availH - MARGIN) / DEFH);
          if (shrink < 1) { w = Math.round(DEFW * shrink); h = Math.round(DEFH * shrink); }
        }
      } catch { /* monitor unavailable: use the default size */ }
      try { await win.setSize(new LogicalSize(w, h)); await win.center(); } catch { /* window gone */ }
    })();
  }, []);

  // Collapse / expand the playlist card: just flip the state (the stage re-fits).
  const toggleSidebar = () => setShowList((v) => !v);

  // Hold the left button and drag (past a few pixels) anywhere to MOVE the window (it is a
  // frameless, fixed-size window — no resize grips). Controls that drag on their own are
  // left alone.
  useEffect(() => {
    if (!win) return;
    const OWN_DRAG = "input,select,textarea,[role=slider],.menu,.dialog,.dd,.list";
    let start: { x: number; y: number } | null = null;
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || (e.target as Element).closest(OWN_DRAG)) return;
      start = { x: e.clientX, y: e.clientY };
    };
    const move = (e: PointerEvent) => {
      if (!start || !(e.buttons & 1)) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 5) return;
      start = null;
      void win.startDragging(); // Windows' own move loop (fixed size: move only)
    };
    const up = () => (start = null);
    const noMenu = (e: MouseEvent) => e.preventDefault();
    addEventListener("pointerdown", down);
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("contextmenu", noMenu);
    return () => {
      removeEventListener("pointerdown", down);
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      removeEventListener("contextmenu", noMenu);
    };
  }, []);

  // Startup: make sure "Default Playlist" exists and is empty (unless the user filled it, or it is playing).
  // Everything that opens files waits for this, so files opened via "Open with" land in a clean Default.
  const ready = useRef<Ready | null>(null);
  if (!ready.current) ready.current = makeReady();
  const initDone = useRef(false);
  // A backend switch starts a fresh Default-Playlist startup pass for the new one
  // (reset BEFORE the init effect below, which runs right after in declared order).
  useEffect(() => {
    initDone.current = false;
    ready.current = makeReady();
  }, [backend]);
  useEffect(() => {
    if (!p.connected || initDone.current) return;
    initDone.current = true;
    (async () => {
      const d = await pRef.current.ensureDefault();
      if (d) {
        // Only a confirmed scratch flag permits deletion. Initialize a new profile
        // from the existing playlist if the settings file is missing.
        const touched = inTauri
          ? await invoke<boolean | null>("default_touched_get").catch(() => true)
          : store.get(TOUCHED, "0") === "1";
        if (touched === null) markDefaultTouched(d.count > 0);
        else store.set(TOUCHED, touched ? "1" : "0");
        const playingHere = pRef.current.playingPlaylist === d.id && pRef.current.state !== "stopped";
        if (touched === false && d.count > 0 && !playingHere) await pRef.current.clearById(d.id);
        await pRef.current.refresh();
      }
      ready.current!.resolve(d?.id ?? null);
    })();
  }, [backend, p.connected]);

  // Add `paths` to playlist `id` on the ACTIVE backend. foobar2000 adds via its
  // /add switch to the current (= selected) playlist; the native store takes an
  // explicit id. Both keep identical Default-Playlist semantics for callers.
  const addToBackend = useCallback(async (id: string, paths: string[], open: boolean) => {
    const pl = pRef.current;
    if (backendRef.current === "native") {
      const result = await invoke<{ firstIndex: number | null; added: number }>("playlists_add", { id, paths });
      await pl.refresh();
      return result;
    }
    const before = open ? (await pl.ensureDefault())?.count ?? 0 : pl.list.length;
    await fbAdd(paths);
    const added = await pl.waitForItems(before + 1);
    return { firstIndex: added ? before : null, added: added ? paths.length : 0 };
  }, []);
  const openPaths = useCallback(async (paths: string[]) => {
    if (!paths.length) return;
    const id = await ready.current!.promise;
    if (!id) return say(S.backendNotReady);
    try {
      await pRef.current.selectPlaylist(id);
      const { firstIndex } = await addToBackend(id, paths, true);
      if (firstIndex != null) pRef.current.playIn(id, firstIndex);
    } catch (err) {
      say(String(err));
    }
  }, [addToBackend]);
  const addPaths = useCallback(async (paths: string[]) => {
    if (!paths.length) return;
    const pl = pRef.current;
    if (!pl.selected) return say(S.backendNotReady);
    const sel = pl.playlists.find((x) => x.id === pl.selected);
    if (sel && isDefault(sel.title)) markDefaultTouched(true);
    try {
      const { added } = await addToBackend(pl.selected, paths, false);
      say(`Added ${added} item(s) to ${sel?.title ?? "playlist"}`);
    } catch (err) {
      say(String(err));
    }
  }, [addToBackend]);
  // A completed Soulseek download arrived (soulseek://import): add its local file
  // to the Default Playlist quietly (the "playlist/library flow the app already
  // has"), marking it touched so startup keeps it. The audio file itself is never
  // modified — this only references the path. No auto-play; the Downloads tab's
  // Play button is the explicit action.
  const importDownloadedFile = useCallback(async (path: string) => {
    if (!path) return;
    const id = await ready.current!.promise;
    if (!id) return;
    markDefaultTouched(true);
    await addToBackend(id, [path], true);
    await pRef.current.refresh();
    say(`Added ${baseName(path)} to library`);
  }, [addToBackend]);

  const selIsDefault = isDefault(p.playlists.find((x) => x.id === p.selected)?.title ?? "");
  const clearShown = () => {
    const sel = p.playlists.find((x) => x.id === p.selected);
    if (sel && isDefault(sel.title)) markDefaultTouched(false);
    void p.clearPlaylist();
  };

  const actions = {
    open: async () => {
      const r = await pick({ multiple: true, title: "Open music files", filters: [{ name: "Audio", extensions: AUDIO }] });
      if (r) await openPaths(([] as string[]).concat(r));
    },
    addFiles: async () => {
      const r = await pick({ multiple: true, title: "Add files to playlist", filters: [{ name: "Audio", extensions: AUDIO }] });
      if (r) await addPaths(([] as string[]).concat(r));
    },
    addFolder: async () => {
      const r = await pick({ directory: true, multiple: true, title: "Add folder to playlist" });
      if (r) await addPaths(([] as string[]).concat(r));
    },
    addLocation: () =>
      setAsk({ title: "Add location", label: "URL (radio, stream, network file)", value: "https://", ok: "Add", done: (v) => v.trim() && addPaths([v.trim()]) }),
    newPlaylist: () =>
      setAsk({ title: "New playlist", label: "Playlist name", value: `Playlist ${p.playlists.length + 1}`, ok: "Create", done: (v) => p.newPlaylist(v.trim() || "New playlist") }),
    loadPlaylist: async () => {
      try {
        const native = backendRef.current === "native";
        const extensions = native ? ["m3u", "m3u8"] : PLAYLIST_EXT;
        const r = await pick({ multiple: false, title: "Open playlist", filters: [{ name: "Playlist", extensions }] });
        if (typeof r !== "string") return;
        if (native) {
          const id = await invoke<string>("playlists_import_m3u", { path: r });
          await p.selectPlaylist(id);
          await p.refresh();
        } else {
          await p.newPlaylist(baseName(r));
          await addPaths([r]);
        }
      } catch (err) {
        say(String(err));
      }
    },
    savePlaylist: async () => {
      // foobar2000 opens its own Save dialog; native exports the shown playlist to m3u8.
      if (backendRef.current !== "native") return void fbCommand("Save playlist...");
      const id = pRef.current.selected;
      if (!id) return;
      try {
        const dest = await pickSave({ title: S.savePlaylistTitle, filters: [{ name: "Playlist", extensions: ["m3u8"] }] });
        if (typeof dest !== "string") return;
        await invoke("playlists_export_m3u", { id, path: dest });
        say(S.playlistSaved);
      } catch (err) {
        say(String(err));
      }
    },
    preferences: () => fbCommand("Preferences"), // foobar2000-only; menu item hidden in native mode
    quit: () => invoke("quit_app"),
  };
  const items: ({ label: string; key?: string; run: () => unknown } | null)[] = [
    { label: "Open file…", key: "Ctrl+O", run: actions.open },
    { label: "Add files…", run: actions.addFiles },
    { label: "Add folder…", run: actions.addFolder },
    { label: "Add location…", key: "Ctrl+U", run: actions.addLocation },
    null,
    { label: "New playlist", key: "Ctrl+N", run: actions.newPlaylist },
    { label: "Open playlist…", run: actions.loadPlaylist },
    { label: "Save playlist…", key: "Ctrl+S", run: actions.savePlaylist },
    // "Cài đặt foobar2000" (foobar2000 Preferences) only applies to the foobar backend.
    ...(backend === "foobar"
      ? ([null, { label: "foobar2000 preferences", key: "Ctrl+P", run: actions.preferences }] as const)
      : []),
    null,
    { label: "Exit", run: actions.quit },
  ];
  const actRef = useRef(actions);
  actRef.current = actions;

  // files from "Open with" (first launch: pending list; later launches: event). Several files arrive as
  // several launches, so collect them for a moment and open them together.
  useEffect(() => {
    if (!inTauri) return;
    let buf: string[] = [];
    let t: number | undefined;
    const queue = (files: string[]) => {
      buf = buf.concat(files);
      clearTimeout(t);
      t = window.setTimeout(() => {
        const f = buf;
        buf = [];
        void openPaths(f);
      }, 700);
    };
    invoke<string[]>("take_pending").then((f) => f.length && queue(f));
    const un = listen<string[]>("open-files", (e) => queue(e.payload));
    return () => {
      void un.then((f) => f());
    };
  }, [openPaths]);

  // drag files or folders onto the window to add them
  useEffect(() => {
    if (!inTauri) return;
    const un = getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type === "over" || e.payload.type === "enter") setDropping(true);
      else if (e.payload.type === "leave") setDropping(false);
      else if (e.payload.type === "drop") {
        setDropping(false);
        void addPaths(e.payload.paths);
      }
    });
    return () => {
      void un.then((f) => f());
    };
  }, [addPaths]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (ask || confirmNav) return;
      if (e.ctrlKey && !e.shiftKey && !e.altKey) {
        const map: Record<string, () => unknown> = { o: actRef.current.open, u: actRef.current.addLocation, n: actRef.current.newPlaylist, s: actRef.current.savePlaylist };
        if (backendRef.current === "foobar") map.p = actRef.current.preferences; // Ctrl+P: foobar2000 only
        const f = map[e.key.toLowerCase()];
        if (f) { e.preventDefault(); setMenu(false); void f(); }
        return;
      }
      // Esc closes any feature view back to the playlist — including the EQ overlay,
      // which no longer has its own close button (window controls live only in the
      // one fixed title bar; R19).
      if (e.key === "Escape") { setMenu(false); if (eqOpenRef.current || activePanelRef.current !== "playlists") selectRef.current("playlists"); }
      // Feature-menu shortcuts (design notes 7): 1–7 + ',' Settings, only when no
      // text field is focused and the EQ overlay is not up. Checked before the
      // button/slider early-return so a focused menu button never swallows them.
      const typing = (e.target as HTMLElement).closest("input,textarea,[contenteditable=true]");
      if (!e.ctrlKey && !e.altKey && !e.metaKey && !typing && !eqOpenRef.current) {
        const feat = featureForKey(e.key);
        if (feat) { e.preventDefault(); selectRef.current(feat.id); return; }
      }
      if ((e.target as HTMLElement).closest("input,select,[role=slider],[role=button],button")) return;
      if (e.key === " ") { e.preventDefault(); p.playPause(); }
      if (e.key === "ArrowRight") p.next();
      if (e.key === "ArrowLeft") p.prev();
    };
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, [p, ask, confirmNav]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>("[data-current=true]")?.scrollIntoView({ block: "nearest" });
  }, [p.current]);
  // Playback errors (e.g. a format the engine cannot decode) show as a toast.
  // The backend already strips raw endpoint ids from device errors.
  useEffect(() => {
    if (p.lastError) say(`Cannot play: ${p.lastError.message}`);
  }, [p.lastError?.seq]);
  // Friendly, non-error notices (e.g. a missing device → fell back to the default).
  useEffect(() => {
    if (p.lastNotice) say(p.lastNotice.message);
  }, [p.lastNotice?.seq]);
  // A different playlist or a changed list invalidates the selection.
  useEffect(() => { setSel(new Set()); anchor.current = -1; }, [p.selected, p.list.length]);
  // Soulseek "Show in Library": the downloaded file lives in the Default Playlist (that
  // is where importDownloadedFile adds it), so reveal it there — select + scroll its row
  // into view — once we've navigated to the playlist panel and the Default's rows are
  // loaded (slsk-polish task 2). Runs AFTER the reset effect above (declaration order),
  // so it isn't wiped by the list-changed reset. Clears revealPath once it lands.
  useEffect(() => {
    if (!revealPath || activePanel !== "playlists") return;
    const norm = (s: string) => s.replace(/\\/g, "/").toLowerCase();
    const target = norm(revealPath);
    const idx = p.list.findIndex((t) => t.path && norm(t.path) === target);
    if (idx < 0) return; // Default Playlist rows not loaded yet — wait for the next update.
    setSel(new Set([idx]));
    anchor.current = idx;
    requestAnimationFrame(() => {
      (listRef.current?.children[idx] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
    });
    setRevealPath(null);
  }, [revealPath, activePanel, p.list]);
  // Navigate to the playlist and queue the row reveal. Select the Default Playlist first
  // (that's where the download landed); the effect above finishes once its rows load.
  const showDownloadedInLibrary = useCallback(async (path: string) => {
    if (!path) return;
    setActivePanel("playlists");
    setShowList(true);
    const id = await ready.current!.promise;
    if (id && pRef.current.selected !== id) await pRef.current.selectPlaylist(id);
    setRevealPath(path);
  }, []);

  const frac = p.duration ? p.position / p.duration : 0;

  // The current file path (native backend exposes it as the track key), for the
  // quality panel. Null for foobar2000 / nothing playing → the panel shows a hint.
  const trackKey = p.track?.key ?? null;
  const trackPath = trackKey && /[\\/]/.test(trackKey) ? trackKey : null;
  const trackLabel = p.track ? [p.track.title, p.track.artist].filter(Boolean).join(" — ") : null;
  // The active menu item must reflect what is actually shown (A4). In playlist mode
  // the item is active only while the card is open; collapsing the card (drawer
  // handle) deactivates it, and clicking it again re-opens + re-activates it.
  const menuActive: PanelId | null = eqOpen
    ? "equalizer"
    : activePanel === "playlists"
      ? (showList ? "playlists" : null)
      : activePanel;
  // Which features show the amber "on" dot in the menu: EQ enabled, crossfeed on for
  // the active output, ReplayGain mode ≠ off.
  const featureOn: Partial<Record<PanelId, boolean>> = { equalizer: eq.enabled, crossfeed: cfOn, replaygain: rgMode !== "off" };
  const csFeat = FEATURES.find((f) => f.id === activePanel);
  const featurePanel =
    activePanel === "settings" ? (
      <SettingsPanel
        onBackendChange={setBackend}
        onVuChange={setVuMeters}
        onPlayerChange={setPlayer}
        onOpenEq={() => { setActivePanel("playlists"); setEqOpen(true); }}
        onToast={say}
        onDirty={setSettingsDirty}
        onOutputApply={(cfg) => {
          // A1: applying a device/mode/DSD change re-opens the native stream now,
          // keeping the current track + position (foobar2000 re-opens immediately).
          // Only the native engine owns a device; foobar2000 manages its own output.
          if (cfg.backend === "native") void nativeP.reopenOutput?.({ deviceId: cfg.deviceId, mode: cfg.mode, dsdMode: cfg.dsdMode });
          // Keep the DSP panels + ReplayGain application in step with the new output.
          setAudioOut({ deviceId: cfg.deviceId, deviceName: cfg.deviceName ?? "", mode: cfg.mode });
          void invoke<{ enabled: boolean }>("crossfeed_get", { deviceId: cfg.deviceId || null })
            .then((c) => setCfOn(!!c?.enabled)).catch(() => {});
        }}
        openDeviceName={backend === "native" ? nativeP.openDevice?.name ?? null : null}
        appearance={appearance}
        onAppearanceChange={changeAppearance}
      />
    ) : activePanel === "quality" ? (
      <QualityTrack trackPath={trackPath} trackLabel={trackLabel} chart={appearance.trackChart} onOpenLibrary={() => setActivePanel("library")} />
    ) : activePanel === "library" ? (
      <QualityLibrary chart={appearance.libChart} scan={libraryScan} />
    ) : activePanel === "crossfeed" ? (
      <Crossfeed deviceId={audioOut.deviceId} deviceName={audioOut.deviceName || "System default"} onEnabledChange={setCfOn} />
    ) : activePanel === "replaygain" ? (
      <ReplayGain
        tracks={p.list.map((t) => ({ title: t.title, path: t.path ?? "", album: t.album || undefined }))}
        deviceVolumeAvailable={false}
        onModeChange={setRgMode}
        onChanged={applyRgForTrack}
        onToast={say}
      />
    ) : activePanel === "signalpath" ? (
      <SignalPathPanel eqConfig={eq} />
    ) : activePanel === "soulseek" ? (
      <SoulseekPanel
        onImport={(path) => void importDownloadedFile(path)}
        onPlayPath={(path) => void openPaths([path])}
        onShowInLibrary={(path) => void showDownloadedInLibrary(path)}
        onToast={say}
        onDirty={setSettingsDirty}
      />
    ) : csFeat && csFeat.comingSoon ? (
      <ComingSoon title={csFeat.label} icon={csFeat.icon} />
    ) : null;
  const inFeature = activePanel !== "playlists";
  // A feature panel always needs its right column, so force "open" while one is up
  // (the playlist-drawer collapse only applies in playlist mode).
  const shellClass =
    "shell " + (inFeature || showList ? "open" : "closed") + (inFeature ? " feature" : "") + " menu-m2";

  // Fixed-size stage (ux-006 review-1, ux-007): one canvas per screen/menu/drawer (see
  // stageSize), shown at ONE scale that fits the window and centred — the whole point of ux-007
  // is that the window wraps it tightly (~16px side margins) in the open states. Collapsing the
  // drawer narrows the canvas to the deck+handle, shown centred as a deck-focus view (symmetric
  // breathing room). `--ui-scale` is exposed on the root for the layout invariants to divide by.
  // The window is a fixed size, so this scale is constant (it only changes for the one-time
  // startup small-work-area shrink).
  const stage = stageSize({ right: eqOpen || inFeature || showList });
  // Single fit scale: fit the composition in the window below the title bar. No user zoom.
  const applied = Math.max(0.2, Math.min(winW / stage.w, Math.max(1, winH - LAYOUT.titlebar) / stage.h));
  useEffect(() => {
    // `--ui-scale` is the fit scale the layout invariants divide by to recover logical px.
    document.documentElement.style.setProperty("--ui-scale", String(applied));
  }, [applied]);

  return (
    <div className={"appframe menu-m2" + (eqOpen ? " eq-open" : "")}>
      {/* R19: ONE window-level title bar — spans the FULL WINDOW width (the drag region)
          with the window controls at the top-right CORNER. The window is a fixed size, so
          there are no resize grips and no maximize control. */}
      <header className="titlebar" data-tauri-drag-region onClick={() => setMenu(false)}>
        <div className="menuwrap" onClick={(e) => e.stopPropagation()}>
          <button ref={fileBtnRef} className={"filebtn " + (menu ? "on" : "")} aria-haspopup="menu" aria-expanded={menu}
            onClick={() => setMenu(!menu)}
            onKeyDown={(e) => {
              if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !menu) { e.preventDefault(); setMenu(true); }
              else if (e.key === "Escape" && menu) { e.preventDefault(); setMenu(false); }
            }}>File ▾</button>
          <Popover anchorRef={fileBtnRef} open={menu} onClose={() => setMenu(false)} placement="bottom-start" className="menu-pop">
            <ul ref={fileMenuRef} className="menu" role="menu" aria-label="File"
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") { e.preventDefault(); moveFileFocus(1); }
                else if (e.key === "ArrowUp") { e.preventDefault(); moveFileFocus(-1); }
                else if (e.key === "Home") { e.preventDefault(); moveFileFocus("first"); }
                else if (e.key === "End") { e.preventDefault(); moveFileFocus("last"); }
                else if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); setMenu(false); fileBtnRef.current?.focus(); }
              }}>
              {items.map((it, i) =>
                it ? (
                  <li key={i} role="none">
                    <button role="menuitem" onClick={() => { setMenu(false); void it.run(); }}>
                      <span>{it.label}</span>
                      {it.key && <kbd>{it.key}</kbd>}
                    </button>
                  </li>
                ) : (
                  <li key={i} className="sep" role="separator" />
                ),
              )}
            </ul>
          </Popover>
        </div>
        <span className={"status " + (p.connected ? "ok" : "")} title={p.status}>{p.connected ? (backend === "native" ? "Lyra" : "foobar2000") : "waiting…"}</span>
        {/* Settings is reached via the feature menu entry (no duplicate gear, R1 #4). */}
        <div className="winbtns">
          <button className={"wb " + (pinned ? "on" : "")} title={pinned ? "Unpin" : "Always on top"} aria-label={pinned ? "Unpin" : "Always on top"} aria-pressed={pinned}
            onClick={async () => { await win?.setAlwaysOnTop(!pinned); setPinned(!pinned); }}>⊤</button>
          <button className="wb" title="Minimize" aria-label="Minimize" onClick={() => win?.minimize()}>–</button>
          <button className="wb close" title="Close window" aria-label="Close window" onClick={() => win?.close()}>×</button>
        </div>
      </header>

      {/* The scaled proportional canvas lives BELOW the window title bar, centred in the
          remaining area with even letterbox margins (review-1 #4). */}
      <div className="stage-wrap">
      <div className="stage" style={{ width: stage.w, height: stage.h, zoom: applied }}>

      <div className={shellClass} onClick={() => setMenu(false)}>

      <section className="deck" aria-label="Turntable">
        <DeckColumn p={p} vuOn={vuMeters} player={player} />
      </section>

      {inFeature && <div className="rightpanel">{featurePanel}</div>}

      {activePanel === "playlists" && (<>
      <button className="drawer" onClick={toggleSidebar} aria-expanded={showList} aria-controls="sidebar"
        aria-label={showList ? "Hide playlist" : "Show playlist"} title={showList ? "Hide playlist" : "Show playlist"}>
        <span aria-hidden>{showList ? "‹" : "›"}</span>
      </button>

      <aside id="sidebar" className="card" aria-label="Playlist">
        <p className="kicker">{p.state === "playing" ? "Now playing" : p.state === "paused" ? "Paused" : "Stopped"}</p>
        <h1 className="title">{p.track?.title || (p.connected ? "Nothing playing" : backend === "native" ? S.engineStarting : "Starting foobar2000…")}</h1>
        {p.track && (p.track.artist || p.track.album) && <p className="artist">{[p.track.artist, p.track.album].filter(Boolean).join(" — ")}</p>}

        <div className="seekrow">
          <span>{fmt(p.position)}</span>
          <input type="range" min={0} max={1000} value={Math.round(frac * 1000)}
            onChange={(e) => p.duration && p.seek((+e.target.value / 1000) * p.duration)} aria-label="Position in track" disabled={!p.duration} />
          <span>{fmt(p.duration)}</span>
        </div>

        {(<>
        <div className="plhead">
          <label className="sr" htmlFor="pl">Playlist</label>
          <Dropdown
            id="pl"
            className="pl"
            value={p.selected ?? ""}
            onChange={(v) => { setConfirmClear(false); void p.selectPlaylist(v); }}
            options={p.playlists.map((pl) => ({ value: pl.id, label: `${pl.title} · ${pl.itemCount}` }))}
          />
          <button className="mini" title="New playlist (Ctrl+N)" aria-label="New playlist" onClick={actions.newPlaylist}>＋</button>
          {p.deletePlaylist && (
            <button className={"mini " + (confirmDelete ? "danger" : "")} aria-label="Delete this playlist"
              title={selIsDefault ? "The Default Playlist cannot be deleted" : "Delete this playlist"} disabled={!p.selected || selIsDefault}
              onClick={() => {
                if (!confirmDelete) { setConfirmDelete(true); setTimeout(() => setConfirmDelete(false), 3000); return; }
                setConfirmDelete(false);
                const sel = p.playlists.find((x) => x.id === p.selected);
                void p.deletePlaylist!(p.selected!).then(() => say(`Deleted ${sel?.title ?? "playlist"}`)).catch((e) => say(`Cannot delete: ${e}`));
              }}>
              {confirmDelete ? "Sure?" : "🗑"}
            </button>
          )}
          <button className={"mini " + (confirmClear ? "danger" : "")} title="Remove all tracks from this playlist" disabled={!p.list.length}
            onClick={() => { if (confirmClear) { setConfirmClear(false); clearShown(); } else { setConfirmClear(true); setTimeout(() => setConfirmClear(false), 3000); } }}>
            {confirmClear ? "Sure?" : "Clear"}
          </button>
        </div>
        {p.list.length ? (
          <ol ref={listRef} className={"list" + (drag ? " dragging" : "")}
            onKeyDown={(e) => {
              if (e.key === "Delete" && sel.size) { e.preventDefault(); const idx = [...sel].sort((a, b) => a - b); setSel(new Set()); void p.removeItems(idx); }
              if ((e.key === "a" || e.key === "A") && e.ctrlKey) { e.preventDefault(); setSel(new Set(p.list.map((_, i) => i))); }
            }}
            onPointerMove={(e) => {
              const pr = press.current;
              if (!pr || !p.moveItem) return;
              if (!drag && Math.abs(e.clientY - pr.y) < 6) return;
              const lis = [...(listRef.current?.children ?? [])] as HTMLElement[];
              let over = lis.length - 1;
              for (let k = 0; k < lis.length; k++) { const r = lis[k].getBoundingClientRect(); if (e.clientY < r.top + r.height / 2) { over = k; break; } }
              if (over > pr.i) over = Math.max(pr.i, over - 1); // index the item will have after the move
              if (!drag) { listRef.current?.setPointerCapture(pr.id); }
              setDrag({ from: pr.i, over });
            }}
            onPointerUp={() => {
              const d = drag;
              press.current = null;
              setDrag(null);
              if (d && p.moveItem) {
                justDragged.current = true;
                setTimeout(() => (justDragged.current = false), 0);
                if (d.from !== d.over) { setSel(new Set([d.over])); anchor.current = d.over; void p.moveItem(d.from, d.over); }
              }
            }}
            onPointerCancel={() => { press.current = null; setDrag(null); }}>
            {p.list.map((t, i) => (
              <li key={t.key} data-current={i === p.current} data-sel={sel.has(i)}
                data-drag={drag?.from === i} data-over={drag && drag.over === i && drag.from !== i ? (drag.over > drag.from ? "below" : "above") : undefined}
                onPointerDown={(e) => { if (e.button === 0 && !(e.target as Element).closest(".rm")) press.current = { i, y: e.clientY, id: e.pointerId }; }}>
                <button className="row"
                  onClick={(e) => {
                    if (justDragged.current) return;
                    const next = new Set(e.ctrlKey ? sel : []);
                    if (e.shiftKey && anchor.current >= 0) {
                      const [a, b] = [Math.min(anchor.current, i), Math.max(anchor.current, i)];
                      for (let k = a; k <= b; k++) next.add(k);
                    } else if (e.ctrlKey && sel.has(i)) next.delete(i);
                    else { next.add(i); anchor.current = i; }
                    setSel(next);
                  }}
                  onDoubleClick={() => p.playAt(i)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); p.playAt(i); } }}
                  title="Double-click to play · drag to reorder">
                  <span className="n">{String(i + 1).padStart(2, "0")}</span>
                  <span className="t">{t.title}{(t.artist || t.album) && <em>{[t.artist, t.album].filter(Boolean).join(" — ")}</em>}</span>
                  {(() => {
                    const rv = verdictFor(t.path ?? t.key);
                    if (!rv) return null;
                    const m = verdictMeta(rv.verdict);
                    return (
                      <span className="row-verdict" style={{ background: m.color }} title={rv.reason || m.label} aria-label={`Quality: ${m.label}`}>
                        {m.tag}
                      </span>
                    );
                  })()}
                  <span className="d">{t.length ? fmt(t.length) : ""}</span>
                </button>
                <button className="rm" title="Remove from playlist" aria-label={`Remove ${t.title} from playlist`} onClick={() => void p.removeItems([i])}>×</button>
              </li>
            ))}
          </ol>
        ) : (
          <div className="empty empty-rich">
            <div className="empty-drop" aria-hidden>
              <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12M7 11l5 5 5-5M5 20h14" /></svg>
              <p>Drop music files or folders here</p>
            </div>
            <div className="empty-actions">
              <button type="button" className="empty-btn" onClick={actions.addFiles}>Add files…</button>
              <button type="button" className="empty-btn" onClick={actions.addFolder}>Add folder…</button>
              <button type="button" className="empty-btn ghost" onClick={actions.loadPlaylist}>Open playlist…</button>
            </div>
            <p className="empty-hint">Tip: use the <b>Quality</b> and <b>Library</b> features to check what's inside your files.</p>
          </div>
        )}
        </>)}
        {toast && <div className="toast" role="status">{toast}</div>}
      </aside>
      </>)}
      </div>{/* shell */}

      <FeatureMenu active={menuActive} on={featureOn} onSelect={selectPanel} />

      {/* The EQ view is a full-frame overlay INSIDE the stage, so it scales + letterboxes
          with everything else and clears the rail/dock (ux-005 #1). */}
      {eqOpen && (
        <Equalizer
          config={eq}
          onChange={applyEq}
          nowPlaying={p.track ? [p.track.title, p.track.artist].filter(Boolean).join(" — ") : null}
          importDialog={importEqFile}
          deck={<DeckColumn p={p} vuOn={vuMeters} player={player} />}
          statusInfo={{ title: p.track?.title ?? null, artist: p.track?.artist ?? null, format: p.format ?? null }}
        />
      )}
      </div>{/* stage */}
      </div>{/* stage-wrap */}

      {/* Window-level overlays: NOT scaled by the stage — centred on the whole window so
          they stay readable at any size (toast, drop indicator, modal dialogs). */}
      {inFeature && toast && <div className="toast toast-float" role="status">{toast}</div>}

      {dropping && <div className="dropzone">Drop to add to playlist</div>}

      {confirmNav && (
        <div className="modal" onClick={() => setConfirmNav(null)}>
          <div className="dialog" role="alertdialog" aria-label={S.discardTitle} onClick={(e) => e.stopPropagation()}>
            <h2>{S.discardTitle}</h2>
            <p className="dlg-body">{S.discardBody}</p>
            <div className="dlgbtns">
              <button type="button" className="ghost" onClick={() => setConfirmNav(null)}>{S.discardCancel}</button>
              <button type="button" className="primary" onClick={() => { const to = confirmNav; setConfirmNav(null); setSettingsDirty(false); setEqOpen(false); setActivePanel(to); }}>{S.discardConfirm}</button>
            </div>
          </div>
        </div>
      )}

      {ask && (
        <div className="modal" onClick={() => setAsk(null)}>
          <form className="dialog" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); ask.done(ask.value); setAsk(null); }}>
            <h2>{ask.title}</h2>
            <label htmlFor="askv">{ask.label}</label>
            <input id="askv" autoFocus value={ask.value} onChange={(e) => setAsk({ ...ask, value: e.target.value })} onFocus={(e) => e.target.select()} />
            <div className="dlgbtns">
              <button type="button" className="ghost" onClick={() => setAsk(null)}>Cancel</button>
              <button type="submit" className="primary">{ask.ok}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
