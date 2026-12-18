import type { Track } from "../../entities/playback";

export type PlaylistSortKey =
  | "custom"
  | "title-asc"
  | "title-desc"
  | "artist-asc"
  | "artist-desc"
  | "duration-asc"
  | "duration-desc";

export const PLAYLIST_SORT_OPTIONS: { value: PlaylistSortKey; label: string }[] = [
  { value: "custom", label: "Sort…" },
  { value: "title-asc", label: "Title · A–Z" },
  { value: "title-desc", label: "Title · Z–A" },
  { value: "artist-asc", label: "Artist · A–Z" },
  { value: "artist-desc", label: "Artist · Z–A" },
  { value: "duration-asc", label: "Duration · Short" },
  { value: "duration-desc", label: "Duration · Long" },
];

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * Normalize text for forgiving playlist search:
 * - NFD decompose + strip combining diacritics ("Mládí" -> "mladi", "người" -> "nguoi")
 * - Fold đ/Đ -> d
 * - Lowercase
 */
export function normalizeSearchText(input: string | null | undefined): string {
  if (!input) return "";
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u0110\u0111]/g, "d")
    .toLowerCase();
}

/**
 * Match a playlist track against `rawQuery` by title, artist, or album.
 * Ignores case, diacritics, and arbitrary whitespace ("first love" matches "FirstLove").
 */
export function trackMatchesQuery(track: Track, rawQuery: string): boolean {
  const q = normalizeSearchText(rawQuery).trim();
  if (!q) return true;
  const fields = `${normalizeSearchText(track.title)} ${normalizeSearchText(track.artist)} ${normalizeSearchText(track.album)}`;
  const compactHay = fields.replace(/\s+/g, "");
  const compactQuery = q.replace(/\s+/g, "");
  if (compactHay.includes(compactQuery)) return true;

  const tokens = q.split(/\s+/).filter(Boolean);
  return tokens.every((tok) => fields.includes(tok) || compactHay.includes(tok));
}

function compareText(a: string, b: string): number {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return COLLATOR.compare(a, b);
}

/** Compute a stable permutation of 0-based indices for `tracks` sorted by `sortBy`. */
export function computeSortOrder(tracks: Track[], sortBy: Exclude<PlaylistSortKey, "custom">): number[] {
  const indices = tracks.map((_, i) => i);
  indices.sort((ia, ib) => {
    const a = tracks[ia];
    const b = tracks[ib];
    let diff = 0;
    switch (sortBy) {
      case "title-asc":
        diff = compareText(a.title, b.title) || compareText(a.artist, b.artist);
        break;
      case "title-desc":
        diff = -compareText(a.title, b.title) || compareText(a.artist, b.artist);
        break;
      case "artist-asc":
        diff = compareText(a.artist, b.artist) || compareText(a.album, b.album) || compareText(a.title, b.title);
        break;
      case "artist-desc":
        diff = -compareText(a.artist, b.artist) || compareText(a.album, b.album) || compareText(a.title, b.title);
        break;
      case "duration-asc": {
        const la = a.length > 0 ? a.length : Number.POSITIVE_INFINITY;
        const lb = b.length > 0 ? b.length : Number.POSITIVE_INFINITY;
        diff = la - lb || compareText(a.title, b.title);
        break;
      }
      case "duration-desc":
        diff = (b.length || 0) - (a.length || 0) || compareText(a.title, b.title);
        break;
    }
    return diff || ia - ib;
  });
  return indices;
}

/** New index of item `oldIndex` after moving an entry `from` -> `to`. */
export function indexAfterMove(oldIndex: number, from: number, to: number): number {
  if (oldIndex < 0 || from === to) return oldIndex;
  if (oldIndex === from) return to;
  if (from < to && oldIndex > from && oldIndex <= to) return oldIndex - 1;
  if (from > to && oldIndex >= to && oldIndex < from) return oldIndex + 1;
  return oldIndex;
}

/** Remap a set of old indices across permutation `order` (`newList[newIdx] = oldList[order[newIdx]]`). */
export function remapSelection(selected: Set<number>, order: number[]): Set<number> {
  if (!selected.size) return selected;
  const oldToNew = new Map<number, number>();
  order.forEach((oldIdx, newIdx) => oldToNew.set(oldIdx, newIdx));
  const next = new Set<number>();
  for (const oldIdx of selected) {
    const mapped = oldToNew.get(oldIdx);
    if (mapped !== undefined) next.add(mapped);
  }
  return next;
}
