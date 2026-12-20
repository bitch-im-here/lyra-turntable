import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { open as pick } from "@tauri-apps/plugin-dialog";
import { isDefault, type PlayerBackend } from "../../entities/playback";
import { inTauri, invokeTauri as invoke } from "../../shared/api/tauri";
import { S } from "../../shared/i18n";
import { fileStem as baseName } from "../../shared/lib/format";
import { storage as store } from "../../shared/lib/storage";

const TOUCHED = "tt.defaultTouched";
const AUDIO = ["flac", "wav", "mp3", "m4a", "aac", "alac", "aiff", "aif", "ape", "wv", "ogg", "opus", "dsf", "dff", "iso", "cue"];
const PLAYLIST_EXT = ["m3u", "m3u8", "pls", "fpl", "cue"];

const fbAdd = (paths: string[]) => invoke("fb_add", { paths });
const fbCommand = (name: string) => invoke("fb_command", { name });

function markDefaultTouched(touched: boolean): void {
  store.set(TOUCHED, touched ? "1" : "0");
  if (inTauri) void invoke("default_touched_set", { touched }).catch(() => {});
}

export type AskPrompt = {
  title: string;
  label: string;
  value: string;
  ok: string;
  done: (v: string) => void;
} | null;

type Ready = { promise: Promise<string | null>; resolve: (id: string | null) => void };
const makeReady = (): Ready => {
  let resolve!: (id: string | null) => void;
  return { promise: new Promise<string | null>((r) => (resolve = r)), resolve };
};

export function usePlaylistManager({
  backend,
  backendRef,
  p,
  pRef,
  activePanel,
  onNavigatePlaylists,
  onShowList,
  onAsk,
  say,
}: {
  backend: "foobar" | "native";
  backendRef: MutableRefObject<"foobar" | "native">;
  p: PlayerBackend;
  pRef: MutableRefObject<PlayerBackend>;
  activePanel: string;
  onNavigatePlaylists: () => void;
  onShowList: () => void;
  onAsk: (ask: AskPrompt) => void;
  say: (msg: string) => void;
}) {
  const ready = useRef<Ready | null>(null);
  if (!ready.current) ready.current = makeReady();
  const initDone = useRef(false);

  useEffect(() => {
    initDone.current = false;
    ready.current = makeReady();
  }, [backend]);

  useEffect(() => {
    if (!p.connected || initDone.current) return;
    initDone.current = true;
    (async () => {
      const d = await pRef.current.ensureDefault();
      if (d) {
        // Only a confirmed scratch flag permits deletion. Initialize a new profile
        // from the existing playlist if the settings file is missing.
        const touched = inTauri
          ? await invoke<boolean | null>("default_touched_get").catch(() => true)
          : store.get(TOUCHED, "0") === "1";
        if (touched === null) markDefaultTouched(d.count > 0);
        else store.set(TOUCHED, touched ? "1" : "0");
        const playingHere = pRef.current.playingPlaylist === d.id && pRef.current.state !== "stopped";
        if (touched === false && d.count > 0 && !playingHere) await pRef.current.clearById(d.id);
        await pRef.current.refresh();
      }
      ready.current!.resolve(d?.id ?? null);
    })();
  }, [backend, p.connected, pRef]);

  // Native adds report the row to open by its stable id; foobar2000 by position.
  const addToBackend = useCallback(async (id: string, paths: string[], open: boolean) => {
    const pl = pRef.current;
    if (backendRef.current === "native") {
      const result = await invoke<{ firstRowId: number | null; added: number }>("playlists_add", { id, paths });
      await pl.refresh();
      return { firstIndex: null, firstRowId: result?.firstRowId ?? null, added: result?.added ?? 0 };
    }
    const before = open ? (await pl.ensureDefault())?.count ?? 0 : pl.list.length;
    await fbAdd(paths);
    const added = await pl.waitForItems(before + 1);
    return { firstIndex: added ? before : null, firstRowId: null, added: added ? paths.length : 0 };
  }, [backendRef, pRef]);

  const openPaths = useCallback(async (paths: string[]) => {
    if (!paths.length) return;
    const id = await ready.current!.promise;
    if (!id) return say(S.backendNotReady);
    try {
      await pRef.current.selectPlaylist(id);
      const { firstIndex, firstRowId } = await addToBackend(id, paths, true);
      if (firstRowId != null && pRef.current.playRowIn) pRef.current.playRowIn(id, firstRowId);
      else if (firstIndex != null) pRef.current.playIn(id, firstIndex);
    } catch (err) {
      say(String(err));
    }
  }, [addToBackend, pRef, say]);

  const addPaths = useCallback(async (paths: string[]) => {
    if (!paths.length) return;
    const pl = pRef.current;
    if (!pl.selected) return say(S.backendNotReady);
    const sel = pl.playlists.find((x) => x.id === pl.selected);
    if (sel && isDefault(sel.title)) markDefaultTouched(true);
    try {
      const { added } = await addToBackend(pl.selected, paths, false);
      say(`Added ${added} item(s) to ${sel?.title ?? "playlist"}`);
    } catch (err) {
      say(String(err));
    }
  }, [addToBackend, pRef, say]);

  const importDownloadedFile = useCallback(async (path: string) => {
    if (!path) return;
    const id = await ready.current!.promise;
    if (!id) return;
    markDefaultTouched(true);
    await addToBackend(id, [path], true);
    await pRef.current.refresh();
    say(`Added ${baseName(path)} to library`);
  }, [addToBackend, pRef, say]);

  const selIsDefault = isDefault(p.playlists.find((x) => x.id === p.selected)?.title ?? "");
  const clearShown = () => {
    const sel = p.playlists.find((x) => x.id === p.selected);
    if (sel && isDefault(sel.title)) markDefaultTouched(false);
    void p.clearPlaylist();
  };

  const actions = {
    open: async () => {
      const r = await pick({ multiple: true, title: "Open music files", filters: [{ name: "Audio", extensions: AUDIO }] });
      if (r) await openPaths(([] as string[]).concat(r));
    },
    addFiles: async () => {
      const r = await pick({ multiple: true, title: "Add files to playlist", filters: [{ name: "Audio", extensions: AUDIO }] });
      if (r) await addPaths(([] as string[]).concat(r));
    },
    addFolder: async () => {
      const r = await pick({ directory: true, multiple: true, title: "Add folder to playlist" });
      if (r) await addPaths(([] as string[]).concat(r));
    },
    addLocation: () =>
      onAsk({ title: "Add location", label: "URL (radio, stream, network file)", value: "https://", ok: "Add", done: (v) => v.trim() && addPaths([v.trim()]) }),
    newPlaylist: () =>
      onAsk({ title: "New playlist", label: "Playlist name", value: `Playlist ${p.playlists.length + 1}`, ok: "Create", done: (v) => p.newPlaylist(v.trim() || "New playlist") }),
    loadPlaylist: async () => {
      try {
        if (backendRef.current === "native") {
          const id = await invoke<string | null>("playlists_import_m3u");
          if (id === null) return;
          await p.selectPlaylist(id);
          await p.refresh();
        } else {
          const r = await pick({ multiple: false, title: "Open playlist", filters: [{ name: "Playlist", extensions: PLAYLIST_EXT }] });
          if (typeof r !== "string") return;
          await p.newPlaylist(baseName(r));
          await addPaths([r]);
        }
      } catch (err) {
        say(String(err));
      }
    },
    savePlaylist: async () => {
      if (backendRef.current !== "native") return void fbCommand("Save playlist...");
      const id = pRef.current.selected;
      if (!id) return;
      try {
        const saved = await invoke<boolean>("playlists_export_m3u", { id });
        if (saved) say(S.playlistSaved);
      } catch (err) {
        say(String(err));
      }
    },
    preferences: () => fbCommand("Preferences"),
    quit: () => invoke("quit_app"),
  };

  const listRef = useRef<HTMLOListElement>(null);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const anchor = useRef(-1);
  const [revealPath, setRevealPath] = useState<string | null>(null);

  useEffect(() => { setSel(new Set()); anchor.current = -1; }, [p.selected, p.list.length]);

  useEffect(() => {
    if (!revealPath || activePanel !== "playlists") return;
    const norm = (s: string) => s.replace(/\\/g, "/").toLowerCase();
    const target = norm(revealPath);
    const idx = p.list.findIndex((t) => t.path && norm(t.path) === target);
    if (idx < 0) return;
    setSel(new Set([idx]));
    anchor.current = idx;
    requestAnimationFrame(() => {
      (listRef.current?.children[idx] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
    });
    setRevealPath(null);
  }, [revealPath, activePanel, p.list]);

  const showDownloadedInLibrary = useCallback(async (path: string) => {
    if (!path) return;
    onNavigatePlaylists();
    onShowList();
    const id = await ready.current!.promise;
    if (id && pRef.current.selected !== id) await pRef.current.selectPlaylist(id);
    setRevealPath(path);
  }, [onNavigatePlaylists, onShowList, pRef]);

  return {
    actions,
    selIsDefault,
    clearShown,
    openPaths,
    addPaths,
    importDownloadedFile,
    showDownloadedInLibrary,
    listRef,
    sel,
    setSel,
    anchor,
  };
}
