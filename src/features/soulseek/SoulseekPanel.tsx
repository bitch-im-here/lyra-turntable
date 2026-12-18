// The one self-contained Soulseek screen (design-007, Hoai approved 2026-12-16):
// opened from the bottom dock, same right column as Playlists / the app's Settings.
// Inside are three tabs — Search · Downloads · Settings — but while the plugin is
// off or has no credentials the first-run setup shows IN PLACE OF the tabs. Nothing
// Soulseek goes into the app's global Settings panel.
//
// The panel owns the backend status, the enable/disable orchestration (with the
// `soulseek://enable` progress strip), and the live transfer snapshot + import
// events; the tabs are presentational and take data + callbacks. All backend calls
// go through the injectable `SlskIo` (real one in io.ts; tests pass a mock).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { S } from "../../shared/i18n";
import { realSlskIo } from "./io";
import {
  activeCount,
  needsSetup,
  type EnableConfig,
  type EnableError,
  type EnableProgress,
  type ImportItem,
  type SlskIo,
  isSucceeded,
  type SoulseekStatus,
  type Transfer,
  type TransferSnapshot,
} from "./types";
import { SlskSetup } from "./SlskSetup";
import { SlskSearch } from "./SlskSearch";
import { SlskDownloads } from "./SlskDownloads";
import { SlskSettings } from "./SlskSettings";

export type SlskTab = "search" | "downloads" | "settings";
export type { EnableError };

export function SoulseekPanel({
  io = realSlskIo,
  onImport,
  onPlayPath,
  onShowInLibrary,
  onToast,
  onDirty,
  initialTab = "search",
}: {
  io?: SlskIo;
  /** A completed file's local path — add it to the library/playlist flow. */
  onImport?: (path: string) => void;
  onPlayPath?: (path: string) => void;
  onShowInLibrary?: (path: string) => void;
  onToast?: (msg: string) => void;
  /** Report the Settings tab's unsaved state up so App can guard navigation. */
  onDirty?: (dirty: boolean) => void;
  initialTab?: SlskTab;
}) {
  const [status, setStatus] = useState<SoulseekStatus | null>(null);
  const [tab, setTab] = useState<SlskTab>(initialTab);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  // local paths for completed files (username\0filename → path), from import events.
  const [imports, setImports] = useState<Record<string, string>>({});

  // Enable orchestration (shared by the setup button and the header toggle).
  const [enabling, setEnabling] = useState(false);
  const [progress, setProgress] = useState<EnableProgress | null>(null);
  const [enableError, setEnableError] = useState<EnableError | null>(null);

  const ioRef = useRef(io);
  ioRef.current = io;

  const hydrateDownloads = useCallback(async () => {
    try {
      const [snap, resolved] = await Promise.all([
        ioRef.current.transfers?.().catch(() => null),
        ioRef.current.imports?.().catch(() => null),
      ]);
      if (snap?.transfers) setTransfers(snap.transfers);
      if (resolved?.length) {
        setImports((m) => {
          const next = { ...m };
          for (const p of resolved) next[`${p.username}\u0000${p.filename}`] = p.path;
          return next;
        });
      }
    } catch {
      /* ignore hydration failures while sidecar is starting */
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const st = await ioRef.current.status();
      setStatus(st);
      if (st?.running) void hydrateDownloads();
    } catch {
      /* backend not up (outside Tauri) — keep null → setup shows */
    }
  }, [hydrateDownloads]);

  // Initial status + a light poll so serverState (login) and running reflect reality.
  useEffect(() => {
    void refresh();
    const t = window.setInterval(() => void refresh(), 3000);
    return () => window.clearInterval(t);
  }, [refresh]);

  // Live transfer snapshots + import events while enabled.
  const enabled = !!status?.enabled;
  useEffect(() => {
    if (!enabled) {
      setTransfers([]);
      return;
    }
    let unT: (() => void) | undefined;
    let unI: (() => void) | undefined;
    let alive = true;
    void ioRef.current
      .listen<TransferSnapshot>("soulseek://transfer", (p) => alive && setTransfers(p.transfers))
      .then((u) => (alive ? (unT = u) : u()));
    void ioRef.current
      .listen<ImportItem>("soulseek://import", (p) => {
        if (!alive) return;
        setImports((m) => ({ ...m, [`${p.username}\u0000${p.filename}`]: p.path }));
        onImport?.(p.path);
      })
      .then((u) => (alive ? (unI = u) : u()));
    return () => {
      alive = false;
      unT?.();
      unI?.();
    };
  }, [enabled, onImport]);

  // Enable: optionally store credentials first, then boot slskd, streaming the
  // `soulseek://enable` progress strip and classifying any failure.
  const enable = useCallback(
    async (creds?: { username: string; password: string }, cfg?: EnableConfig) => {
      setEnabling(true);
      setEnableError(null);
      setProgress(null);
      let sawError = false;
      let un: (() => void) | undefined;
      try {
        un = await ioRef.current.listen<EnableProgress>("soulseek://enable", (p) => {
          if (p.phase === "error") {
            sawError = true;
            setEnableError({ kind: p.kind ?? "other", message: p.message ?? "" });
          } else {
            setProgress(p);
          }
        });
        if (creds?.username) await ioRef.current.setCredentials(creds.username, creds.password);
        const st = await ioRef.current.enable(cfg);
        setStatus(st);
        void refresh();
      } catch (e) {
        if (!sawError) setEnableError({ kind: "other", message: String(e) });
      } finally {
        un?.();
        setEnabling(false);
        setProgress(null);
      }
    },
    [refresh],
  );

  const disable = useCallback(async () => {
    try {
      await ioRef.current.disable();
    } catch (e) {
      onToast?.(String(e));
    }
    setTransfers([]);
    void refresh();
  }, [refresh, onToast]);

  // Header On/Off toggle: enabled → disable; off → boot (no creds; setup prompts).
  const toggle = useCallback(() => {
    if (enabling) return;
    if (status?.enabled) void disable();
    else void enable();
  }, [enabling, status?.enabled, disable, enable]);

  const localPathFor = useCallback(
    (t: Transfer): string | null => imports[`${t.username}\u0000${t.filename}`] ?? null,
    [imports],
  );

  // If the user navigates to Downloads while succeeded items have no localPath yet,
  // re-query resolved imports cleanly so previously completed files never stay stuck.
  useEffect(() => {
    if (tab !== "downloads" || !status?.running) return;
    if (transfers.some((t) => isSucceeded(t) && !imports[`${t.username}\u0000${t.filename}`])) {
      void hydrateDownloads();
    }
  }, [tab, status?.running, transfers, imports, hydrateDownloads]);

  const badge = useMemo(() => activeCount(transfers), [transfers]);
  const setup = needsSetup(status);

  return (
    <section className="featpanel slsk-panel" aria-label="Soulseek">
      <header className="featpanel-head slsk-head">
        <div>
          <p className="kicker">{setup ? S.slskSetupKicker : S.slskKicker}</p>
          <h1 className="featpanel-title">
            {setup
              ? S.slskSetupTitle
              : tab === "search"
                ? S.slskSearchTitle
                : tab === "downloads"
                  ? S.slskDownloadsTitle
                  : S.slskSettingsTitle}
          </h1>
        </div>
        <SlskToggle on={!!status?.enabled} busy={enabling} onToggle={toggle} />
      </header>

      {setup ? (
        <SlskSetup
          status={status}
          enabling={enabling}
          progress={progress}
          error={enableError}
          onEnable={(creds) => void enable(creds)}
          onRetry={() => void enable()}
        />
      ) : (
        <>
          <nav className="slsk-tabs" role="tablist" aria-label="Soulseek">
            <SlskTabBtn id="search" tab={tab} setTab={setTab} label={S.slskTabSearch} />
            <SlskTabBtn id="downloads" tab={tab} setTab={setTab} label={S.slskTabDownloads} badge={badge} />
            <SlskTabBtn id="settings" tab={tab} setTab={setTab} label={S.slskTabSettings} />
          </nav>

          <div className="slsk-tabbody" role="tabpanel">
            {/* Search stays mounted across tab switches (R69): hiding (not unmounting)
                keeps its results, query, filters, scroll position and live subscription
                alive, so switching to Downloads and back shows the same results and the
                live updates never stop. Downloads/Settings are presentational and read
                their state from this panel, so they mount on demand. */}
            <div className="slsk-tabpane" hidden={tab !== "search"}>
              <SlskSearch
                io={io}
                status={status}
                onToast={onToast}
                onDownloaded={(n) => {
                  onToast?.(`Queued ${n} file(s)`);
                  setTab("downloads");
                }}
                onStart={() => void enable()}
              />
            </div>
            {tab === "downloads" && (
              <SlskDownloads
                io={io}
                transfers={transfers}
                downloadsDir={status?.downloadsDir ?? null}
                localPathFor={localPathFor}
                onPlayPath={onPlayPath}
                onShowInLibrary={onShowInLibrary}
                onOpenFolder={io.openFolder ? (path) => { void io.openFolder?.(path).catch((e) => onToast?.(String(e))); } : undefined}
                onToast={onToast}
              />
            )}
            {tab === "settings" && (
              <SlskSettings
                io={io}
                status={status}
                busy={enabling}
                onEnable={(cfg) => void enable(undefined, cfg)}
                onDisable={() => void disable()}
                onApplied={() => void refresh()}
                onOpenFolder={io.openFolder ? (path) => { void io.openFolder?.(path).catch((e) => onToast?.(String(e))); } : undefined}
                onDirty={onDirty}
                onToast={onToast}
              />
            )}
          </div>
        </>
      )}
    </section>
  );
}

function SlskTabBtn({
  id,
  tab,
  setTab,
  label,
  badge,
}: {
  id: SlskTab;
  tab: SlskTab;
  setTab: (t: SlskTab) => void;
  label: string;
  badge?: number;
}) {
  const active = tab === id;
  return (
    <button
      type="button"
      role="tab"
      id={`slsk-tab-${id}`}
      aria-selected={active}
      className={"slsk-tab" + (active ? " active" : "")}
      onClick={() => setTab(id)}
    >
      {label}
      {!!badge && badge > 0 && (
        <span className="slsk-tabbadge" aria-label={`${badge} active`}>
          {badge}
        </span>
      )}
    </button>
  );
}

function SlskToggle({ on, busy, onToggle }: { on: boolean; busy: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={on ? S.slskOn : S.slskOff}
      className={"slsk-toggle" + (on ? " on" : "")}
      disabled={busy}
      onClick={onToggle}
    >
      <i className="slsk-toggle-dot" aria-hidden="true" />
      <span>{on ? S.slskOn : S.slskOff}</span>
    </button>
  );
}
