// slsk-ui fix (R63/R64) — client-side result filtering, render capping, and the
// render-isolation that keeps typing/scrolling responsive on a 15k-file result.
// Pure-function unit tests plus component tests with a MOCK backend (no network,
// no slskd, no credentials — the hard rules).

import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";

import { SlskSearch, SlskResults } from "../../../src/features/soulseek/SlskSearch";
import {
  fileMatches,
  filterGroups,
  capGroups,
  NO_FILTERS,
  anyFilterActive,
} from "../../../src/features/soulseek/filter";
import type {
  ResultFile,
  ResultGroup,
  SearchUpdate,
  SlskIo,
  SoulseekStatus,
} from "../../../src/features/soulseek/types";

afterEach(() => cleanup());

const file = (over: Partial<ResultFile>): ResultFile => ({
  filename: "C:\\x\\a.flac",
  name: "a.flac",
  format: "FLAC",
  size: 1_000_000,
  ...over,
});

// ---- pure filter helpers ---------------------------------------------------
describe("fileMatches", () => {
  it("FLAC chip keeps only .flac", () => {
    const f = { ...NO_FILTERS, flac: true };
    expect(fileMatches(file({ format: "FLAC" }), f)).toBe(true);
    expect(fileMatches(file({ format: "MP3", name: "a.mp3", filename: "C:\\x\\a.mp3" }), f)).toBe(false);
    expect(fileMatches(file({ format: "DSF", name: "a.dsf", filename: "C:\\x\\a.dsf" }), f)).toBe(false);
  });
  it("FLAC + DSD chips are a union", () => {
    const f = { ...NO_FILTERS, flac: true, dsd: true };
    expect(fileMatches(file({ format: "FLAC" }), f)).toBe(true);
    expect(fileMatches(file({ format: "DFF", name: "a.dff", filename: "C:\\x\\a.dff" }), f)).toBe(true);
    expect(fileMatches(file({ format: "MP3", name: "a.mp3", filename: "C:\\x\\a.mp3" }), f)).toBe(false);
  });
  it("Lossless-only drops lossy, keeps lossless + DSD", () => {
    const f = { ...NO_FILTERS, lossless: true };
    expect(fileMatches(file({ format: "FLAC" }), f)).toBe(true);
    expect(fileMatches(file({ format: "DSF" }), f)).toBe(true);
    expect(fileMatches(file({ format: "ALAC" }), f)).toBe(true);
    expect(fileMatches(file({ format: "MP3" }), f)).toBe(false);
    expect(fileMatches(file({ format: "OGG" }), f)).toBe(false);
  });
  it("min bit-depth / sample-rate hide files below the bar AND files with no attribute", () => {
    expect(fileMatches(file({ bitDepth: 24 }), { ...NO_FILTERS, minBits: 24 })).toBe(true);
    expect(fileMatches(file({ bitDepth: 16 }), { ...NO_FILTERS, minBits: 24 })).toBe(false);
    expect(fileMatches(file({ bitDepth: undefined }), { ...NO_FILTERS, minBits: 24 })).toBe(false);
    expect(fileMatches(file({ sampleRate: 96000 }), { ...NO_FILTERS, minRate: 96000 })).toBe(true);
    expect(fileMatches(file({ sampleRate: 44100 }), { ...NO_FILTERS, minRate: 96000 })).toBe(false);
    expect(fileMatches(file({ sampleRate: undefined }), { ...NO_FILTERS, minRate: 96000 })).toBe(false);
  });
  it("falls back to the filename extension when format is empty", () => {
    expect(fileMatches(file({ format: "", filename: "C:\\x\\song.flac" }), { ...NO_FILTERS, flac: true })).toBe(true);
    expect(fileMatches(file({ format: "", filename: "C:\\x\\song.mp3" }), { ...NO_FILTERS, flac: true })).toBe(false);
  });
});

describe("filterGroups", () => {
  const groups: ResultGroup[] = [
    { username: "u1", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 0, fileCount: 2, folders: [
      { folder: "F1", files: [file({ name: "a.flac", filename: "C:\\a.flac", format: "FLAC" }), file({ name: "b.mp3", filename: "C:\\b.mp3", format: "MP3" })] },
    ] },
    { username: "u2", hasFreeUploadSlot: false, queueLength: 1, uploadSpeed: 0, fileCount: 1, folders: [
      { folder: "F2", files: [file({ name: "c.mp3", filename: "C:\\c.mp3", format: "MP3" })] },
    ] },
  ];
  it("drops non-matching files, empty folders, empty groups, and users left with nothing", () => {
    const r = filterGroups(groups, { ...NO_FILTERS, flac: true });
    expect(r.total).toBe(3);
    expect(r.kept).toBe(1);
    expect(r.groups).toHaveLength(1); // u2 vanished (only mp3)
    expect(r.groups[0].username).toBe("u1");
    expect(r.groups[0].folders[0].files).toHaveLength(1);
    expect(r.groups[0].fileCount).toBe(1);
  });
  it("no active filter returns everything untouched (by count)", () => {
    const r = filterGroups(groups, NO_FILTERS);
    expect(r.kept).toBe(3);
    expect(r.groups).toHaveLength(2);
    expect(anyFilterActive(NO_FILTERS)).toBe(false);
  });
});

describe("capGroups", () => {
  // 250 users × 1 folder × 63 files ≈ 15 750 files.
  const big: ResultGroup[] = Array.from({ length: 250 }, (_, u) => ({
    username: `user_${u}`,
    hasFreeUploadSlot: u % 2 === 0,
    queueLength: 0,
    uploadSpeed: 0,
    fileCount: 63,
    folders: [{ folder: `C:\\music\\user_${u}`, files: Array.from({ length: 63 }, (_, i) => file({ name: `t${i}.flac`, filename: `C:\\music\\user_${u}\\t${i}.flac` })) }],
  }));
  it("caps the rendered rows well under the budget and flags truncation", () => {
    const r = capGroups(big, 120);
    expect(r.rendered).toBeLessThanOrEqual(120);
    expect(r.truncated).toBe(true);
    // Rendered rows = sum of (1 user + 1 folder + files) across kept groups.
    const rows = r.groups.reduce((n, g) => n + 1 + g.folders.reduce((m, f) => m + 1 + f.files.length, 0), 0);
    expect(rows).toBe(r.rendered);
  });
  it("returns everything (no truncation) when it fits", () => {
    const small = big.slice(0, 1); // 1 user + 1 folder + 63 files = 65 rows
    const r = capGroups(small, 120);
    expect(r.truncated).toBe(false);
    expect(r.groups).toHaveLength(1);
  });
});

// ---- component: render isolation + DOM cap ---------------------------------
const RUNNING: SoulseekStatus = {
  enabled: true, running: true, slskdVersion: "0.26.2", serverState: "Connected, LoggedIn",
  hasCredentials: true, username: "u", downloadsDir: null, pid: 1,
};

function mkIo() {
  const listeners = new Map<string, (p: unknown) => void>();
  const io: SlskIo = {
    status: vi.fn(async () => RUNNING),
    enable: vi.fn(async () => RUNNING),
    disable: vi.fn(async () => undefined),
    setCredentials: vi.fn(async () => undefined),
    search: vi.fn(async () => "s1"),
    setSearchFilters: vi.fn(async () => undefined),
    download: vi.fn(async () => ["t"]),
    cancel: vi.fn(async () => undefined),
    clearFinished: vi.fn(async () => 0),
    listen: vi.fn(async <T,>(channel: string, cb: (p: T) => void) => {
      listeners.set(channel, cb as (p: unknown) => void);
      return () => listeners.delete(channel);
    }),
    pickFolder: vi.fn(async () => null),
    libraryRoots: vi.fn(async () => []),
  };
  const emit = (channel: string, payload: unknown) => act(() => listeners.get(channel)?.(payload));
  return { io, emit };
}

const bigUpdate = (): SearchUpdate => ({
  id: "s1", state: "Completed", isComplete: true, finished: true, responseCount: 250, fileCount: 15_750,
  groups: Array.from({ length: 250 }, (_, u) => ({
    username: `user_${u}`, hasFreeUploadSlot: u % 2 === 0, queueLength: 0, uploadSpeed: 0, fileCount: 63,
    folders: [{ folder: `C:\\music\\user_${u}`, files: Array.from({ length: 63 }, (_, i) => file({ name: `t${i}.flac`, filename: `C:\\music\\user_${u}\\t${i}.flac` })) }],
  })),
});

describe("SlskResults memoisation (R62)", () => {
  const groups: ResultGroup[] = [
    { username: "u1", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 0, fileCount: 1, folders: [
      { folder: "F", files: [file({})] },
    ] },
  ];
  const onDownload = vi.fn();
  const onShowMore = vi.fn();

  it("is a React.memo component (stable props skip re-render; behavioural proof below)", () => {
    // React.memo wraps the component into an object with the memo $$typeof, so a
    // parent re-render with referentially-stable props (what SlskSearch passes via
    // useMemo/useCallback) bails out of re-rendering the whole list.
    expect(typeof SlskResults).toBe("object");
    expect(String((SlskResults as unknown as { $$typeof?: symbol }).$$typeof)).toContain("memo");
  });

  it("renders the groups and a Show-more control when truncated", () => {
    render(<SlskResults groups={groups} truncated onDownload={onDownload} onShowMore={onShowMore} />);
    expect(screen.getByText("u1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Show more/ }));
    expect(onShowMore).toHaveBeenCalled();
  });
});

describe("Soulseek filter push (fix-slsk-filter-loop)", () => {
  // The parent passes a NEW onToast function on every render (App's `say` is not memoised
  // and App re-renders on every engine position tick). That alone must not re-push the
  // filters to the backend: each push re-filters and re-emits the whole result set.
  it("does not re-push filters when only the onToast identity changes", async () => {
    const { io, emit } = mkIo();
    const { rerender } = render(<SlskSearch io={io} status={RUNNING} onToast={() => {}} />);
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "taylor" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(io.search).toHaveBeenCalled());
    emit("soulseek://search/s1", bigUpdate());
    await screen.findByText(/search complete/);
    for (let i = 0; i < 5; i++) rerender(<SlskSearch io={io} status={RUNNING} onToast={() => {}} />);
    expect(io.setSearchFilters).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "FLAC" })[0]);
    await waitFor(() => expect(io.setSearchFilters).toHaveBeenCalledTimes(1));
  });
});

describe("Soulseek search performance", () => {
  it("renders FEWER than 200 rows for a 15 750-file result (R64)", async () => {
    const { io, emit } = mkIo();
    render(<SlskSearch io={io} status={RUNNING} />);
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "taylor" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(io.search).toHaveBeenCalled());
    emit("soulseek://search/s1", bigUpdate());
    await screen.findByText(/search complete/);
    const rows = document.querySelectorAll(".slsk-results .slsk-group, .slsk-results .slsk-folder, .slsk-results .slsk-file").length;
    expect(rows).toBeLessThan(200);
    expect(document.querySelectorAll(".slsk-file").length).toBeLessThan(200);
    // "Show more" is offered because the result was truncated.
    expect(screen.getByRole("button", { name: /Show more/ })).toBeTruthy();
  });

  it("typing after results are shown does not re-search or re-render siblings (R62)", async () => {
    const { io, emit } = mkIo();
    let deckRenders = 0;
    function Deck() {
      deckRenders += 1;
      return <div data-testid="deck" />;
    }
    render(
      <>
        <Deck />
        <SlskSearch io={io} status={RUNNING} />
      </>,
    );
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "taylor" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(io.search).toHaveBeenCalledTimes(1));
    emit("soulseek://search/s1", bigUpdate());
    await screen.findByText(/search complete/);

    const rowsBefore = document.querySelectorAll(".slsk-file").length;
    const deckBefore = deckRenders;
    // Type several characters; each must not trigger a search or re-render the deck.
    const input = screen.getByLabelText("Search") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "taylor s" } });
    fireEvent.change(input, { target: { value: "taylor sw" } });
    fireEvent.change(input, { target: { value: "taylor swift" } });
    expect(io.search).toHaveBeenCalledTimes(1); // no re-search while typing
    expect(deckRenders).toBe(deckBefore); // sibling deck never re-rendered
    expect(document.querySelectorAll(".slsk-file").length).toBe(rowsBefore); // list unchanged
  });
});
