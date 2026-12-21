import { useCallback, useRef, useState, type MutableRefObject } from "react";
import { inTauri, invokeTauri as invoke } from "../../shared/api/tauri";
import { isDefault, nfc, type Playlist, type Track } from "./types";
import { EMPTY_QUEUE, trackFromDto, type PlaylistDto, type QueueSpec, type TrackDto } from "./nativeMappers";

const clampLoop = (n: number | null | undefined) => Math.max(1, Math.min(99, Math.round(n ?? 1) || 1));

// The queue the engine may play: available rows only (unavailable rows are never opened).
function queueOfItems(items: TrackDto[]): QueueSpec {
  const rows = items.filter((it) => it.available !== false && it.rowId != null && it.key);
  return { rowIds: rows.map((it) => it.rowId!), paths: rows.map((it) => it.key), loops: rows.map((it) => clampLoop(it.loopCount)) };
}

// Row actions name rows by their stable id, taken from the list the user sees at the
// moment of the click, so a drive that appeared or vanished since the list loaded can
// never shift an action onto a different track (H-1).
export function useNativePlaylists(
  queueOwner: MutableRefObject<string | null>,
  queuePaths: MutableRefObject<string[]>,
  onQueueSync: (id: string, queue: QueueSpec) => void,
) {
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [list, setList] = useState<Track[]>([]);
  const listRef = useRef<Track[]>([]);
  listRef.current = list;
  const selRef = useRef<string | null>(null);
  selRef.current = selected;

  const loadList = useCallback(async (id: string): Promise<Track[]> => {
    if (!inTauri) return [];
    try {
      const items = (await invoke("playlists_items", { id })) as TrackDto[];
      const tracks = items.map((it, i) => trackFromDto(it, `${id}:${i}`));
      if (id === selRef.current) setList(tracks);
      setPlaylists((pls) => pls.map((p) => (p.id === id ? { ...p, itemCount: items.length } : p)));
      onQueueSync(id, queueOfItems(items));
      return tracks;
    } catch {
      if (id === selRef.current) setList([]);
      return [];
    }
  }, [onQueueSync]);

  const loadPlaylists = useCallback(async () => {
    if (!inTauri) return null;
    try {
      const pls = (await invoke("playlists_list", {})) as PlaylistDto[];
      const sel = selRef.current;
      setPlaylists(pls.map((p) => ({ id: p.id, title: nfc(p.title), isCurrent: p.id === sel, itemCount: p.itemCount })));
      if (!sel && pls.length) {
        setSelected(pls[0].id);
        selRef.current = pls[0].id;
        return pls[0].id;
      }
      return sel;
    } catch {
      return null;
    }
  }, []);

  const refresh = useCallback(async () => {
    const id = await loadPlaylists();
    if (id) await loadList(id);
  }, [loadPlaylists, loadList]);

  const queueSpecOf = useCallback(async (id: string): Promise<QueueSpec> => {
    if (!inTauri) return EMPTY_QUEUE;
    try {
      const q = await invoke<QueueSpec>("playlists_queue", { id });
      if (!q || !Array.isArray(q.rowIds) || !Array.isArray(q.paths)) return EMPTY_QUEUE;
      return { rowIds: q.rowIds, paths: q.paths, loops: q.paths.map((_, i) => clampLoop(q.loops?.[i])) };
    } catch {
      return EMPTY_QUEUE;
    }
  }, []);

  // Returns the row id it changed (null if the row is gone), so the caller can update
  // that row's entry in the engine queue.
  const setItemLoop = useCallback(async (index: number, loopCount: number): Promise<number | null> => {
    const id = selRef.current;
    const rowId = listRef.current[index]?.rowId;
    if (!id || !inTauri || rowId == null) return null;
    const clamped = clampLoop(loopCount);
    setList((prev) => prev.map((t) => (t.rowId === rowId ? { ...t, loopCount: clamped } : t)));
    const changed = await invoke<boolean>("playlists_set_loop", { id, rowId, loopCount: clamped }).catch(() => false);
    if (!changed) {
      await loadList(id);
      return null;
    }
    return rowId;
  }, [loadList]);

  const selectPlaylist = useCallback(async (id: string) => {
    setSelected(id);
    selRef.current = id;
    setPlaylists((pls) => pls.map((p) => ({ ...p, isCurrent: p.id === id })));
    await loadList(id);
  }, [loadList]);

  const newPlaylist = useCallback(async (title: string) => {
    if (!inTauri) return null;
    try {
      const id = (await invoke("playlists_create", { title })) as string;
      setSelected(id);
      selRef.current = id;
      await loadPlaylists();
      await loadList(id);
      return id;
    } catch {
      return selRef.current;
    }
  }, [loadList, loadPlaylists]);

  const removeItems = useCallback(async (idx: number[]) => {
    const id = selRef.current;
    if (!id) return;
    const rowIds = idx.map((i) => listRef.current[i]?.rowId).filter((r): r is number => r != null);
    if (rowIds.length) await invoke("playlists_remove", { id, rowIds }).catch(() => {});
    await loadList(id);
  }, [loadList]);

  const deletePlaylist = useCallback(async (id: string) => {
    if (!inTauri) return;
    await invoke("playlists_delete", { id });
    if (queueOwner.current === id) {
      onQueueSync(id, EMPTY_QUEUE);
      queueOwner.current = null;
      queuePaths.current = [];
    }
    if (selRef.current === id) {
      selRef.current = null;
      setSelected(null);
    }
    const next = await loadPlaylists();
    const target = next ?? selRef.current;
    if (target) await loadList(target);
    else setList([]);
  }, [loadList, loadPlaylists, onQueueSync, queueOwner, queuePaths]);

  // Drag-to-reorder: the row lands at `to` in the list without it, i.e. in front of
  // the row that is there now (or at the end).
  const moveItem = useCallback(async (from: number, to: number) => {
    const id = selRef.current;
    const shown = listRef.current;
    const rowId = shown[from]?.rowId;
    if (!id || from === to || rowId == null) return;
    const beforeRowId = shown.filter((_, k) => k !== from)[to]?.rowId ?? null;
    await invoke("playlists_reorder", { id, rowId, beforeRowId }).catch(() => {});
    await loadList(id);
  }, [loadList]);

  const reorderList = useCallback(async (order: number[]) => {
    const id = selRef.current;
    const shown = listRef.current;
    if (!id || order.length <= 1 || order.length !== shown.length) return;
    const rowIds = order.map((i) => shown[i]?.rowId);
    if (rowIds.some((r) => r == null)) return;
    setList(order.map((oldIdx, newIdx) => ({ ...shown[oldIdx], key: `${id}:${newIdx}` })));
    await invoke("playlists_reorder_list", { id, rowIds }).catch(() => {});
    await loadList(id);
  }, [loadList]);

  const clearPlaylist = useCallback(async () => {
    const id = selRef.current;
    if (!id) return;
    await invoke("playlists_clear", { id }).catch(() => {});
    await loadList(id);
  }, [loadList]);

  const waitForItems = useCallback(async (atLeast: number) => {
    const id = selRef.current;
    return !!id && (await loadList(id)).length >= atLeast;
  }, [loadList]);

  const ensureDefault = useCallback(async () => {
    if (!inTauri) return null;
    try {
      let pls = (await invoke("playlists_list", {})) as PlaylistDto[];
      let def = pls.find((p) => isDefault(p.title));
      if (!def) {
        await invoke("playlists_create", { title: "Default Playlist" });
        pls = (await invoke("playlists_list", {})) as PlaylistDto[];
        def = pls.find((p) => isDefault(p.title));
      }
      return def ? { id: def.id, count: def.itemCount } : null;
    } catch {
      return null;
    }
  }, []);

  const clearById = useCallback(async (id: string) => {
    await invoke("playlists_clear", { id }).catch(() => {});
    if (id === selRef.current || id === queueOwner.current) await loadList(id);
  }, [loadList, queueOwner]);

  return {
    playlists,
    selected,
    list,
    listRef,
    selRef,
    refresh,
    loadList,
    queueSpecOf,
    selectPlaylist,
    newPlaylist,
    removeItems,
    deletePlaylist,
    moveItem,
    reorderList,
    setItemLoop,
    clearPlaylist,
    waitForItems,
    ensureDefault,
    clearById,
  };
}
