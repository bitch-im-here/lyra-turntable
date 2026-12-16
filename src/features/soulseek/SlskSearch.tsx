// Search tab (design-007 SlskSearch). Query + quality filter chips → soulseek_search;
// live "Searching… N files · M users" with a spinner that STOPS when the event's
// `finished` is true; results grouped user → folder → file with format-badge colours
// (lossless green / DSD gold / lossy grey) and per-file + "Download folder (n)" actions.
// Empty / no-results / not-running / finished states.
//
// Performance (fix-slsk R62/R64): the text input is isolated in its own memoised
// `SearchBar` with LOCAL state, so typing never re-renders the (possibly 15k-file)
// results list — a search only runs on Enter / the button. The quality chips filter
// the CURRENT results in the UI instantly (slskd can't filter server-side), applied
// to every live update via `filterGroups`. The list is capped to a small window of
// rows (`capGroups` + "Show more") and live updates are coalesced to ≤4/s, so the
// DOM stays small and scrolling/typing stay responsive.

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
  type SearchUpdate,
  type SlskIo,
  type SoulseekStatus,
} from "./types";
import { anyFilterActive, capGroups, filterGroups, NO_FILTERS, uiToBackendFilters, type UiFilters } from "./filter";

const BIT_DEPTHS = [0, 16, 24];
const SAMPLE_RATES = [0, 44100, 48000, 96000, 192000];
const rateLabel = (hz: number) => (hz % 1000 === 0 ? `${hz / 1000}` : (hz / 1000).toFixed(1)) + " kHz";

// Initial number of list rows to render, and how many more each "Show more" adds.
// Keeps the DOM well under 200 rows even for a 15 633-file result (fix-slsk R64).
const INITIAL_ROWS = 120;
const ROWS_STEP = 120;
// Coalesce live search updates to at most one commit every 250 ms (≤4/s).
const COALESCE_MS = 250;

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
  // Quality chips live here (not in the input) so toggling re-filters the current
  // results live. The text query lives inside <SearchBar> and only arrives on submit.
  const [filters, setFilters] = useState<UiFilters>(NO_FILTERS);

  const [searching, setSearching] = useState(false);
  const [update, setUpdate] = useState<SearchUpdate | null>(null);
  const [searched, setSearched] = useState(false);
  const [rows, setRows] = useState(INITIAL_ROWS);
  // The submitted query (echoed in the "Searching…" / "Not found" states, R68). Lives
  // here (not in <SearchBar>'s local input state) so it survives and can be shown.
  const [query, setQuery] = useState("");
  // Non-null when the backend search call / subscription threw: show the error state
  // card instead of a silent blank or a misleading "no results" (R68).
  const [error, setError] = useState<string | null>(null);

  const unsubRef = useRef<(() => void) | null>(null);
  // The id of the current (or just-finished) search, so toggling a chip can push the
  // new filters to the backend (which re-filters its full result before the emit cap)
  // instead of re-searching — mem-002. Null before the first search of this mount.
  const searchIdRef = useRef<string | null>(null);
  // Coalescing (leading-edge throttle): the first payload renders immediately, then
  // further payloads are applied at most once every COALESCE_MS (≤4/s). slskd
  // replaces the whole (big) result set each tick, so this caps commits under a
  // fast stream without ever dropping the final one.
  const latestRef = useRef<SearchUpdate | null>(null);
  const appliedRef = useRef<SearchUpdate | null>(null);
  const flushTimer = useRef<number | null>(null);

  const clearFlush = useCallback(() => {
    if (flushTimer.current != null) {
      window.clearTimeout(flushTimer.current);
      flushTimer.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      unsubRef.current?.();
      clearFlush();
    },
    [clearFlush],
  );

  const runSearch = useCallback(
    async (raw: string) => {
      const q = raw.trim();
      if (!q || searching) return;
      unsubRef.current?.();
      unsubRef.current = null;
      searchIdRef.current = null;
      clearFlush();
      latestRef.current = null;
      appliedRef.current = null;
      setUpdate(null);
      setRows(INITIAL_ROWS);
      setSearched(true);
      setSearching(true);
      setQuery(q);
      setError(null);
      try {
        // Filtering is done in the UI (slskd doesn't filter by format/quality), so
        // the backend search is unfiltered — toggling a chip never needs a re-search.
        const id = await io.search(q);
        searchIdRef.current = id;
        const apply = (u: SearchUpdate) => {
          appliedRef.current = u;
          setUpdate(u);
        };
        const schedule = () => {
          flushTimer.current = window.setTimeout(() => {
            flushTimer.current = null;
            const u = latestRef.current;
            if (u && u !== appliedRef.current) {
              apply(u);
              schedule(); // keep draining while updates keep arriving
            }
          }, COALESCE_MS);
        };
        const un = await io.listen<SearchUpdate>(`soulseek://search/${id}`, (u) => {
          latestRef.current = u;
          if (u.finished) {
            clearFlush();
            apply(u);
            setSearching(false);
            // Keep the subscription OPEN after the search finishes: toggling a quality
            // chip calls soulseek_set_search_filters, which re-emits the (re-filtered)
            // result on this same channel — the listener must still receive it (mem-002).
          } else if (flushTimer.current == null) {
            // Leading edge: render the first payload now, then throttle the rest.
            apply(u);
            schedule();
          }
        });
        unsubRef.current = un;
      } catch (e) {
        setSearching(false);
        setError(String(e));
        onToast?.(String(e));
      }
    },
    [searching, io, onToast, clearFlush],
  );

  const clearFilters = useCallback(() => setFilters(NO_FILTERS), []);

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

  // Push chip changes to the backend so the FULL result is filtered before the emit
  // cap (mem-002): a broad query ("taylor", mostly MP3) with FLAC on surfaces FLAC
  // files past the first 2000. The backend re-emits on the same channel; the live UI
  // filter below is a harmless instant second pass while that round-trips. Skip the
  // initial render and any time there's no active search.
  const firstFilterPush = useRef(true);
  useEffect(() => {
    if (firstFilterPush.current) {
      firstFilterPush.current = false;
      return;
    }
    const id = searchIdRef.current;
    if (!id) return;
    io.setSearchFilters(id, uiToBackendFilters(filters)).catch((e) => onToast?.(String(e)));
  }, [filters, io, onToast]);

  // Live UI filtering (instant on chip toggle; also runs on every live update).
  const filtered = useMemo(() => filterGroups(update?.groups ?? [], filters), [update, filters]);
  const capped = useMemo(() => capGroups(filtered.groups, rows), [filtered.groups, rows]);
  const filtersActive = anyFilterActive(filters);
  // Counts come from Rust (mem-002): matchCount = files matching the filters across the
  // WHOLE result set (before the emit cap); shownCount = files the backend shipped
  // (≤ the 2000 cap). Fall back to the UI second-pass counts before the first backend
  // re-emit (or in tests with a no-op setSearchFilters).
  const matchCount = update?.matchCount ?? filtered.kept;
  const shownCount = useMemo(
    () => (update?.groups ?? []).reduce((n, g) => n + g.fileCount, 0),
    [update],
  );
  const showMore = useCallback(() => setRows((n) => n + ROWS_STEP), []);

  const notRunning = !status?.running;

  return (
    <div className="slsk-body slsk-search">
      <SearchBar onSearch={runSearch} disabled={notRunning} />

      <div className="slsk-chips" role="group" aria-label="Filters">
        <Chip on={filters.flac} onClick={() => setFilters((f) => ({ ...f, flac: !f.flac }))}>{S.slskFilterFlac}</Chip>
        <Chip on={filters.dsd} onClick={() => setFilters((f) => ({ ...f, dsd: !f.dsd }))}>{S.slskFilterDsd}</Chip>
        <Chip on={filters.lossless} onClick={() => setFilters((f) => ({ ...f, lossless: !f.lossless }))}>{S.slskFilterLossless}</Chip>
        <label className={"slsk-chip slsk-chip-sel" + (filters.minBits ? " on" : "")}>
          <span className="sr">≥ {S.slskFilterBitDepth}</span>
          <select aria-label={`≥ ${S.slskFilterBitDepth}`} value={filters.minBits} onChange={(e) => setFilters((f) => ({ ...f, minBits: +e.target.value }))}>
            {BIT_DEPTHS.map((b) => (
              <option key={b} value={b}>{b ? `≥ ${b}-bit` : `${S.slskFilterBitDepth}: any`}</option>
            ))}
          </select>
        </label>
        <label className={"slsk-chip slsk-chip-sel" + (filters.minRate ? " on" : "")}>
          <span className="sr">≥ {S.slskFilterSampleRate}</span>
          <select aria-label={`≥ ${S.slskFilterSampleRate}`} value={filters.minRate} onChange={(e) => setFilters((f) => ({ ...f, minRate: +e.target.value }))}>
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
            {filtersActive && <> · {matchCount} {S.slskMatch}</>}
            <span className="slsk-live-tag">{S.slskLive}</span>
          </p>
        ) : (
          <p className="slsk-found" role="status">
            ● <b>{S.slskFound} {update.fileCount} {S.slskFiles}</b> · {update.responseCount} {S.slskUsers} · {S.slskSearchComplete}
            {filtersActive && <> · {matchCount} {S.slskMatch}</>}
            {update.truncated && (
              <span className="slsk-truncated"> · {
                filtersActive
                  ? S.slskTruncatedMatch.replace("{shown}", String(shownCount)).replace("{total}", String(matchCount))
                  : S.slskTruncated.replace("{n}", String(shownCount))
              }</span>
            )}
          </p>
        )
      )}

      {/* Results or a state card. The order matters: never fall through to a silent
          blank (R68). While searching with nothing yet → the "Searching…" card; a
          finished search with 0 files → "No results for <query>"; files found but the
          filters hide them all → "No files match these filters" + Clear filters. */}
      {notRunning ? (
        <StateCard icon="dot" title={S.slskNotRunningTitle} body={S.slskNotRunningBody}>
          {onStart && (
            <button type="button" className="slsk-link" onClick={onStart}>{S.slskStartIt}</button>
          )}
        </StateCard>
      ) : error ? (
        <StateCard icon="dot" title={S.slskSearchErrorTitle} body={S.slskSearchErrorBody} />
      ) : !searched ? (
        <StateCard icon="search" title={S.slskSearchEmptyTitle} body={S.slskSearchEmptyBody} />
      ) : capped.groups.length ? (
        <SlskResults
          groups={capped.groups}
          truncated={capped.truncated}
          onDownload={downloadFiles}
          onShowMore={showMore}
        />
      ) : searching ? (
        <StateCard icon="spin" title={S.slskSearchingTitle} body={S.slskSearchingBody.replace("{q}", query)} />
      ) : filtersActive && (update?.fileCount ?? 0) > 0 ? (
        <StateCard icon="minus" title={S.slskNoMatchTitle} body={S.slskNoMatchBody}>
          <button type="button" className="slsk-link" onClick={clearFilters}>{S.slskClearFilters}</button>
        </StateCard>
      ) : (
        <StateCard icon="minus" title={S.slskNoResultsFor.replace("{q}", query)} body={S.slskNoResultsHint} />
      )}
    </div>
  );
}

// The text input is a separate, memoised component with LOCAL query state: typing
// re-renders only this bar, never the results list (fix-slsk R62). It reports the
// query up only when the user submits (Enter / the button).
const SearchBar = memo(function SearchBar({
  onSearch,
  disabled,
}: {
  onSearch: (query: string) => void;
  disabled: boolean;
}) {
  const [query, setQuery] = useState("");
  return (
    <form
      className="slsk-searchbar"
      onSubmit={(e) => {
        e.preventDefault();
        onSearch(query);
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
      <button type="submit" className="slsk-search-go" disabled={!query.trim() || disabled}>
        {S.slskSearchBtn}
      </button>
    </form>
  );
});

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className={"slsk-chip" + (on ? " on" : "")} aria-pressed={on} onClick={onClick}>
      {on && <span className="slsk-chip-check" aria-hidden="true">✓</span>}
      {children}
    </button>
  );
}

// The results list is a memoised unit: it re-renders only when the (capped,
// filtered) groups actually change — never when the user types in the search box
// (fix-slsk R62/R64). Exported so a render-count test can assert the memoisation.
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
  // NOTE: do NOT add the global `list` class here. `.list button { width:100%;
  // display:grid; … }` (specificity 0,1,1) outranks `.slsk-file-dl` / `.slsk-folder-dl`
  // (0,1,0) and stretched the per-file download button to the full row width, hiding
  // the filename and wrapping the meta one word per line (R67). The list styles itself.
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

function StateCard({
  icon,
  title,
  body,
  children,
}: {
  icon: "search" | "minus" | "dot" | "spin";
  title: string;
  body: string;
  children?: ReactNode;
}) {
  return (
    <div className={"slsk-state" + (icon === "dot" ? " slsk-state-warn" : "")} role="status" aria-live="polite">
      <span className="slsk-state-ico" aria-hidden="true">
        {icon === "spin" ? (
          <span className="slsk-spinner slsk-state-spinner" />
        ) : icon === "search" ? (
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
