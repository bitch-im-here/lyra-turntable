// Downloads tab (design-007 SlskTransfers). One row per file from the
// `soulseek://transfer` snapshot: downloading (%, speed, Cancel), queued (place,
// Cancel), succeeded ("Added to library", Play, Show in Library), failed (reason,
// Retry, Clear). "Clear finished" in the header; footer shows the downloads folder
// + total speed. The audio file is never modified — Play / Show in Library only
// read the imported local path.

import { useCallback } from "react";
import { S } from "../../shared/i18n";
import {
  humanSize,
  humanSpeed,
  isActive,
  isFailed,
  isQueued,
  isSucceeded,
  baseName,
  type SlskIo,
  type Transfer,
} from "./types";

export function SlskDownloads({
  io,
  transfers,
  downloadsDir,
  localPathFor,
  onPlayPath,
  onShowInLibrary,
  onOpenFolder,
  onToast,
}: {
  io: SlskIo;
  transfers: Transfer[];
  downloadsDir: string | null;
  localPathFor: (t: Transfer) => string | null;
  onPlayPath?: (path: string) => void;
  onShowInLibrary?: (path: string) => void;
  onOpenFolder?: (path: string) => void;
  onToast?: (msg: string) => void;
}) {
  // Header count: "active" = currently downloading (design wording); the live tab
  // badge separately counts active + queued (activeCount).
  const active = transfers.filter(isActive).length;
  const totalSpeed = transfers.filter(isActive).reduce((s, t) => s + (t.averageSpeed || 0), 0);
  const hasFinished = transfers.some((t) => isSucceeded(t) || isFailed(t));

  const cancel = useCallback(
    async (t: Transfer) => {
      try {
        await io.cancel(t.id);
      } catch (e) {
        onToast?.(String(e));
      }
    },
    [io, onToast],
  );

  const retry = useCallback(
    async (t: Transfer) => {
      try {
        await io.download(t.username, [{ filename: t.filename, size: t.size }]);
        onToast?.(S.slskRetry);
      } catch (e) {
        onToast?.(String(e));
      }
    },
    [io, onToast],
  );

  const clearFinished = useCallback(async () => {
    try {
      await io.clearFinished();
    } catch (e) {
      onToast?.(String(e));
    }
  }, [io, onToast]);

  return (
    <div className="slsk-body slsk-downloads">
      <div className="slsk-dl-head">
        <span className="slsk-dl-count">
          {transfers.length} {S.slskTransfers} · {active} {S.slskActive}
        </span>
        <button type="button" className="slsk-ghost" disabled={!hasFinished} onClick={() => void clearFinished()}>
          {S.slskClearFinished}
        </button>
      </div>

      {transfers.length === 0 ? (
        <div className="slsk-state" role="status">
          <span className="slsk-state-ico" aria-hidden="true">
            <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12M7 11l5 5 5-5M5 20h14" /></svg>
          </span>
          <p className="slsk-state-title">{S.slskDownloadsEmptyTitle}</p>
          <p className="slsk-state-body">{S.slskDownloadsEmptyBody}</p>
        </div>
      ) : (
        <ol className="slsk-dl-list">
          {transfers.map((t) => (
            <TransferRow
              key={t.id}
              t={t}
              downloadsDir={downloadsDir}
              localPath={localPathFor(t)}
              onCancel={() => void cancel(t)}
              onRetry={() => void retry(t)}
              onClear={() => void cancel(t)}
              onPlay={onPlayPath}
              onShow={onShowInLibrary}
              onOpenFolder={onOpenFolder}
            />
          ))}
        </ol>
      )}

      <div className="slsk-dl-foot">
        <span className="slsk-dl-folder" title={downloadsDir ?? ""}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
          {downloadsDir ? shortPath(downloadsDir) : "…"}
        </span>
        {onOpenFolder && downloadsDir && (
          <button type="button" className="slsk-ghost slsk-dl-openfoot" onClick={() => onOpenFolder(downloadsDir)}>
            {S.slskOpenFolder}
          </button>
        )}
        {totalSpeed > 0 && <span className="slsk-dl-speed">{humanSpeed(totalSpeed)} {S.slskTotal}</span>}
      </div>
    </div>
  );
}

function TransferRow({
  t,
  downloadsDir,
  localPath,
  onCancel,
  onRetry,
  onClear,
  onPlay,
  onShow,
  onOpenFolder,
}: {
  t: Transfer;
  downloadsDir: string | null;
  localPath: string | null;
  onCancel: () => void;
  onRetry: () => void;
  onClear: () => void;
  onPlay?: (path: string) => void;
  onShow?: (path: string) => void;
  onOpenFolder?: (path: string) => void;
}) {
  const done = isSucceeded(t);
  const failed = isFailed(t);
  const queued = isQueued(t);
  const cls = done ? "done" : failed ? "failed" : queued ? "queued" : "active";
  const pct = Math.max(0, Math.min(100, Math.round(t.percentComplete || 0)));

  return (
    <li className={"slsk-dl-row " + cls} data-state={cls}>
      <div className="slsk-dl-rowtop">
        <div className="slsk-dl-names">
          <span className="slsk-dl-name">{baseName(t.filename)}</span>
          <span className="slsk-dl-from">{S.slskFrom} {t.username}</span>
        </div>
        <div className="slsk-dl-actions">
          {done ? (
            // A finished download with a known local path gets a normal primary Play
            // button + Show in Library. Until the import event lands (localPath null)
            // the path isn't known yet, so show an "Importing…" chip instead of a
            // faded, dead button (task 4 / R71).
            localPath ? (
              <>
                <button type="button" className="slsk-dl-play" onClick={() => onPlay?.(localPath)}>
                  ▶ {S.slskPlay}
                </button>
                <button type="button" className="slsk-ghost" onClick={() => onShow?.(localPath)}>
                  {S.slskShowInLibrary}
                </button>
                {onOpenFolder && (
                  <button type="button" className="slsk-ghost" onClick={() => onOpenFolder(localPath)}>
                    {S.slskOpenFolder}
                  </button>
                )}
              </>
            ) : (
              <>
                <span className="slsk-dl-importing" role="status">{S.slskImporting}</span>
                {onOpenFolder && downloadsDir && (
                  <button type="button" className="slsk-ghost" onClick={() => onOpenFolder(downloadsDir)}>
                    {S.slskOpenFolder}
                  </button>
                )}
              </>
            )
          ) : failed ? (
            <>
              <button type="button" className="slsk-ghost" onClick={onRetry}>{S.slskRetry}</button>
              <button type="button" className="slsk-ghost" onClick={onClear}>{S.slskClear}</button>
            </>
          ) : (
            <button type="button" className="slsk-ghost" onClick={onCancel}>{S.slskCancel}</button>
          )}
        </div>
      </div>

      <div className="slsk-dl-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <i className={"slsk-dl-fill " + cls + (queued ? " striped" : "")} style={{ width: done ? "100%" : `${pct}%` }} />
      </div>

      <p className="slsk-dl-status">
        {done ? (
          <>✓ {S.slskAddedToLibrary} · {humanSize(t.size)}</>
        ) : failed ? (
          <>{S.slskFailed} · {t.exception || "error"}</>
        ) : queued ? (
          <>{S.slskQueuedLine} · #{t.placeInQueue ?? "?"} {S.slskInLine}</>
        ) : (
          <>{S.slskDownloading} · {pct}% · {humanSpeed(t.averageSpeed || 0)}</>
        )}
      </p>
    </li>
  );
}

function shortPath(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 3) return p;
  return "…\\" + parts.slice(-3).join("\\");
}
