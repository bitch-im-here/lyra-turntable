// Search tab (design-007 SlskSearch). Query + quality filter chips → soulseek_search;
// live "Searching… N files · M users" with a spinner that STOPS when the event's
// `finished` is true; results grouped user → folder → file with format-badge colours
// (lossless green / DSD gold / lossy grey) and per-file + "Download folder (n)" actions.
// Empty / no-results / not-running / finished states.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { S } from "../../strings";
import {
  BADGE_COLOR,
  badgeKind,
  baseName,
  humanLength,
  humanSize,
  humanSpeed,
  type ResultFile,
  type ResultGroup,
  type SearchFilters,
  type SearchUpdate,
  type SlskIo,
  type SoulseekStatus,
} from "./types";

const BIT_DEPTHS = [0, 16, 24];
const SAMPLE_RATES = [0, 44100, 48000, 96000, 192000];
const rateLabel = (hz: number) => (hz % 1000 === 0 ? `${hz / 1000}` : (hz / 1000).toFixed(1)) + " kHz";

export function SlskSearch({
  io,
  status,
  onToast,
  onDownloaded,
  onStart,
}: {
  io: SlskIo;
  status: SoulseekStatus | null;
  onToast?: (msg: string) => void;
  onDownloaded?: (count: number) => void;
  onStart?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [flac, setFlac] = useState(false);
  const [dsd, setDsd] = useState(false);
  const [lossless, setLossless] = useState(false);
  const [minBits, setMinBits] = useState(0);
  const [minRate, setMinRate] = useState(0);

  const [searching, setSearching] = useState(false);
  const [update, setUpdate] = useState<SearchUpdate | null>(null);
  const [searched, setSearched] = useState(false);
  const unsubRef = useRef<(() => void) | null>(null);

  useEffect(() => () => unsubRef.current?.(), []);

  const buildFilters = useCallback((): SearchFilters | undefined => {
    const formats: string[] = [];
    if (flac) formats.push("flac");
    if (dsd) formats.push("dsf", "dff");
    const f: SearchFilters = {};
    if (formats.length) f.formats = formats;
    if (lossless) f.losslessOnly = true;
    if (minBits) f.minBitDepth = minBits;
    if (minRate) f.minSampleRate = minRate;
    return Object.keys(f).length ? f : undefined;
  }, [flac, dsd, lossless, minBits, minRate]);

  const runSearch = useCallback(async () => {
    const q = query.trim();
    if (!q || searching) return;
    unsubRef.current?.();
    unsubRef.current = null;
    setUpdate(null);
    setSearched(true);
    setSearching(true);
    try {
      const id = await io.search(q, buildFilters());
      const un = await io.listen<SearchUpdate>(`soulseek://search/${id}`, (u) => {
        setUpdate(u);
        if (u.finished) {
          setSearching(false);
          unsubRef.current?.();
          unsubRef.current = null;
        }
      });
      // If the search already finished before we subscribed, the next tick covers it;
      // store the unsub so a new search / unmount cleans up.
      unsubRef.current = un;
    } catch (e) {
      setSearching(false);
      onToast?.(String(e));
    }
  }, [query, searching, io, buildFilters, onToast]);

  const downloadFiles = useCallback(
    async (user: string, files: ResultFile[]) => {
      try {
        await io.download(
          user,
          files.map((f) => ({ filename: f.filename, size: f.size })),
        );
        onDownloaded?.(files.length);
      } catch (e) {
        onToast?.(String(e));
      }
    },
    [io, onToast, onDownloaded],
  );

  const groups = update?.groups ?? [];
  const notRunning = !status?.running;

  return (
    <div className="slsk-body slsk-search">
      <form
        className="slsk-searchbar"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
      >
        <span className="slsk-search-ico" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
        </span>
        <input
          type="text"
          aria-label={S.slskSearchBtn}
          placeholder={S.slskSearchPlaceholder}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="submit" className="slsk-search-go" disabled={!query.trim() || notRunning}>
          {S.slskSearchBtn}
        </button>
      </form>

      <div className="slsk-chips" role="group" aria-label="Filters">
        <Chip on={flac} onClick={() => setFlac((v) => !v)}>{S.slskFilterFlac}</Chip>
        <Chip on={dsd} onClick={() => setDsd((v) => !v)}>{S.slskFilterDsd}</Chip>
        <Chip on={lossless} onClick={() => setLossless((v) => !v)}>{S.slskFilterLossless}</Chip>
        <label className={"slsk-chip slsk-chip-sel" + (minBits ? " on" : "")}>
          <span className="sr">≥ {S.slskFilterBitDepth}</span>
          <select aria-label={`≥ ${S.slskFilterBitDepth}`} value={minBits} onChange={(e) => setMinBits(+e.target.value)}>
            {BIT_DEPTHS.map((b) => (
              <option key={b} value={b}>{b ? `≥ ${b}-bit` : `${S.slskFilterBitDepth}: any`}</option>
            ))}
          </select>
        </label>
        <label className={"slsk-chip slsk-chip-sel" + (minRate ? " on" : "")}>
          <span className="sr">≥ {S.slskFilterSampleRate}</span>
          <select aria-label={`≥ ${S.slskFilterSampleRate}`} value={minRate} onChange={(e) => setMinRate(+e.target.value)}>
            {SAMPLE_RATES.map((r) => (
              <option key={r} value={r}>{r ? `≥ ${rateLabel(r)}` : `${S.slskFilterSampleRate}: any`}</option>
            ))}
          </select>
        </label>
      </div>

      {/* Live counter / finished line */}
      {searched && update && (
        searching ? (
          <p className="slsk-live" role="status" aria-live="polite">
            <span className="slsk-spinner" aria-hidden="true" />
            <b>{S.slskSearching}</b> {update.fileCount} {S.slskFiles} · {update.responseCount} {S.slskUsers}
            <span className="slsk-live-tag">{S.slskLive}</span>
          </p>
        ) : (
          <p className="slsk-found" role="status">
            ● <b>{S.slskFound} {update.fileCount} {S.slskFiles}</b> · {update.responseCount} {S.slskUsers} · {S.slskSearchComplete}
          </p>
        )
      )}

      {/* Results or a state card */}
      {notRunning ? (
        <StateCard icon="dot" title={S.slskNotRunningTitle} body={S.slskNotRunningBody}>
          {onStart && (
            <button type="button" className="slsk-link" onClick={onStart}>{S.slskStartIt}</button>
          )}
        </StateCard>
      ) : !searched ? (
        <StateCard icon="search" title={S.slskSearchEmptyTitle} body={S.slskSearchEmptyBody} />
      ) : groups.length ? (
        <ol className="slsk-results">
          {groups.map((g) => (
            <GroupRow key={g.username} group={g} onDownload={downloadFiles} />
          ))}
        </ol>
      ) : !searching ? (
        <StateCard icon="minus" title={S.slskNoResultsTitle} body={S.slskNoResultsBody} />
      ) : null}
    </div>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className={"slsk-chip" + (on ? " on" : "")} aria-pressed={on} onClick={onClick}>
      {on && <span className="slsk-chip-check" aria-hidden="true">✓</span>}
      {children}
    </button>
  );
}

function GroupRow({ group, onDownload }: { group: ResultGroup; onDownload: (user: string, files: ResultFile[]) => void }) {
  const free = group.hasFreeUploadSlot;
  return (
    <li className="slsk-group">
      <div className="slsk-user">
        <span className={"slsk-user-dot" + (free ? " free" : " busy")} aria-hidden="true" />
        <b>{group.username}</b>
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
        <span className="slsk-file-name">{file.name || baseName(file.filename)}</span>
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

function StateCard({
  icon,
  title,
  body,
  children,
}: {
  icon: "search" | "minus" | "dot";
  title: string;
  body: string;
  children?: ReactNode;
}) {
  return (
    <div className={"slsk-state" + (icon === "dot" ? " slsk-state-warn" : "")} role="status">
      <span className="slsk-state-ico" aria-hidden="true">
        {icon === "search" ? (
          <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
        ) : icon === "minus" ? (
          <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><circle cx="12" cy="12" r="9" /><path d="M8 12h8" /></svg>
        ) : (
          <span className="slsk-state-busydot" />
        )}
      </span>
      <p className="slsk-state-title">{title}</p>
      <p className="slsk-state-body">{body}{children ? <> {children}</> : null}</p>
    </div>
  );
}

function shortFolder(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return p;
  return "…\\" + parts.slice(-2).join("\\");
}
