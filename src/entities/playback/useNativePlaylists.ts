import { useCallback, useRef, useState, type MutableRefObject } from "react";
import { inTauri, invokeTauri as invoke } from "../../shared/api/tauri";
import { isDefault, nfc, type Playlist, type Track } from "./types";
import { trackFromDto, type PlaylistDto, type TrackDto } from "./nativeMappers";

export function useNativePlaylists(
  queueOwner: MutableRefObject<string | null>,
  queuePaths: MutableRefObject<string[]>,
  onQueueSync: (id: string, paths: string[]) => void,
) {
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [list, setList] = useState<Track[]>([]);
  const listRef = useRef<Track[]>([]);
  listRef.current = list;
  const selRef = useRef<string | null>(null);
  selRef.current = selected;

  const loadList = useCallback(async (id: string) => {
    if (!inTauri) return 0;
    try {
      const items = (await invoke("playlists_items", { id })) as TrackDto[];
      if (id === selRef.current) setList(items.map((it, i) => trackFromDto(it, `${id}:${i}`)));
      setPlaylists((pls) => pls.map((p) => (p.id === id ? { ...p, itemCount: items.length } : p)));
      onQueueSync(id, items.map((it) => it.key));
      return items.length;
    } catch {
      if (id === selRef.current) setList([]);
      return 0;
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

  const queueSpecOf = useCallback(async (id: string): Promise<{ paths: string[]; loops: number[] }> => {
    if (!inTauri) return { paths: [], loops: [] };
    try {
      const [paths, loops] = await Promise.all([
        invoke<string[]>("playlists_paths", { id }),
        invoke<number[] | null>("playlists_loops", { id }).catch(() => null),
      ]);
      const fallback = id === selRef.current ? listRef.current : [];
      return {
        paths,
        loops: paths.map((_, i) => Math.max(1, Math.min(99, Math.round(loops?.[i] ?? fallback[i]?.loopCount ?? 1)))),
      };
    } catch {
      return { paths: [], loops: [] };
    }
  }, []);

  const setItemLoop = useCallback(async (index: number, loopCount: number) => {
    const id = selRef.current;
    if (!id || !inTauri) return;
    const clamped = Math.max(1, Math.min(99, Math.round(loopCount) || 1));
    setList((prev) => prev.map((t, i) => (i === index ? { ...t, loopCount: clamped } : t)));
    await invoke("playlists_set_loop", { id, index, loopCount: clamped }).catch(() => {});
  }, []);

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
    await invoke("playlists_remove", { id, indices: idx }).catch(() => {});
    await loadList(id);
  }, [loadList]);

  const deletePlaylist = useCallback(async (id: string) => {
    if (!inTauri) return;
    await invoke("playlists_delete", { id });
    if (queueOwner.current === id) {
      onQueueSync(id, []);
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

  const moveItem = useCallback(async (from: number, to: number) => {
    const id = selRef.current;
    if (!id || from === to) return;
    await invoke("playlists_reorder", { id, from, to }).catch(() => {});
    await loadList(id);
  }, [loadList]);

  const reorderList = useCallback(async (order: number[]) => {
    const id = selRef.current;
    if (!id || order.length <= 1) return;
    setList((prev) => {
      if (order.length !== prev.length) return prev;
      return order.map((oldIdx, newIdx) => ({ ...prev[oldIdx], key: `${id}:${newIdx}` }));
    });
    await invoke("playlists_reorder_list", { id, order }).catch(() => {});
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
    return !!id && (await loadList(id)) >= atLeast;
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
    selRef,
    refresh,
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
