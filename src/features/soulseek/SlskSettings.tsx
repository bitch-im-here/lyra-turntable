// Settings tab (design-007 SlskSettings) — the THIRD tab of the one Soulseek
// screen, NOT a section of the app's global Settings. Enable toggle, account
// (change credentials), downloads folder, share-folder picker (default NO shares;
// library roots offered unchecked, read-only), ports (web auto + listen), and
// greyed "Coming soon" upload slots / speed limit. Apply / Cancel with an
// "Unsaved changes" badge, like the app's Settings. Applying ports / downloads /
// shares restarts slskd (re-runs enable with the new config); the UI shows
// "Restarting…". Changing the account restarts slskd on its own (backend).

import { useEffect, useMemo, useRef, useState } from "react";
import { S } from "../../shared/i18n";
import type { EnableConfig, SlskIo, SoulseekStatus } from "./types";
import { isLoggedIn } from "./types";

type Draft = {
  webPort: string; // "" = auto
  listenPort: string; // "" = auto
  downloadsDir: string;
  shares: string[];
};

export function SlskSettings({
  io,
  status,
  busy,
  onEnable,
  onDisable,
  onApplied,
  onDirty,
  onOpenFolder,
  onToast,
}: {
  io: SlskIo;
  status: SoulseekStatus | null;
  busy: boolean;
  onEnable: (cfg?: EnableConfig) => void;
  onDisable: () => void;
  onApplied: () => void;
  onDirty?: (dirty: boolean) => void;
  onOpenFolder?: (path: string) => void;
  onToast?: (msg: string) => void;
}) {
  const baseline = useMemo<Draft>(
    () => ({ webPort: "", listenPort: "", downloadsDir: status?.downloadsDir ?? "", shares: [] }),
    [status?.downloadsDir],
  );
  const [saved, setSaved] = useState<Draft>(baseline);
  const [draft, setDraft] = useState<Draft>(baseline);
  const [roots, setRoots] = useState<string[]>([]);
  const [changing, setChanging] = useState(false); // account dialog open

  // Pick up the downloads dir once the status arrives.
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || !status) return;
    seeded.current = true;
    setSaved(baseline);
    setDraft(baseline);
    void io.libraryRoots().then(setRoots).catch(() => setRoots([]));
  }, [status, baseline, io]);

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved]);
  const lastDirty = useRef(false);
  useEffect(() => {
    if (lastDirty.current !== dirty) {
      lastDirty.current = dirty;
      onDirty?.(dirty);
    }
  }, [dirty, onDirty]);
  useEffect(() => () => onDirty?.(false), [onDirty]);

  const edit = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const toggleShare = (path: string) =>
    setDraft((d) => ({
      ...d,
      shares: d.shares.includes(path) ? d.shares.filter((s) => s !== path) : [...d.shares, path],
    }));

  const apply = () => {
    const cfg: EnableConfig = {};
    if (draft.webPort.trim()) cfg.webPort = Number(draft.webPort.trim()) || undefined;
    if (draft.listenPort.trim()) cfg.listenPort = Number(draft.listenPort.trim()) || undefined;
    if (draft.downloadsDir.trim()) cfg.downloadsDir = draft.downloadsDir.trim();
    cfg.shares = draft.shares;
    setSaved(draft);
    onEnable(cfg); // restarts slskd with the new config
    onToast?.(S.slskRestarting);
  };
  const cancel = () => setDraft(saved);

  const addShareFolder = async () => {
    const p = await io.pickFolder(S.slskAddShare);
    if (p && !draft.shares.includes(p)) {
      setRoots((r) => (r.includes(p) ? r : [...r, p]));
      edit({ shares: [...draft.shares, p] });
    }
  };

  const browseDownloads = async () => {
    const p = await io.pickFolder(S.slskSetDownloadsFolder);
    if (p) edit({ downloadsDir: p });
  };

  return (
    <div className="slsk-body slsk-settings">
      <div className="slsk-set-body">
        {/* Engine */}
        <fieldset className="slsk-sfield">
          <legend>{S.slskSetEngine}</legend>
          <div className="slsk-engine-card">
            <div>
              <b>{S.slskSetPlugin}</b>
              <p className="slsk-engine-state">
                <span className={"slsk-user-dot" + (status?.running ? " free" : " busy")} aria-hidden="true" />
                {status?.running ? S.slskRunning : S.slskStoppedState}
                {status?.running && (
                  <>
                    {" "}· slskd {status.slskdVersion}
                  </>
                )}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={!!status?.enabled}
              aria-label={S.slskSetPlugin}
              className={"slsk-toggle" + (status?.enabled ? " on" : "")}
              disabled={busy}
              onClick={() => (status?.enabled ? onDisable() : onEnable())}
            >
              <i className="slsk-toggle-dot" aria-hidden="true" />
              <span>{status?.enabled ? S.slskOn : S.slskOff}</span>
            </button>
          </div>
        </fieldset>

        {/* Account */}
        <fieldset className="slsk-sfield">
          <legend>{S.slskSetAccount}</legend>
          <div className="slsk-row-inline">
            <div className="slsk-ro-field">
              {status?.hasCredentials ? (
                <>
                  {status.username ? <b className="slsk-acct-user">{status.username}</b> : null}
                  {status.username ? " · " : null}
                  {isLoggedIn(status) ? S.slskConnected : status?.running ? S.slskNotLoggedIn : S.slskSignedInStored}
                </>
              ) : (
                "—"
              )}
            </div>
            <button type="button" className="slsk-ghost" onClick={() => setChanging(true)}>{S.slskChangeBtn}</button>
          </div>
          <p className="hint">{S.slskAccountHint}</p>
          {changing && (
            <AccountDialog
              io={io}
              onClose={() => setChanging(false)}
              onSaved={() => {
                setChanging(false);
                onToast?.(S.slskRestarting);
                onApplied();
              }}
            />
          )}
        </fieldset>

        {/* Downloads folder */}
        <fieldset className="slsk-sfield">
          <legend><label htmlFor="slsk-dldir">{S.slskSetDownloadsFolder}</label></legend>
          <div className="slsk-row-inline">
            <input
              id="slsk-dldir"
              className="slsk-ro-field"
              type="text"
              value={draft.downloadsDir}
              onChange={(e) => edit({ downloadsDir: e.target.value })}
            />
            <button type="button" className="slsk-ghost" onClick={() => void browseDownloads()}>{S.slskBrowseBtn}</button>
            {onOpenFolder && (
              <button
                type="button"
                className="slsk-ghost"
                disabled={!(draft.downloadsDir || status?.downloadsDir)}
                onClick={() => onOpenFolder(draft.downloadsDir || status?.downloadsDir || "")}
              >
                {S.slskOpenFolder}
              </button>
            )}
          </div>
        </fieldset>

        {/* Shared folders */}
        <fieldset className="slsk-sfield">
          <legend>{S.slskSetShares}</legend>
          <p className="hint">{S.slskSharesIntro}</p>
          <div className="slsk-shares">
            {roots.length === 0 && draft.shares.length === 0 && (
              <p className="slsk-shares-empty">{S.slskSharesWarn}</p>
            )}
            {roots.map((root) => (
              <label key={root} className="slsk-share-row">
                <input type="checkbox" checked={draft.shares.includes(root)} onChange={() => toggleShare(root)} />
                <span className="slsk-share-path" title={root}>{root}</span>
                <span className="slsk-ro-tag">{S.slskReadOnly}</span>
              </label>
            ))}
            <button type="button" className="slsk-addshare" onClick={() => void addShareFolder()}>{S.slskAddShare}</button>
          </div>
        </fieldset>

        {/* Ports */}
        <fieldset className="slsk-sfield">
          <legend>{S.slskPorts}</legend>
          <div className="slsk-ports">
            <div className="slsk-port">
              <label htmlFor="slsk-webport">{S.slskWebPort}</label>
              <input id="slsk-webport" type="text" inputMode="numeric" placeholder={`5030 · ${S.slskWebPortAuto}`} value={draft.webPort} onChange={(e) => edit({ webPort: e.target.value })} />
            </div>
            <div className="slsk-port">
              <label htmlFor="slsk-listenport">{S.slskListenPort}</label>
              <input id="slsk-listenport" type="text" inputMode="numeric" placeholder={S.slskWebPortAuto} value={draft.listenPort} onChange={(e) => edit({ listenPort: e.target.value })} />
            </div>
          </div>
          <p className="hint">{S.slskPortsHint}</p>
        </fieldset>

        {/* Uploads — Coming soon (greyed) */}
        <fieldset className="slsk-sfield slsk-uploads" aria-disabled="true">
          <legend>{S.slskUploads} <span className="slsk-soon">{S.slskComingSoon}</span></legend>
          <div className="slsk-ports">
            <div className="slsk-port">
              <label>{S.slskUploadSlots}</label>
              <input type="text" value="2" disabled aria-disabled="true" />
            </div>
            <div className="slsk-port">
              <label>{S.slskSpeedLimit}</label>
              <input type="text" value={S.slskUnlimited} disabled aria-disabled="true" />
            </div>
          </div>
        </fieldset>
      </div>

      {/* Apply bar */}
      <div className="slsk-applybar">
        <span className={"slsk-applybar-note" + (dirty ? " unsaved" : "")}>
          {dirty ? <>● {S.unsavedLabel}</> : S.settingsAllSaved}
        </span>
        <div className="slsk-applybar-btns">
          <button type="button" className="slsk-ghost" onClick={cancel} disabled={!dirty || busy}>{S.slskCancelBtn}</button>
          <button type="button" className="slsk-primary slsk-apply" onClick={apply} disabled={!dirty || busy}>
            {busy ? S.slskRestarting : S.applyBtn}
          </button>
        </div>
      </div>
    </div>
  );
}

function AccountDialog({ io, onClose, onSaved }: { io: SlskIo; onClose: () => void; onSaved: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (!username.trim()) return;
    setSaving(true);
    try {
      await io.setCredentials(username.trim(), password);
      onSaved();
    } catch {
      setSaving(false);
    }
  };
  return (
    <div className="slsk-acct">
      <div className="slsk-field">
        <label htmlFor="slsk-acct-user">{S.slskUsernameLabel}</label>
        <input id="slsk-acct-user" type="text" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} />
      </div>
      <div className="slsk-field">
        <label htmlFor="slsk-acct-pass">{S.slskPasswordLabel}</label>
        <input id="slsk-acct-pass" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </div>
      <div className="slsk-acct-btns">
        <button type="button" className="slsk-ghost" onClick={onClose}>{S.slskCancelBtn}</button>
        <button type="button" className="slsk-primary" disabled={!username.trim() || saving} onClick={() => void save()}>
          {S.slskSaveBtn}
        </button>
      </div>
    </div>
  );
}
