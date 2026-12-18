// The real Soulseek backend seam: wraps Tauri `invoke` / `listen` and the native
// folder picker. Tests inject a mock `SlskIo` instead (no network / slskd / creds).

import { listen } from "@tauri-apps/api/event";
import { open as pick } from "@tauri-apps/plugin-dialog";
import { invokeTauri } from "../../shared/api/tauri";
import type {
  DownloadFileReq,
  EnableConfig,
  SearchFilters,
  SlskIo,
  SoulseekStatus,
  ImportItem,
  TransferSnapshot,
} from "./types";

export const realSlskIo: SlskIo = {
  status: () => invokeTauri<SoulseekStatus>("soulseek_status"),
  enable: (cfg?: EnableConfig) => invokeTauri<SoulseekStatus>("soulseek_enable", { cfg }),
  disable: () => invokeTauri<void>("soulseek_disable"),
  setCredentials: (username: string, password: string) =>
    invokeTauri<void>("soulseek_set_credentials", { username, password }),
  search: (query: string, filters?: SearchFilters) =>
    invokeTauri<string>("soulseek_search", { query, filters }),
  setSearchFilters: (id: string, filters: SearchFilters) =>
    invokeTauri<void>("soulseek_set_search_filters", { id, filters }),
  download: (user: string, files: DownloadFileReq[]) =>
    invokeTauri<string[]>("soulseek_download", { user, files }),
  cancel: (id: string) => invokeTauri<void>("soulseek_cancel", { id }),
  clearFinished: () => invokeTauri<number>("soulseek_clear_finished"),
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
  libraryRoots: () => invokeTauri<string[]>("soulseek_library_roots"),
  transfers: () => invokeTauri<TransferSnapshot>("soulseek_transfers"),
  imports: () => invokeTauri<ImportItem[]>("soulseek_imports"),
  openFolder: (path) => invokeTauri("soulseek_open_folder", { path }),
};
