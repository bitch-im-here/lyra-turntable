// Client-side result filtering + render capping for the Soulseek search tab
// (fix-slsk R63/R64). slskd does not filter by format/quality server-side, so the
// quality chips are applied to the *current* results in the UI: toggling a chip
// re-filters instantly (no re-search) and the same function runs on every live
// `soulseek://search/{id}` update. Capping keeps the DOM small for 15k-file
// results (a "Show more" button raises the budget) so typing and scrolling stay
// responsive.
//
// All functions here are pure and unit-tested; the component just calls them in a
// `useMemo`.

import { badgeKind, type ResultFile, type ResultFolder, type ResultGroup, type SearchFilters } from "./types";

/** The quality-chip state the UI holds. */
export type UiFilters = {
  flac: boolean;
  dsd: boolean;
  lossless: boolean;
  minBits: number; // 0 = any
  minRate: number; // Hz, 0 = any
};

export const NO_FILTERS: UiFilters = { flac: false, dsd: false, lossless: false, minBits: 0, minRate: 0 };

/** True when at least one chip is active (so the UI shows the "N of M match" line). */
export function anyFilterActive(f: UiFilters): boolean {
  return f.flac || f.dsd || f.lossless || f.minBits > 0 || f.minRate > 0;
}

/**
 * Map the UI chip state to the backend `SearchFilters` shape (mem-002). The backend
 * applies these to the WHOLE result set BEFORE the 2000-file emit cap, so turning
 * FLAC on surfaces FLAC files even when they sit past the first 2000 of a broad query.
 * FLAC/DSD are a union of allowed extensions; the rules mirror `fileMatches` above.
 */
export function uiToBackendFilters(f: UiFilters): SearchFilters {
  const formats: string[] = [];
  if (f.flac) formats.push("flac");
  if (f.dsd) formats.push("dsf", "dff");
  return {
    formats,
    losslessOnly: f.lossless,
    minBitDepth: f.minBits > 0 ? f.minBits : undefined,
    minSampleRate: f.minRate > 0 ? f.minRate : undefined,
  };
}

const DSD_FORMATS = new Set(["dsf", "dff", "dsd"]);

/** Lowercase extension (no dot) of a result file's format or filename. */
function extOf(file: ResultFile): string {
  if (file.format) return file.format.toLowerCase();
  const name = file.filename.split(/[\\/]/).pop() ?? file.filename;
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** True if `file` passes every active chip. */
export function fileMatches(file: ResultFile, f: UiFilters): boolean {
  const ext = extOf(file);

  // FLAC / DSD chips are a union of allowed extensions when either is on.
  if (f.flac || f.dsd) {
    const okFlac = f.flac && ext === "flac";
    const okDsd = f.dsd && DSD_FORMATS.has(ext);
    if (!okFlac && !okDsd) return false;
  }

  // "Lossless only" keeps lossless + DSD formats (badgeKind covers both).
  if (f.lossless) {
    const kind = badgeKind(file.format || ext);
    if (kind === "lossy") return false;
  }

  // Minimum bit-depth / sample-rate: a file with no reported attribute is hidden
  // when a minimum is set (we can't prove it meets the bar).
  if (f.minBits > 0) {
    if (file.bitDepth == null || file.bitDepth < f.minBits) return false;
  }
  if (f.minRate > 0) {
    if (file.sampleRate == null || file.sampleRate < f.minRate) return false;
  }

  return true;
}

export type FilterResult = {
  groups: ResultGroup[];
  total: number; // files in the incoming (unfiltered) groups
  kept: number; // files that passed the filter
};

/**
 * Apply `filters` to every file, dropping empty folders, empty groups, and users
 * left with no matching files. Returns the surviving groups plus total/kept counts
 * for the "N of M files match" line. The input is never mutated.
 */
export function filterGroups(groups: ResultGroup[], filters: UiFilters): FilterResult {
  let total = 0;
  let kept = 0;
  const active = anyFilterActive(filters);

  const out: ResultGroup[] = [];
  for (const g of groups) {
    const folders: ResultFolder[] = [];
    let groupKept = 0;
    for (const folder of g.folders) {
      const files = active ? folder.files.filter((fl) => fileMatches(fl, filters)) : folder.files;
      total += folder.files.length;
      if (files.length > 0) {
        folders.push({ ...folder, files });
        groupKept += files.length;
      }
    }
    kept += groupKept;
    if (groupKept > 0) {
      out.push({ ...g, folders, fileCount: groupKept });
    }
  }
  return { groups: out, total, kept };
}

export type CapResult = {
  groups: ResultGroup[];
  rendered: number; // number of DOM "rows" rendered (user + folder + file rows)
  truncated: boolean; // true when more rows exist beyond the cap
};

/**
 * Trim `groups` so at most `maxRows` list rows render (a user header, a folder
 * header and each file each count as one row). Keeps slskd's order (already sorted
 * by relevance) and drops whole/partial folders past the budget. This is the
 * windowing that keeps a 15k-file result from mounting 15k DOM rows at once; the
 * UI offers "Show more" to raise `maxRows`.
 */
export function capGroups(groups: ResultGroup[], maxRows: number): CapResult {
  const out: ResultGroup[] = [];
  let rendered = 0;
  let truncated = false;

  for (const g of groups) {
    if (rendered >= maxRows) {
      truncated = true;
      break;
    }
    rendered += 1; // user header
    const folders: ResultFolder[] = [];
    for (const folder of g.folders) {
      if (rendered >= maxRows) {
        truncated = true;
        break;
      }
      rendered += 1; // folder header
      const files: ResultFile[] = [];
      for (const file of folder.files) {
        if (rendered >= maxRows) {
          truncated = true;
          break;
        }
        files.push(file);
        rendered += 1;
      }
      if (files.length > 0) folders.push({ ...folder, files });
      else {
        // No budget for any file in this folder; undo the folder-header row so the
        // count stays honest and the header isn't shown without files.
        rendered -= 1;
        truncated = true;
        break;
      }
    }
    if (folders.length > 0) {
      out.push({ ...g, folders });
    } else {
      // No budget for any folder/file under this user; undo the user-header row.
      rendered -= 1;
      truncated = true;
      break;
    }
  }

  return { groups: out, rendered, truncated };
}
