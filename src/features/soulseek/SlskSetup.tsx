// First-run setup (design-007 SlskSetup) — shown IN PLACE OF the tabs while the
// plugin is off or has no credentials. Four one-sentence points, username +
// password (password stored via the backend credential manager, never shown
// again), and one primary "Enable Soulseek" button that becomes a disabled phase
// strip (downloading ~55 MB → verifying → starting) until it resolves. Error
// states: wrong password, port busy (auto-bumped), download failed (Retry).

import { useState } from "react";
import { S } from "../../strings";
import type { EnableProgress, SoulseekStatus } from "./types";
import { isLoggedIn } from "./types";
import type { EnableError } from "./SoulseekPanel";

const POINTS = [S.slskPoint1, S.slskPoint2, S.slskPoint3, S.slskPoint4] as const;

function phaseLabel(progress: EnableProgress | null): string {
  if (!progress) return S.slskEnabling;
  switch (progress.phase) {
    case "downloading": {
      if (progress.total && progress.bytes != null) {
        const pct = Math.min(100, Math.round((progress.bytes / progress.total) * 100));
        return `${S.slskPhaseDownloading} ${pct}%`;
      }
      return `${S.slskPhaseDownloading} ~55 MB…`;
    }
    case "verifying":
      return S.slskPhaseVerifying;
    case "starting":
      return S.slskPhaseStarting;
    default:
      return S.slskEnabling;
  }
}

function errorText(e: EnableError): string {
  switch (e.kind) {
    case "auth":
      return S.slskErrAuth;
    case "port":
      return S.slskErrPort;
    case "download":
      return S.slskErrDownload;
    default:
      return S.slskErrOther;
  }
}

export function SlskSetup({
  status,
  enabling,
  progress,
  error,
  onEnable,
  onRetry,
}: {
  status: SoulseekStatus | null;
  enabling: boolean;
  progress: EnableProgress | null;
  error: EnableError | null;
  onEnable: (creds?: { username: string; password: string }) => void;
  onRetry: () => void;
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const pct =
    progress?.phase === "downloading" && progress.total && progress.bytes != null
      ? Math.min(100, Math.round((progress.bytes / progress.total) * 100))
      : null;

  const submit = () => {
    const u = username.trim();
    onEnable(u ? { username: u, password } : undefined);
  };

  return (
    <div className="slsk-body slsk-setup">
      <ul className="slsk-points">
        {POINTS.map((p, i) => (
          <li key={i}>
            <span className="slsk-point-ico" aria-hidden="true">
              {POINT_ICONS[i]}
            </span>
            <span>{p}</span>
          </li>
        ))}
      </ul>

      {status?.running && isLoggedIn(status) && (
        <p className="slsk-statusline ok" role="status">
          ● {S.slskConnected} · {S.slskLoggedInAs} <b>{username || "…"}</b>
        </p>
      )}

      <div className="slsk-field">
        <label htmlFor="slsk-user">{S.slskUsernameLabel}</label>
        <input
          id="slsk-user"
          type="text"
          autoComplete="username"
          value={username}
          disabled={enabling}
          onChange={(e) => setUsername(e.target.value)}
        />
      </div>

      <div className="slsk-field">
        <label htmlFor="slsk-pass">{S.slskPasswordLabel}</label>
        <input
          id="slsk-pass"
          type="password"
          autoComplete="current-password"
          value={password}
          disabled={enabling}
          onChange={(e) => setPassword(e.target.value)}
        />
        <p className="hint">{S.slskPasswordHint}</p>
      </div>

      {enabling ? (
        <div className="slsk-enable-strip" role="status" aria-live="polite">
          <span className="slsk-spinner" aria-hidden="true" />
          <span className="slsk-enable-label">{phaseLabel(progress)}</span>
          <div className="slsk-enable-bar">
            <i
              className={"slsk-enable-fill" + (pct == null ? " indet" : "")}
              style={pct == null ? undefined : { width: `${pct}%` }}
            />
          </div>
        </div>
      ) : (
        <>
          <button type="button" className="slsk-primary" onClick={submit}>
            {S.slskEnableBtn}
          </button>
          <p className="slsk-enable-sub">{S.slskEnableSub}</p>
        </>
      )}

      {error && !enabling && (
        <div className={"slsk-error" + (error.kind === "port" ? " warn" : "")} role="alert">
          <span className="slsk-error-dot" aria-hidden="true" />
          <span>{errorText(error)}</span>
          {error.kind !== "port" && (
            <button type="button" className="slsk-link" onClick={onRetry}>
              {S.slskRetry}
            </button>
          )}
        </div>
      )}

      <p className="slsk-agpl">
        <span className="slsk-agpl-ico" aria-hidden="true">ⓘ</span>
        <span>{S.slskAgplNote}</span>
      </p>
    </div>
  );
}

// Tiny inline stroke glyphs for the four points (search / download / share / power).
const POINT_ICONS = [
  <svg key="s" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>,
  <svg key="d" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12M7 11l5 5 5-5M5 20h14" /></svg>,
  <svg key="h" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="6" cy="12" r="2.2" /><circle cx="18" cy="6" r="2.2" /><circle cx="18" cy="18" r="2.2" /><path d="M8 11l8-4M8 13l8 4" /></svg>,
  <svg key="p" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M12 4v8M7.5 6.5a7 7 0 1 0 9 0" /></svg>,
];
