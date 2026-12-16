// The real Soulseek backend seam: wraps Tauri `invoke` / `listen` and the native
// folder picker. Tests inject a mock `SlskIo` instead (no network / slskd / creds).

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as pick } from "@tauri-apps/plugin-dialog";
import type {
  DownloadFileReq,
  EnableConfig,
  SearchFilters,
  SlskIo,
  SoulseekStatus,
} from "./types";

export const realSlskIo: SlskIo = {
  status: () => invoke<SoulseekStatus>("soulseek_status"),
  enable: (cfg?: EnableConfig) => invoke<SoulseekStatus>("soulseek_enable", { cfg }),
  disable: () => invoke<void>("soulseek_disable"),
  setCredentials: (username: string, password: string) =>
    invoke<void>("soulseek_set_credentials", { username, password }),
  search: (query: string, filters?: SearchFilters) =>
    invoke<string>("soulseek_search", { query, filters }),
  setSearchFilters: (id: string, filters: SearchFilters) =>
    invoke<void>("soulseek_set_search_filters", { id, filters }),
  download: (user: string, files: DownloadFileReq[]) =>
    invoke<string[]>("soulseek_download", { user, files }),
  cancel: (id: string) => invoke<void>("soulseek_cancel", { id }),
  clearFinished: () => invoke<number>("soulseek_clear_finished"),
  listen: async <T,>(channel: string, cb: (payload: T) => void) => {
    const un = await listen<T>(channel, (e) => cb(e.payload));
    return un;
  },
  pickFolder: async (title: string) => {
    const r = await pick({ directory: true, multiple: false, title });
    return typeof r === "string" ? r : null;
  },
  // Library roots the share picker offers as read-only candidates: the folders Lyra's
  // Library scan has used + the parent folders of playlist files, de-duplicated and
  // collapsed in Rust (slsk-polish task 1). Empty until the user scans or has playlists.
  libraryRoots: () => invoke<string[]>("soulseek_library_roots"),
};
