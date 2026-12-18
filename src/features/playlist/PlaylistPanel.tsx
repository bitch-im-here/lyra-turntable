import { useEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import type { PlayerBackend } from "../../entities/playback";
import { S } from "../../shared/i18n";
import { fmt } from "../../shared/lib/format";
import { Dropdown, TrackRow } from "../../shared/ui";
import { verdictMeta } from "../quality";
import {
  PLAYLIST_SORT_OPTIONS,
  computeSortOrder,
  remapSelection,
  trackMatchesQuery,
  type PlaylistSortKey,
} from "./playlistFilter";

type VerdictLookup = (trackKey: string | null | undefined) => { verdict: string; reason: string } | null;

export function PlaylistPanel({
  p,
  backend,
  showList,
  selIsDefault,
  toast,
  listRef,
  sel,
  setSel,
  anchor,
  verdictFor,
  onToggleSidebar,
  onClearShown,
  onNewPlaylist,
  onAddFiles,
  onAddFolder,
  onLoadPlaylist,
  onToast,
}: {
  p: PlayerBackend;
  backend: "foobar" | "native";
  showList: boolean;
  selIsDefault: boolean;
  toast: string;
  listRef: RefObject<HTMLOListElement>;
  sel: Set<number>;
  setSel: (s: Set<number>) => void;
  anchor: MutableRefObject<number>;
  verdictFor: VerdictLookup;
  onToggleSidebar?: () => void;
  onClearShown: () => void;
  onNewPlaylist: () => void;
  onAddFiles: () => void;
  onAddFolder: () => void;
  onLoadPlaylist: () => void;
  onToast: (msg: string) => void;
}) {
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<PlaylistSortKey>("custom");
  const [drag, setDrag] = useState<{ from: number; over: number } | null>(null);
  const press = useRef<{ i: number; y: number; id: number } | null>(null);
  const justDragged = useRef(false);

  useEffect(() => {
    setQuery("");
    setSortBy("custom");
  }, [p.selected]);

  const filtering = query.trim().length > 0;
  const visible = useMemo(
    () => p.list.map((t, origIndex) => ({ t, origIndex })).filter(({ t }) => trackMatchesQuery(t, query)),
    [p.list, query],
  );

  const applySort = (next: PlaylistSortKey) => {
    if (next === "custom") {
      setSortBy("custom");
      return;
    }
    if (!p.sortItems || p.list.length <= 1) return;
    setSortBy(next);
    const order = computeSortOrder(p.list, next);
    if (sel.size) {
      const nextSel = remapSelection(sel, order);
      setSel(nextSel);
      const mappedAnchor = anchor.current >= 0 ? order.indexOf(anchor.current) : -1;
      if (mappedAnchor >= 0) anchor.current = mappedAnchor;
    }
    void p.sortItems(order);
  };

  const frac = p.duration ? p.position / p.duration : 0;

  return (
    <>
      <aside id="sidebar" className="card" aria-label="Playlist">
        <p className="kicker">{p.state === "playing" ? "Now playing" : p.state === "paused" ? "Paused" : "Stopped"}</p>
        <h1 className="title">{p.track?.title || (p.connected ? "Nothing playing" : backend === "native" ? S.engineStarting : "Starting foobar2000…")}</h1>
        {p.track && (p.track.artist || p.track.album) && <p className="artist">{[p.track.artist, p.track.album].filter(Boolean).join(" — ")}</p>}

        <div className="seekrow">
          <span>{fmt(p.position)}</span>
          <input
            type="range"
            min={0}
            max={1000}
            value={Math.round(frac * 1000)}
            onChange={(e) => p.duration && p.seek((+e.target.value / 1000) * p.duration)}
            aria-label="Position in track"
            disabled={!p.duration}
          />
          <span>{fmt(p.duration)}</span>
        </div>

        <div className="plhead">
          <label className="sr" htmlFor="pl">Playlist</label>
          <Dropdown
            id="pl"
            className="pl"
            value={p.selected ?? ""}
            onChange={(v) => { setConfirmClear(false); void p.selectPlaylist(v); }}
            options={p.playlists.map((pl) => ({ value: pl.id, label: `${pl.title} · ${pl.itemCount}` }))}
          />
          <button className="mini" title="New playlist (Ctrl+N)" aria-label="New playlist" onClick={onNewPlaylist}>＋</button>
          {p.deletePlaylist && (
            <button
              className={"mini " + (confirmDelete ? "danger" : "")}
              aria-label="Delete this playlist"
              title={selIsDefault ? "The Default Playlist cannot be deleted" : "Delete this playlist"}
              disabled={!p.selected || selIsDefault}
              onClick={() => {
                if (!confirmDelete) { setConfirmDelete(true); setTimeout(() => setConfirmDelete(false), 3000); return; }
                setConfirmDelete(false);
                const selectedPl = p.playlists.find((x) => x.id === p.selected);
                void p.deletePlaylist!(p.selected!).then(() => onToast(`Deleted ${selectedPl?.title ?? "playlist"}`)).catch((e) => onToast(`Cannot delete: ${e}`));
              }}
            >
              {confirmDelete ? "Sure?" : "🗑"}
            </button>
          )}
          <button
            className={"mini " + (confirmClear ? "danger" : "")}
            title="Remove all tracks from this playlist"
            disabled={!p.list.length}
            onClick={() => {
              if (confirmClear) { setConfirmClear(false); onClearShown(); }
              else { setConfirmClear(true); setTimeout(() => setConfirmClear(false), 3000); }
            }}
          >
            {confirmClear ? "Sure?" : "Clear"}
          </button>
        </div>

        {p.list.length > 0 && (
          <div className="pltools">
            <div className="plsearch-wrap">
              <svg className="plsearch-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
              <input
                type="search"
                className="plsearch"
                aria-label="Search tracks"
                placeholder="Search title or artist…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query && (
                <button
                  type="button"
                  className="plsearch-clear"
                  aria-label="Clear search"
                  title="Clear search"
                  onClick={() => setQuery("")}
                >
                  ×
                </button>
              )}
            </div>
            {p.sortItems && p.list.length > 1 && (
              <Dropdown
                className="plsort"
                ariaLabel="Sort playlist"
                value={sortBy}
                onChange={applySort}
                options={PLAYLIST_SORT_OPTIONS}
              />
            )}
          </div>
        )}

        {p.list.length ? (
          visible.length ? (
            <ol
              ref={listRef}
              className={"list" + (drag ? " dragging" : "")}
              onKeyDown={(e) => {
                if (e.key === "Delete" && sel.size) { e.preventDefault(); const idx = [...sel].sort((a, b) => a - b); setSel(new Set()); void p.removeItems(idx); }
                if ((e.key === "a" || e.key === "A") && e.ctrlKey) { e.preventDefault(); setSel(new Set(visible.map((v) => v.origIndex))); }
              }}
              onPointerMove={(e) => {
                const pr = press.current;
                if (!pr || !p.moveItem || filtering) return;
                if (!drag && Math.abs(e.clientY - pr.y) < 6) return;
                const lis = [...(listRef.current?.children ?? [])] as HTMLElement[];
                let over = lis.length - 1;
                for (let k = 0; k < lis.length; k++) { const r = lis[k].getBoundingClientRect(); if (e.clientY < r.top + r.height / 2) { over = k; break; } }
                if (over > pr.i) over = Math.max(pr.i, over - 1);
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
                  if (d.from !== d.over) {
                    setSortBy("custom");
                    setSel(new Set([d.over]));
                    anchor.current = d.over;
                    void p.moveItem(d.from, d.over);
                  }
                }
              }}
              onPointerCancel={() => { press.current = null; setDrag(null); }}
            >
              {visible.map(({ t, origIndex: i }) => {
                const rv = verdictFor(t.path ?? t.key);
                const meta = [t.artist, t.album].filter(Boolean).join(" — ");
                const dragOver = drag && drag.over === i && drag.from !== i ? (drag.over > drag.from ? "below" : "above") : undefined;
                return (
                  <TrackRow
                    key={t.key}
                    index={i}
                    title={t.title}
                    meta={meta}
                    lengthLabel={t.length ? fmt(t.length) : ""}
                    playing={i === p.current}
                    selected={sel.has(i)}
                    dragging={drag?.from === i}
                    dragOver={dragOver}
                    verdict={rv ? { ...verdictMeta(rv.verdict), reason: rv.reason } : null}
                    loopCount={t.loopCount ?? 1}
                    loopPass={p.loopPass && p.loopPass.index === i ? { pass: p.loopPass.pass, total: p.loopPass.total } : null}
                    onLoopChange={p.setTrackLoop ? (count) => void p.setTrackLoop!(i, count) : undefined}
                    onPointerDown={(e) => {
                      if (filtering || e.button !== 0 || (e.target as Element).closest(".rm, .row-loop")) return;
                      press.current = { i, y: e.clientY, id: e.pointerId };
                    }}
                  onClick={(e) => {
                    if (justDragged.current) return;
                    const a = anchor.current < 0 ? i : anchor.current;
                    if (e.shiftKey) {
                      const next = new Set(e.ctrlKey || e.metaKey ? sel : []);
                      for (let k = Math.min(a, i); k <= Math.max(a, i); k++) next.add(k);
                      setSel(next);
                    } else if (e.ctrlKey || e.metaKey) {
                      const next = new Set(sel);
                      next.has(i) ? next.delete(i) : next.add(i);
                      setSel(next);
                      anchor.current = i;
                    } else {
                      setSel(new Set([i]));
                      anchor.current = i;
                    }
                  }}
                  onDoubleClick={() => { setSel(new Set([i])); anchor.current = i; p.playAt(i); }}
                  onKeyDown={(e) => { if (e.key === "Enter") p.playAt(i); }}
                  onRemove={() => { setSel(new Set()); void p.removeItems([i]); }}
                />
                );
              })}
            </ol>
          ) : (
            <div className="plnomatch">
              <p>No tracks match “{query.trim()}”</p>
              <button type="button" className="mini" onClick={() => setQuery("")}>Clear search</button>
            </div>
          )
        ) : (
          <div className="empty-rich">
            <div className="empty-drop">
              <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12M7 11l5 5 5-5M5 20h14" /></svg>
              <p>Drop music files or folders here</p>
            </div>
            <div className="empty-actions">
              <button type="button" className="empty-btn" onClick={onAddFiles}>Add files…</button>
              <button type="button" className="empty-btn" onClick={onAddFolder}>Add folder…</button>
              <button type="button" className="empty-btn ghost" onClick={onLoadPlaylist}>Open playlist…</button>
            </div>
            <p className="empty-hint">Tip: use the <b>Quality</b> and <b>Library</b> features to check what's inside your files.</p>
          </div>
        )}
        {toast && <div className="toast" role="status">{toast}</div>}
      </aside>
    </>
  );
}
