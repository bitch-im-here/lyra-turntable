// Pure playlist helpers: search normalisation/matching, sort permutations, index
// bookkeeping after a drag-move, and selection remapping after a sort.
import { describe, it, expect } from "vitest";
import {
  PLAYLIST_SORT_OPTIONS,
  computeSortOrder,
  indexAfterMove,
  normalizeSearchText,
  remapSelection,
  trackMatchesQuery,
} from "../../../src/features/playlist/playlistFilter";
import type { Track } from "../../../src/entities/playback";

const T = (title: string, artist = "", album = "", length = 100): Track => ({ title, artist, album, length, key: title + artist });

describe("normalizeSearchText", () => {
  it("lowercases, strips diacritics and folds đ/Đ", () => {
    expect(normalizeSearchText("Mládí")).toBe("mladi");
    expect(normalizeSearchText("Đường Người")).toBe("duong nguoi");
  });
  it("treats NFC and NFD Vietnamese the same", () => {
    const nfc = "Người".normalize("NFC");
    const nfd = "Người".normalize("NFD");
    expect(nfc).not.toBe(nfd);
    expect(normalizeSearchText(nfc)).toBe("nguoi");
    expect(normalizeSearchText(nfd)).toBe("nguoi");
  });
  it("returns an empty string for null, undefined and empty input", () => {
    expect(normalizeSearchText(null)).toBe("");
    expect(normalizeSearchText(undefined)).toBe("");
    expect(normalizeSearchText("")).toBe("");
  });
});

describe("trackMatchesQuery", () => {
  const t = T("First Love", "Joe Hisaishi", "Ost Vol.2");
  it("matches everything for an empty or whitespace-only query", () => {
    expect(trackMatchesQuery(t, "")).toBe(true);
    expect(trackMatchesQuery(t, "   ")).toBe(true);
  });
  it("ignores case and inner spaces (compact match)", () => {
    expect(trackMatchesQuery(t, "FIRSTLOVE")).toBe(true);
    expect(trackMatchesQuery(t, "first love")).toBe(true);
  });
  it("matches artist and album fields too", () => {
    expect(trackMatchesQuery(t, "hisaishi")).toBe(true);
    expect(trackMatchesQuery(t, "ost vol")).toBe(true);
  });
  it("matches every token independently, in any order", () => {
    expect(trackMatchesQuery(t, "hisaishi love")).toBe(true);
    expect(trackMatchesQuery(t, "love hisaishi")).toBe(true);
  });
  it("rejects when any token is missing", () => {
    expect(trackMatchesQuery(t, "love zimmer")).toBe(false);
    expect(trackMatchesQuery(t, "nothing")).toBe(false);
  });
  it("is diacritic-insensitive for Vietnamese text in either Unicode form", () => {
    const v = T("Người ơi", "Đen Vâu");
    expect(trackMatchesQuery(v, "nguoi")).toBe(true);
    expect(trackMatchesQuery(v, "den vau")).toBe(true);
    expect(trackMatchesQuery(T("Người".normalize("NFD")), "NGƯỜI")).toBe(true);
  });
});

describe("computeSortOrder", () => {
  const titles = (tracks: Track[], order: number[]) => order.map((i) => tracks[i].title);

  it("title-asc sorts naturally (numeric) and case-insensitively", () => {
    const tr = [T("track 10"), T("Track 2"), T("alpha")];
    expect(titles(tr, computeSortOrder(tr, "title-asc"))).toEqual(["alpha", "Track 2", "track 10"]);
  });
  it("title-desc reverses the title order", () => {
    const tr = [T("b"), T("c"), T("a")];
    expect(titles(tr, computeSortOrder(tr, "title-desc"))).toEqual(["c", "b", "a"]);
  });
  it("title ties fall back to artist, then to original position (stable)", () => {
    const tr = [T("Same", "Zed"), T("Same", "Amy"), T("Same", "Amy")];
    expect(computeSortOrder(tr, "title-asc")).toEqual([1, 2, 0]);
    expect(computeSortOrder(tr, "title-desc")).toEqual([1, 2, 0]);
  });
  it("puts empty titles last in ascending order", () => {
    const tr = [T(""), T("b"), T("a")];
    expect(computeSortOrder(tr, "title-asc")).toEqual([2, 1, 0]);
  });
  it("artist-asc sorts by artist, then album, then title", () => {
    const tr = [T("t2", "B", "x"), T("t1", "A", "y"), T("t0", "A", "x"), T("tb", "A", "x")];
    expect(computeSortOrder(tr, "artist-asc")).toEqual([2, 3, 1, 0]);
  });
  it("artist-desc reverses artists but keeps album/title ascending as tie-breakers", () => {
    const tr = [T("t2", "B", "x"), T("t1", "A", "y"), T("t0", "A", "x")];
    expect(computeSortOrder(tr, "artist-desc")).toEqual([0, 2, 1]);
  });
  it("duration-asc sorts short to long and puts unknown (0) lengths last", () => {
    const tr = [T("long", "", "", 300), T("unknown", "", "", 0), T("short", "", "", 60)];
    expect(titles(tr, computeSortOrder(tr, "duration-asc"))).toEqual(["short", "long", "unknown"]);
  });
  it("duration-asc breaks equal lengths by title", () => {
    const tr = [T("b", "", "", 10), T("a", "", "", 10)];
    expect(computeSortOrder(tr, "duration-asc")).toEqual([1, 0]);
  });
  it("duration-desc sorts long to short with unknown (0) lengths last", () => {
    const tr = [T("short", "", "", 60), T("unknown", "", "", 0), T("long", "", "", 300)];
    expect(titles(tr, computeSortOrder(tr, "duration-desc"))).toEqual(["long", "short", "unknown"]);
  });
  it("duration-desc breaks equal lengths by title", () => {
    const tr = [T("b", "", "", 10), T("a", "", "", 10)];
    expect(computeSortOrder(tr, "duration-desc")).toEqual([1, 0]);
  });
  it("returns the identity permutation for an empty list and a single track", () => {
    expect(computeSortOrder([], "title-asc")).toEqual([]);
    expect(computeSortOrder([T("x")], "artist-desc")).toEqual([0]);
  });
  it("does not mutate the input array", () => {
    const tr = [T("b"), T("a")];
    computeSortOrder(tr, "title-asc");
    expect(tr.map((x) => x.title)).toEqual(["b", "a"]);
  });
  it("offers a sort option per key plus the custom placeholder", () => {
    expect(PLAYLIST_SORT_OPTIONS.map((o) => o.value)).toEqual([
      "custom", "title-asc", "title-desc", "artist-asc", "artist-desc", "duration-asc", "duration-desc",
    ]);
  });
});

describe("indexAfterMove", () => {
  it("leaves a negative (no) index and a no-op move alone", () => {
    expect(indexAfterMove(-1, 0, 3)).toBe(-1);
    expect(indexAfterMove(2, 4, 4)).toBe(2);
  });
  it("follows the moved item itself", () => {
    expect(indexAfterMove(1, 1, 4)).toBe(4);
    expect(indexAfterMove(4, 4, 0)).toBe(0);
  });
  it("shifts items between from and to down by one when moving forward", () => {
    expect(indexAfterMove(2, 1, 4)).toBe(1);
    expect(indexAfterMove(4, 1, 4)).toBe(3);
  });
  it("leaves items outside a forward move alone", () => {
    expect(indexAfterMove(0, 1, 4)).toBe(0);
    expect(indexAfterMove(5, 1, 4)).toBe(5);
  });
  it("shifts items between to and from up by one when moving backward", () => {
    expect(indexAfterMove(1, 4, 1)).toBe(2);
    expect(indexAfterMove(3, 4, 1)).toBe(4);
  });
  it("leaves items outside a backward move alone", () => {
    expect(indexAfterMove(0, 4, 1)).toBe(0);
    expect(indexAfterMove(5, 4, 1)).toBe(5);
  });
});

describe("remapSelection", () => {
  it("returns the same (empty) set untouched", () => {
    const empty = new Set<number>();
    expect(remapSelection(empty, [2, 1, 0])).toBe(empty);
  });
  it("maps old indices to their new positions across the permutation", () => {
    // newList[0]=old2, newList[1]=old0, newList[2]=old1
    const next = remapSelection(new Set([0, 2]), [2, 0, 1]);
    expect([...next].sort()).toEqual([0, 1]);
  });
  it("drops indices that the permutation does not contain", () => {
    expect([...remapSelection(new Set([5]), [1, 0])]).toEqual([]);
  });
});
