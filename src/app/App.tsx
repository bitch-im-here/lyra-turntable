import { useCallback, useEffect, useRef, useState } from "react";
import { open as pick } from "@tauri-apps/plugin-dialog";
import { useFoobar, useNativeBackend } from "../entities/playback";
import { Crossfeed, ReplayGain, SignalPathPanel, isAlbumInOrder as rgAlbumInOrder, type RgMode } from "../features/dsp";
import { Equalizer, flatConfig, type EqConfig } from "../features/equalizer";
import { FeatureMenu, featureForKey, type PanelId } from "../features/feature-dock";
import { DeckColumn, normalizePlayer, readPlayerSync, type PlayerPrefs } from "../features/player-deck";
import { PlaylistPanel, usePlaylistManager, type AskPrompt } from "../features/playlist";
import { QualityLibrary, QualityTrack, useLibraryScan, usePlaylistVerdicts } from "../features/quality";
import { loadAppearance, loadTheme, saveAppearance, saveTheme, SettingsPanel, type Appearance, type ThemeMode } from "../features/settings";
import { SoulseekPanel } from "../features/soulseek";
import { inTauri, invokeTauri as invoke, readSettingsMirror } from "../shared/api/tauri";
import { STORE_EDITION } from "../shared/lib/edition";
import { storage as store } from "../shared/lib/storage";
import { AppModals } from "./AppModals";
import { TitleBar, type FileMenuItem } from "./TitleBar";
import { LAYOUT, stageSize, useWindowShell } from "./useWindowShell";

type Backend = "foobar" | "native";

const readBackendSync = (): Backend =>
  readSettingsMirror<{ backend?: Backend }>({ backend: "native" }).backend === "foobar" ? "foobar" : "native";

export default function App() {
  const [backend, setBackend] = useState<Backend>(readBackendSync);
  const foobarP = useFoobar(undefined, backend === "foobar");
  const nativeP = useNativeBackend();
  const p = backend === "native" ? nativeP : foobarP;
  const backendRef = useRef(backend);
  backendRef.current = backend;
  const pRef = useRef(p);
  pRef.current = p;

  const [menu, setMenu] = useState(false);
  const [ask, setAsk] = useState<AskPrompt>(null);
  const [dropping, setDropping] = useState(false);
  const [toast, setToast] = useState("");
  const [activePanel, setActivePanel] = useState<PanelId>("playlists");
  const libraryScan = useLibraryScan(activePanel === "library");
  const [appearance, setAppearance] = useState<Appearance>(loadAppearance);
  const [theme, setTheme] = useState<ThemeMode>(loadTheme);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [confirmNav, setConfirmNav] = useState<PanelId | null>(null);
  const [eqOpen, setEqOpen] = useState(false);
  const [vuMeters, setVuMeters] = useState(true);
  const [player, setPlayer] = useState<PlayerPrefs>(readPlayerSync);
  const { verdictFor } = usePlaylistVerdicts();
  const [eq, setEq] = useState<EqConfig>(flatConfig);
  const [cfOn, setCfOn] = useState(false);
  const [rgMode, setRgMode] = useState<RgMode>("off");
  const [audioOut, setAudioOut] = useState<{ deviceId: string; deviceName: string; mode: string }>({ deviceId: "", deviceName: "", mode: "exclusive" });
  const [showList, setShowList] = useState(() => store.get("tt.showList", "1") === "1");
  const eqTimer = useRef<number | undefined>(undefined);

  const say = useCallback((t: string) => {
    setToast(t);
    setTimeout(() => setToast((x) => (x === t ? "" : x)), 2600);
  }, []);

  useEffect(() => {
    store.set("tt.showList", showList ? "1" : "0");
  }, [showList]);

  const selectPanel = (id: PanelId) => {
    setMenu(false);
    if (STORE_EDITION && id === "soulseek") return;
    if (id === "equalizer") { setEqOpen(true); setShowList(true); return; }
    if ((activePanel === "settings" || activePanel === "soulseek") && settingsDirty && id !== activePanel) { setConfirmNav(id); return; }
    setEqOpen(false);
    setShowList(true);
    setActivePanel(id);
  };
  const selectRef = useRef(selectPanel);
  selectRef.current = selectPanel;
  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  const eqOpenRef = useRef(eqOpen);
  eqOpenRef.current = eqOpen;

  const changeAppearance = useCallback((patch: Partial<Appearance>) => {
    setAppearance((a) => ({ ...a, ...patch }));
    saveAppearance(patch);
  }, []);

  const changeTheme = useCallback((next: ThemeMode) => {
    setTheme(next);
    saveTheme(next);
  }, []);

  useEffect(() => {
    if (!inTauri) return;
    void invoke<{ backend?: string; vuMeters?: boolean; playerStyle?: string; cassetteColour?: string; turntableColour?: string; meterStyle?: string }>("settings_get")
      .then((s) => {
        setBackend(s?.backend === "foobar" ? "foobar" : "native");
        if (s && typeof s.vuMeters === "boolean") setVuMeters(s.vuMeters);
        if (s) setPlayer(normalizePlayer(s));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!inTauri) return;
    void invoke<EqConfig>("eq_get")
      .then((cfg) => cfg && setEq({ ...flatConfig(), ...cfg }))
      .catch(() => {});
  }, []);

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

  const applyRgForTrack = useCallback(async () => {
    if (!inTauri || backendRef.current !== "native") return;
    const path = pRef.current.track?.path;
    if (!path) return;
    const tracks = pRef.current.list.map((t) => ({ title: t.title, path: t.path ?? "", album: t.album || undefined }));
    await invoke("replaygain_apply", {
      path,
      isAlbumInOrder: rgAlbumInOrder(tracks),
      deviceVolumeAvailable: false,
    }).catch(() => {});
  }, []);
  useEffect(() => { void applyRgForTrack(); }, [p.track?.path, applyRgForTrack]);

  const applyEq = useCallback((next: EqConfig) => {
    setEq(next);
    if (!inTauri) return;
    window.clearTimeout(eqTimer.current);
    eqTimer.current = window.setTimeout(() => {
      void invoke("eq_set", { eq: next }).catch(() => {});
    }, 80);
  }, []);

  const importEqFile = useCallback(async (): Promise<string | null> => {
    if (!inTauri) return null;
    const r = await pick({ multiple: false, title: "Import AutoEQ ParametricEq.txt", filters: [{ name: "AutoEQ", extensions: ["txt"] }] });
    if (typeof r !== "string") return null;
    return await invoke<string>("eq_read_text", { path: r }).catch(() => null);
  }, []);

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

  const pl = usePlaylistManager({
    backend,
    backendRef,
    p,
    pRef,
    activePanel,
    onNavigatePlaylists: () => setActivePanel("playlists"),
    onShowList: () => setShowList(true),
    onAsk: setAsk,
    say,
  });

  const actRef = useRef(pl.actions);
  actRef.current = pl.actions;

  const shell = useWindowShell({
    openPaths: pl.openPaths,
    addPaths: pl.addPaths,
    onDropping: setDropping,
    rightOpen: showList,
  });

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (ask || confirmNav) return;
      if (e.ctrlKey && !e.shiftKey && !e.altKey) {
        const map: Record<string, () => unknown> = {
          o: actRef.current.open,
          u: actRef.current.addLocation,
          n: actRef.current.newPlaylist,
          s: actRef.current.savePlaylist,
        };
        if (backendRef.current === "foobar") map.p = actRef.current.preferences;
        const f = map[e.key.toLowerCase()];
        if (f) { e.preventDefault(); setMenu(false); void f(); }
        return;
      }
      if (e.key === "Escape") {
        setMenu(false);
        if (eqOpenRef.current || activePanelRef.current !== "playlists") selectRef.current("playlists");
      }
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
    pl.listRef.current?.querySelector<HTMLElement>("[data-current=true]")?.scrollIntoView({ block: "nearest" });
  }, [p.current, pl.listRef]);
  useEffect(() => {
    if (p.lastError) say(`Cannot play: ${p.lastError.message}`);
  }, [p.lastError?.seq, say]);
  useEffect(() => {
    if (p.lastNotice) say(p.lastNotice.message);
  }, [p.lastNotice?.seq, say]);

  const items: FileMenuItem[] = [
    { label: "Open file…", key: "Ctrl+O", run: pl.actions.open },
    { label: "Add files…", run: pl.actions.addFiles },
    { label: "Add folder…", run: pl.actions.addFolder },
    { label: "Add location…", key: "Ctrl+U", run: pl.actions.addLocation },
    null,
    { label: "New playlist", key: "Ctrl+N", run: pl.actions.newPlaylist },
    { label: "Open playlist…", run: pl.actions.loadPlaylist },
    { label: "Save playlist…", key: "Ctrl+S", run: pl.actions.savePlaylist },
    ...(backend === "foobar"
      ? ([null, { label: "foobar2000 preferences", key: "Ctrl+P", run: pl.actions.preferences }] as const)
      : []),
    null,
    { label: "Exit", run: pl.actions.quit },
  ];

  const trackKey = p.track?.key ?? null;
  const trackPath = trackKey && /[\\/]/.test(trackKey) ? trackKey : null;
  const trackLabel = p.track ? [p.track.title, p.track.artist].filter(Boolean).join(" — ") : null;
  const eqActive = eqOpen && showList;
  const menuActive: PanelId | null = !showList ? null : eqOpen ? "equalizer" : activePanel;
  const featureOn: Partial<Record<PanelId, boolean>> = { equalizer: eq.enabled, crossfeed: cfOn, replaygain: rgMode !== "off" };

  const featurePanel =
    activePanel === "settings" ? (
      <SettingsPanel
        onBackendChange={setBackend}
        onVuChange={setVuMeters}
        onPlayerChange={setPlayer}
        onOpenEq={() => { setActivePanel("playlists"); setEqOpen(true); setShowList(true); }}
        onToast={say}
        onDirty={setSettingsDirty}
        onOutputApply={(cfg) => {
          if (cfg.backend === "native") void nativeP.reopenOutput?.({ deviceId: cfg.deviceId, mode: cfg.mode, dsdMode: cfg.dsdMode });
          setAudioOut({ deviceId: cfg.deviceId, deviceName: cfg.deviceName ?? "", mode: cfg.mode });
          void invoke<{ enabled: boolean }>("crossfeed_get", { deviceId: cfg.deviceId || null })
            .then((c) => setCfOn(!!c?.enabled)).catch(() => {});
        }}
        openDeviceName={backend === "native" ? nativeP.openDevice?.name ?? null : null}
        appearance={appearance}
        onAppearanceChange={changeAppearance}
        theme={theme}
        onThemeChange={changeTheme}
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
    ) : !STORE_EDITION && activePanel === "soulseek" ? (
      <SoulseekPanel
        onImport={(path) => void pl.importDownloadedFile(path)}
        onPlayPath={(path) => void pl.openPaths([path])}
        onShowInLibrary={(path) => void pl.showDownloadedInLibrary(path)}
        onToast={say}
        onDirty={setSettingsDirty}
      />
    ) : null;

  const inFeature = activePanel !== "playlists";
  const shellClass = "shell " + (showList ? "open" : "closed") + (inFeature ? " feature" : "") + " menu-m2";
  const rightOpen = showList;
  const stage = stageSize({ right: rightOpen });
  const applied = Math.max(0.2, Math.min(shell.winW / stage.w, Math.max(1, shell.winH - LAYOUT.titlebar) / stage.h));
  const stageW = shell.maximized && rightOpen
    ? Math.max(stage.w, Math.floor(shell.winW / applied) - LAYOUT.pad * 2)
    : stage.w;
  useEffect(() => {
    document.documentElement.style.setProperty("--ui-scale", String(applied));
  }, [applied]);

  const rawSrc = p.format ? p.format.split("→")[0].replace(/[✓✗]/g, "").trim() : "";
  const dspStages = [eq.enabled ? "EQ" : null, cfOn ? "Crossfeed" : null, rgMode !== "off" ? "ReplayGain" : null].filter(Boolean);
  const titleBadgeState = !p.format ? (dspStages.length ? "processed" : "idle") : p.bitPerfect ? "bitPerfect" : "processed";
  const titleBadgeLabel = p.bitPerfect
    ? `Bit-perfect${rawSrc ? ` · ${rawSrc}` : ""}`
    : dspStages.length
      ? `Processed · ${dspStages.join(" + ")}`
      : rawSrc
        ? `Processed · ${rawSrc}`
        : "Signal idle";

  return (
    <div
      className={"appframe menu-m2" + (eqActive ? " eq-open" : "") + (theme === "dark" ? " theme-dark" : "") + (shell.maximized ? " maximized" : "")}
      data-core-colours={theme === "dark" ? "Dark" : undefined}
    >
      <TitleBar
        p={p}
        backend={backend}
        menu={menu}
        setMenu={setMenu}
        items={items}
        titleBadgeState={titleBadgeState}
        titleBadgeLabel={titleBadgeLabel}
        pinned={shell.pinned}
        maximized={shell.maximized}
        onTogglePin={shell.togglePin}
        onMinimize={shell.minimize}
        onToggleMaximize={shell.toggleMaximize}
        onClose={shell.close}
      />

      <div className="stage-wrap">
        <div className="stage" style={{ width: stageW, height: stage.h, zoom: applied }}>
          <div className={shellClass} onClick={() => setMenu(false)}>
            <section className="deck" aria-label="Turntable">
              <DeckColumn p={p} vuOn={vuMeters} player={player} />
            </section>

            <button
              type="button"
              className="drawer"
              onClick={() => setShowList((v) => !v)}
              aria-expanded={showList}
              aria-controls={activePanel === "playlists" ? "sidebar" : "feat-panel"}
              aria-label={
                activePanel === "playlists"
                  ? (showList ? "Hide playlist" : "Show playlist")
                  : (showList ? "Hide panel" : "Show panel")
              }
              title={
                activePanel === "playlists"
                  ? (showList ? "Hide playlist" : "Show playlist")
                  : (showList ? "Hide panel" : "Show panel")
              }
            >
              <span aria-hidden>{showList ? "‹" : "›"}</span>
            </button>

            {inFeature && <div id="feat-panel" className="rightpanel">{featurePanel}</div>}

            {activePanel === "playlists" && (
              <PlaylistPanel
                p={p}
                backend={backend}
                showList={showList}
                selIsDefault={pl.selIsDefault}
                toast={toast}
                listRef={pl.listRef}
                sel={pl.sel}
                setSel={pl.setSel}
                anchor={pl.anchor}
                verdictFor={verdictFor}
                onToggleSidebar={() => setShowList((v) => !v)}
                onClearShown={pl.clearShown}
                onNewPlaylist={pl.actions.newPlaylist}
                onAddFiles={pl.actions.addFiles}
                onAddFolder={pl.actions.addFolder}
                onLoadPlaylist={pl.actions.loadPlaylist}
                onToast={say}
              />
            )}
          </div>

          <FeatureMenu active={menuActive} on={featureOn} onSelect={selectPanel} />

          {eqActive && (
            <Equalizer
              config={eq}
              onChange={applyEq}
              nowPlaying={p.track ? [p.track.title, p.track.artist].filter(Boolean).join(" — ") : null}
              importDialog={importEqFile}
              deck={<DeckColumn p={p} vuOn={vuMeters} player={player} />}
              statusInfo={{ title: p.track?.title ?? null, artist: p.track?.artist ?? null, format: p.format ?? null }}
              onCollapse={() => setShowList(false)}
            />
          )}
        </div>
      </div>

      {inFeature && toast && <div className="toast toast-float" role="status">{toast}</div>}

      <AppModals
        dropping={dropping}
        confirmNav={confirmNav}
        onCancelNav={() => setConfirmNav(null)}
        onConfirmNav={(to) => {
          setConfirmNav(null);
          setSettingsDirty(false);
          setEqOpen(false);
          setShowList(true);
          setActivePanel(to);
        }}
        ask={ask}
        setAsk={setAsk}
      />
    </div>
  );
}
