import { memo } from "react";
import { S } from "../../shared/i18n";
import {
  BADGE_COLOR,
  badgeKind,
  baseName,
  humanLength,
  humanSize,
  humanSpeed,
  type ResultFile,
  type ResultGroup,
} from "./types";

export const rateLabel = (hz: number) => (hz % 1000 === 0 ? `${hz / 1000}` : (hz / 1000).toFixed(1)) + " kHz";

function shortFolder(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return p;
  return "…\\" + parts.slice(-2).join("\\");
}

function FileRow({ file, onDownload }: { file: ResultFile; onDownload: () => void }) {
  const kind = badgeKind(file.format);
  const meta = [
    file.bitDepth ? `${file.bitDepth}-bit` : null,
    file.sampleRate ? rateLabel(file.sampleRate) : file.bitRate ? `${file.bitRate} kbps` : null,
    humanSize(file.size),
    humanLength(file.length),
  ].filter(Boolean);
  return (
    <div className="slsk-file">
      <div className="slsk-file-main">
        <span className="slsk-file-name" title={file.name || baseName(file.filename)}>{file.name || baseName(file.filename)}</span>
        <span className="slsk-file-meta">
          <span className="slsk-badge" style={{ background: BADGE_COLOR[kind] }}>
            {(file.format || "?").toUpperCase()}
          </span>
          {meta.join(" · ")}
        </span>
      </div>
      <button type="button" className="slsk-file-dl" aria-label={`${S.slskDownloadFile} ${file.name || baseName(file.filename)}`} onClick={onDownload}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12M7 11l5 5 5-5M5 20h14" /></svg>
      </button>
    </div>
  );
}

const GroupRow = memo(function GroupRow({ group, onDownload }: { group: ResultGroup; onDownload: (user: string, files: ResultFile[]) => void }) {
  const free = group.hasFreeUploadSlot;
  return (
    <li className="slsk-group">
      <div className="slsk-user">
        <span className={"slsk-user-dot" + (free ? " free" : " busy")} aria-hidden="true" />
        <b className="slsk-user-name">{group.username}</b>
        <span className="slsk-user-state">{free ? S.slskFreeSlot : S.slskQueued}</span>
        <span className="slsk-user-meta">
          {S.slskQueue} {group.queueLength} · {humanSpeed(group.uploadSpeed)}
        </span>
      </div>
      {group.folders.map((folder) => (
        <div className="slsk-folder-group" key={folder.folder}>
          <div className="slsk-folder">
            <span className="slsk-folder-ico" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
            </span>
            <span className="slsk-folder-path" title={folder.folder}>{shortFolder(folder.folder)}</span>
            <button
              type="button"
              className="slsk-folder-dl"
              onClick={() => onDownload(group.username, folder.files)}
            >
              ↓ {S.slskDownloadFolder} · {folder.files.length}
            </button>
          </div>
          {folder.files.map((f) => (
            <FileRow key={f.filename} file={f} onDownload={() => onDownload(group.username, [f])} />
          ))}
        </div>
      ))}
    </li>
  );
});

export const SlskResults = memo(function SlskResults({
  groups,
  truncated,
  onDownload,
  onShowMore,
}: {
  groups: ResultGroup[];
  truncated: boolean;
  onDownload: (user: string, files: ResultFile[]) => void;
  onShowMore: () => void;
}) {
  return (
    <ol className="slsk-results">
      {groups.map((g) => (
        <GroupRow key={g.username} group={g} onDownload={onDownload} />
      ))}
      {truncated && (
        <li className="slsk-more">
          <button type="button" className="slsk-link" onClick={onShowMore}>
            {S.slskShowMore}
          </button>
        </li>
      )}
    </ol>
  );
});
