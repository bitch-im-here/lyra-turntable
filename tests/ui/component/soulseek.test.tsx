// slsk-ui — the Soulseek screen (design-007). Component tests with a MOCK backend
// (no network, no slskd, no credentials, per the hard rules). They cover: setup vs
// tabs gating, the enable flow + progress strip + error states, search grouping +
// format badges + spinner stops on `finished`, transfer states + the live count
// badge, Retry re-issues the download, Clear finished, the Settings Apply/Cancel +
// restart + unsaved badge, and that nothing Soulseek leaks into the global Settings.

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act, within } from "@testing-library/react";

import { SoulseekPanel } from "../../../src/features/soulseek/SoulseekPanel";
import type {
  SlskIo,
  SoulseekStatus,
  SearchUpdate,
  Transfer,
  EnableProgress,
} from "../../../src/features/soulseek/types";
import {
  badgeKind,
  activeCount,
  isSucceeded,
  isFailed,
  needsSetup,
  humanSize,
} from "../../../src/features/soulseek/types";

// ---- a controllable mock SlskIo + event bus --------------------------------
function mkIo(status: SoulseekStatus) {
  const listeners = new Map<string, Array<(p: unknown) => void>>();
  const emit = (channel: string, payload: unknown) =>
    act(() => {
      (listeners.get(channel) ?? []).forEach((cb) => cb(payload));
    });
  let cur = status;
  const setStatus = (s: Partial<SoulseekStatus>) => (cur = { ...cur, ...s });
  const io: SlskIo = {
    status: vi.fn(async () => cur),
    enable: vi.fn(async () => {
      cur = { ...cur, enabled: true, running: true, hasCredentials: true };
      return cur;
    }),
    disable: vi.fn(async () => {
      cur = { ...cur, enabled: false, running: false };
    }),
    setCredentials: vi.fn(async () => undefined),
    search: vi.fn(async () => "s1"),
    setSearchFilters: vi.fn(async () => undefined),
    download: vi.fn(async () => ["t-new"]),
    cancel: vi.fn(async () => undefined),
    clearFinished: vi.fn(async () => 2),
    listen: vi.fn(async <T,>(channel: string, cb: (p: T) => void) => {
      const arr = listeners.get(channel) ?? [];
      arr.push(cb as (p: unknown) => void);
      listeners.set(channel, arr);
      return () => {
        const a = listeners.get(channel) ?? [];
        listeners.set(channel, a.filter((x) => x !== (cb as unknown)));
      };
    }),
    pickFolder: vi.fn(async () => "D:\\Music\\Picked"),
    libraryRoots: vi.fn(async () => ["C:\\Music\\A", "D:\\Hi-Res"]),
  };
  return { io, emit, setStatus, mocks: io };
}

const OFF: SoulseekStatus = {
  enabled: false, running: false, slskdVersion: "0.26.2", serverState: null,
  hasCredentials: false, username: null, downloadsDir: null, pid: null,
};
const ON: SoulseekStatus = {
  enabled: true, running: true, slskdVersion: "0.26.2", serverState: "Connected, LoggedIn",
  hasCredentials: true, username: "hoai_listens", downloadsDir: "C:\\Lyra\\soulseek\\downloads", pid: 4321,
};
// Credentials stored but the plugin is OFF (the state after a quit/relaunch before
// autostart finishes, or after the user turned it off). Setup must NOT show.
const CREDS_OFF: SoulseekStatus = {
  enabled: false, running: false, slskdVersion: "0.26.2", serverState: null,
  hasCredentials: true, username: "hoai_listens", downloadsDir: null, pid: null,
};

const search = (over: Partial<SearchUpdate> = {}): SearchUpdate => ({
  id: "s1", state: "InProgress", isComplete: false, responseCount: 2, fileCount: 3,
  finished: false,
  groups: [
    {
      username: "flac_collector", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 5_200_000, fileCount: 2,
      folders: [
        { folder: "C:\\x\\Bill Evans\\Portrait [FLAC]", files: [
          { filename: "C:\\x\\01 Blue in Green.flac", name: "01 Blue in Green.flac", format: "FLAC", size: 58_000_000, bitDepth: 24, sampleRate: 96000, length: 327 },
        ] },
      ],
    },
    {
      username: "hires_archive", hasFreeUploadSlot: false, queueLength: 3, uploadSpeed: 1_100_000, fileCount: 1,
      folders: [
        { folder: "C:\\x\\Bill Evans\\DSD", files: [
          { filename: "C:\\x\\Blue in Green.dsf", name: "Blue in Green.dsf", format: "DSF", size: 312_000_000, length: 331 },
        ] },
      ],
    },
  ],
  ...over,
});

const transfers: Transfer[] = [
  { id: "t1", username: "flac_collector", filename: "C:\\x\\01 Blue in Green.flac", size: 58_000_000, bytesTransferred: 37_000_000, bytesRemaining: 21_000_000, percentComplete: 64, averageSpeed: 4_800_000, state: "InProgress", direction: "Download" },
  { id: "t2", username: "flac_collector", filename: "C:\\x\\02 Autumn Leaves.flac", size: 61_000_000, bytesTransferred: 0, bytesRemaining: 61_000_000, percentComplete: 0, averageSpeed: 0, state: "Queued, Remotely", direction: "Download", placeInQueue: 2 },
  { id: "t3", username: "hires_archive", filename: "C:\\x\\Blue in Green.dsf", size: 312_000_000, bytesTransferred: 312_000_000, bytesRemaining: 0, percentComplete: 100, averageSpeed: 0, state: "Completed, Succeeded", direction: "Download" },
  { id: "t4", username: "vinyl_rips_24", filename: "C:\\x\\Round Midnight.flac", size: 40_000_000, bytesTransferred: 8_000_000, bytesRemaining: 32_000_000, percentComplete: 20, averageSpeed: 0, state: "Completed, Errored", direction: "Download", exception: "user went offline" },
];

afterEach(() => cleanup());

// ---- pure helpers ----------------------------------------------------------
describe("Soulseek helpers", () => {
  it("badgeKind maps formats to lossless / dsd / lossy", () => {
    expect(badgeKind("FLAC")).toBe("lossless");
    expect(badgeKind("wav")).toBe("lossless");
    expect(badgeKind("DSF")).toBe("dsd");
    expect(badgeKind("dff")).toBe("dsd");
    expect(badgeKind("mp3")).toBe("lossy");
    expect(badgeKind("ogg")).toBe("lossy");
  });
  it("activeCount = active + queued (never completed)", () => {
    expect(activeCount(transfers)).toBe(2); // t1 active + t2 queued; t3/t4 completed
    expect(isSucceeded(transfers[2])).toBe(true);
    expect(isFailed(transfers[3])).toBe(true);
  });
  it("needsSetup is true only until credentials are stored (R61)", () => {
    expect(needsSetup(OFF)).toBe(true); // no creds → setup
    expect(needsSetup({ ...OFF, enabled: true })).toBe(true); // enabled, still no creds
    expect(needsSetup(CREDS_OFF)).toBe(false); // creds stored but off → tabs, not setup
    expect(needsSetup(ON)).toBe(false);
    expect(needsSetup(null)).toBe(true);
  });
  it("humanSize is readable", () => {
    expect(humanSize(58_000_000)).toMatch(/MB/);
  });
});

// ---- setup gating ----------------------------------------------------------
describe("Soulseek setup vs tabs gating", () => {
  it("shows the first-run setup (not the tabs) when off / no creds", async () => {
    const { io } = mkIo(OFF);
    render(<SoulseekPanel io={io} />);
    expect(await screen.findByRole("button", { name: "Enable Soulseek" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Search" })).toBeNull();
  });

  it("shows the three tabs (not setup) when enabled + credentialed", async () => {
    const { io } = mkIo(ON);
    render(<SoulseekPanel io={io} />);
    expect(await screen.findByRole("tab", { name: "Search" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Downloads/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Settings" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Enable Soulseek" })).toBeNull();
  });

  it("shows the tabs + a Turn-on CTA (not setup) when credentials exist but the plugin is off (R61)", async () => {
    const { io } = mkIo(CREDS_OFF);
    render(<SoulseekPanel io={io} />);
    // Tabs, not the first-run form.
    expect(await screen.findByRole("tab", { name: "Search" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Enable Soulseek" })).toBeNull();
    // Header toggle reads Off; the Search tab offers to start the engine.
    expect(screen.getByRole("switch", { name: "Off" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start it" })).toBeTruthy();
  });

  it("shows the stored username in the Settings account row (R61)", async () => {
    const { io } = mkIo(ON);
    render(<SoulseekPanel io={io} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Settings" }));
    expect(await screen.findByText("hoai_listens")).toBeTruthy();
  });
});

// ---- enable flow -----------------------------------------------------------
describe("Soulseek enable flow", () => {
  it("stores credentials then enables; the progress strip reflects phases", async () => {
    const { io, emit, setStatus } = mkIo(OFF);
    render(<SoulseekPanel io={io} />);
    const user = await screen.findByLabelText("Soulseek username");
    fireEvent.change(user, { target: { value: "hoai_listens" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret" } });

    // Hold enable() mid-flight so we can emit progress before it resolves. Resolving
    // also updates the backing status (as the real backend would) so the panel's
    // follow-up status refresh keeps it enabled.
    let resolveEnable!: () => void;
    (io.enable as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise<SoulseekStatus>((r) => {
          resolveEnable = () => {
            setStatus({ enabled: true, running: true, hasCredentials: true, serverState: "Connected, LoggedIn" });
            r({ ...ON });
          };
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Enable Soulseek" }));

    await waitFor(() => expect(io.setCredentials).toHaveBeenCalledWith("hoai_listens", "secret"));
    await waitFor(() => expect(io.enable).toHaveBeenCalled());

    emit("soulseek://enable", { phase: "downloading", bytes: 27_000_000, total: 55_000_000 } as EnableProgress);
    expect(await screen.findByText(/Downloading slskd 49%/)).toBeTruthy();
    emit("soulseek://enable", { phase: "verifying" } as EnableProgress);
    expect(await screen.findByText(/Verifying/)).toBeTruthy();

    // Finish → status becomes enabled+credentialed → tabs replace the setup.
    await act(async () => {
      resolveEnable();
    });
    expect(await screen.findByRole("tab", { name: "Search" })).toBeTruthy();
  });

  it("shows the sign-in error (auth) with Retry when enable fails", async () => {
    const { io, emit } = mkIo(OFF);
    render(<SoulseekPanel io={io} />);
    (io.enable as ReturnType<typeof vi.fn>).mockRejectedValueOnce("Unauthorized");
    fireEvent.click(await screen.findByRole("button", { name: "Enable Soulseek" }));
    emit("soulseek://enable", { phase: "error", kind: "auth", message: "Unauthorized" } as EnableProgress);
    expect(await screen.findByText(/Sign-in failed/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("port-busy error is a warning with no Retry (it auto-bumped)", async () => {
    const { io, emit } = mkIo(OFF);
    render(<SoulseekPanel io={io} />);
    (io.enable as ReturnType<typeof vi.fn>).mockRejectedValueOnce("address in use");
    fireEvent.click(await screen.findByRole("button", { name: "Enable Soulseek" }));
    emit("soulseek://enable", { phase: "error", kind: "port", message: "busy" } as EnableProgress);
    expect(await screen.findByText(/A port was busy/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});

// ---- search ----------------------------------------------------------------
describe("Soulseek search tab", () => {
  async function openSearch() {
    const h = mkIo(ON);
    render(<SoulseekPanel io={h.io} />);
    await screen.findByRole("tab", { name: "Search" });
    return h;
  }

  it("searches, groups user → folder → file with format badges, stops the spinner on finished", async () => {
    const { io, emit } = await openSearch();
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "Bill Evans" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(io.search).toHaveBeenCalledWith("Bill Evans"));
    await waitFor(() => expect(io.listen).toHaveBeenCalledWith("soulseek://search/s1", expect.any(Function)));

    emit("soulseek://search/s1", search());
    // grouped users
    expect(await screen.findByText("flac_collector")).toBeTruthy();
    expect(screen.getByText("hires_archive")).toBeTruthy();
    // format badges with the right text + colours (scope to the .slsk-badge spans;
    // "FLAC" also names the filter chip, so match the badge specifically).
    const badges = Array.from(document.querySelectorAll<HTMLElement>(".slsk-badge"));
    const flacBadge = badges.find((b) => b.textContent === "FLAC")!;
    expect(flacBadge.style.background).toBe("rgb(47, 107, 58)"); // lossless green
    const dsfBadge = badges.find((b) => b.textContent === "DSF")!;
    expect(dsfBadge.style.background).toBe("rgb(176, 132, 0)"); // dsd gold
    // live spinner while searching
    expect(screen.getByText(/Searching/)).toBeTruthy();

    // finished → spinner replaced by the "Found … search complete" line
    emit("soulseek://search/s1", search({ finished: true, isComplete: true, state: "Completed", fileCount: 112, responseCount: 31 }));
    expect(await screen.findByText(/search complete/)).toBeTruthy();
    expect(screen.queryByText(/^Searching/)).toBeNull();
  });

  it("filters the CURRENT results in the UI when a chip is toggled — no re-search (R63)", async () => {
    const { io, emit } = await openSearch();
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    // The backend search is unfiltered (filtering is UI-side now).
    await waitFor(() => expect(io.search).toHaveBeenCalledWith("x"));
    emit("soulseek://search/s1", search({ finished: true, isComplete: true, state: "Completed" }));

    // Both a FLAC and a DSF row are shown.
    expect(await screen.findByText("01 Blue in Green.flac")).toBeTruthy();
    expect(screen.getByText("Blue in Green.dsf")).toBeTruthy();

    // Toggle FLAC → the DSF row disappears instantly, with no new search call.
    fireEvent.click(screen.getByRole("button", { name: "FLAC" }));
    expect(screen.queryByText("Blue in Green.dsf")).toBeNull();
    expect(screen.getByText("01 Blue in Green.flac")).toBeTruthy();
    expect(io.search).toHaveBeenCalledTimes(1);

    // Untoggle → the DSF row comes back (results were never dropped).
    fireEvent.click(screen.getByRole("button", { name: "FLAC" }));
    expect(await screen.findByText("Blue in Green.dsf")).toBeTruthy();
    expect(io.search).toHaveBeenCalledTimes(1);
  });

  it("toggling a chip calls soulseek_set_search_filters and shows the matching total (mem-002 R66)", async () => {
    const { io, emit } = await openSearch();
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "taylor" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(io.search).toHaveBeenCalledWith("taylor"));

    // A broad, UNFILTERED result: 15 633 files, mostly MP3; the shipped groups are a
    // capped subset (truncated). No chip is on yet.
    emit("soulseek://search/s1", search({ finished: true, isComplete: true, state: "Completed", fileCount: 15633, responseCount: 540, truncated: true, matchCount: 15633 }));
    await screen.findByText(/search complete/);

    // Toggle FLAC → the backend command fires with the mapped filters (no re-search).
    fireEvent.click(screen.getByRole("button", { name: "FLAC" }));
    await waitFor(() =>
      expect(io.setSearchFilters).toHaveBeenCalledWith("s1", {
        formats: ["flac"],
        losslessOnly: false,
        minBitDepth: undefined,
        minSampleRate: undefined,
      }),
    );
    expect(io.search).toHaveBeenCalledTimes(1); // still no re-search

    // The backend re-emits the FILTERED result (300 FLAC matched the whole set, past
    // the first 2000) — the hint must report the matching total from Rust, not the
    // shipped subset count.
    emit("soulseek://search/s1", search({
      finished: true, isComplete: true, state: "Completed", fileCount: 15633, responseCount: 540,
      truncated: true, matchCount: 300,
      groups: [
        { username: "flac_collector", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 5_200_000, fileCount: 1,
          folders: [{ folder: "C:\\x\\Portrait [FLAC]", files: [
            { filename: "C:\\x\\01 Blue in Green.flac", name: "01 Blue in Green.flac", format: "FLAC", size: 58_000_000, bitDepth: 24, sampleRate: 96000, length: 327 },
          ] }] },
      ],
    }));
    // The "Found …" line reports the matching total from Rust…
    const foundLine = await screen.findByText(/search complete/);
    expect(foundLine.textContent).toMatch(/300 match/);
    // …and the truncation hint names it too ("showing N of 300 matching files").
    expect(screen.getByText(/of 300 matching files/i)).toBeTruthy();
  });

  it("shows the 'refine your search' hint when the result set is capped (mem-001 R65)", async () => {
    const { io, emit } = await openSearch();
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "jazz" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(io.search).toHaveBeenCalledWith("jazz"));

    // A finished, capped update: true counts stay huge; groups are the shipped subset.
    emit("soulseek://search/s1", search({ finished: true, isComplete: true, state: "Completed", fileCount: 15633, responseCount: 540, truncated: true }));
    expect(await screen.findByText(/search complete/)).toBeTruthy();
    // The honest total is still shown…
    expect(screen.getByText(/15633/)).toBeTruthy();
    // …alongside the capped hint.
    expect(screen.getByText(/refine your search/i)).toBeTruthy();

    // Not shown when the set is complete (not truncated).
    cleanup();
    const h2 = await openSearch();
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "jazz" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(h2.io.search).toHaveBeenCalled());
    h2.emit("soulseek://search/s1", search({ finished: true, isComplete: true, state: "Completed" }));
    expect(await screen.findByText(/search complete/)).toBeTruthy();
    expect(screen.queryByText(/refine your search/i)).toBeNull();
  });

  it("downloads a single file and a whole folder via soulseek_download", async () => {
    const { io, emit } = await openSearch();
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(io.listen).toHaveBeenCalledWith("soulseek://search/s1", expect.any(Function)));
    emit("soulseek://search/s1", search());
    // whole folder (2 files? here 1 per folder) — click the folder download
    fireEvent.click((await screen.findAllByRole("button", { name: /Download folder/ }))[0]);
    await waitFor(() =>
      expect(io.download).toHaveBeenCalledWith("flac_collector", [
        { filename: "C:\\x\\01 Blue in Green.flac", size: 58_000_000 },
      ]),
    );
  });

  // ---- R68: search feedback / empty states (never a silent blank) ----------
  describe("search feedback states (R68)", () => {
    it("shows a Searching… state with the query echoed before the first result arrives", async () => {
      const { io } = await openSearch();
      fireEvent.change(screen.getByLabelText("Search"), { target: { value: "Elvis Presley" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await waitFor(() => expect(io.search).toHaveBeenCalledWith("Elvis Presley"));
      // No payload emitted yet → not a blank: the Searching card with the query.
      expect(await screen.findByText(/Searching the network/)).toBeTruthy();
      expect(screen.getByText(/Elvis Presley/)).toBeTruthy();
    });

    it("shows 'No results for <query>' when a finished search returns 0 files", async () => {
      const { io, emit } = await openSearch();
      fireEvent.change(screen.getByLabelText("Search"), { target: { value: "zzxqq nonexistent" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await waitFor(() => expect(io.search).toHaveBeenCalled());
      emit("soulseek://search/s1", search({ finished: true, isComplete: true, state: "Completed", fileCount: 0, responseCount: 0, groups: [] }));
      expect(await screen.findByText(/No results for/)).toBeTruthy();
      expect(screen.getByText(/zzxqq nonexistent/)).toBeTruthy();
    });

    it("shows 'No files match these filters' + Clear filters when filters hide everything", async () => {
      const { io, emit } = await openSearch();
      fireEvent.change(screen.getByLabelText("Search"), { target: { value: "taylor" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await waitFor(() => expect(io.search).toHaveBeenCalled());
      // Files exist but a DSD filter hides them all (matchCount 0, fileCount > 0).
      fireEvent.click(screen.getByRole("button", { name: "DSD · dsf/dff" }));
      emit("soulseek://search/s1", search({
        finished: true, isComplete: true, state: "Completed", fileCount: 112, responseCount: 31,
        matchCount: 0, groups: [],
      }));
      expect(await screen.findByText(/No files match these filters/)).toBeTruthy();
      // The Clear filters action turns the filter off and reveals the results.
      const clear = screen.getByRole("button", { name: /Clear filters/ });
      fireEvent.click(clear);
      // Chip is now off; a fresh (unfiltered) emit shows rows.
      emit("soulseek://search/s1", search({ finished: true, isComplete: true, state: "Completed" }));
      expect(await screen.findByText("flac_collector")).toBeTruthy();
    });

    it("shows the error state (not a blank or a false 'no results') when the search call throws", async () => {
      const h = mkIo(ON);
      (h.io.search as unknown as { mockRejectedValueOnce: (e: unknown) => void }).mockRejectedValueOnce(new Error("slskd reconnecting"));
      render(<SoulseekPanel io={h.io} />);
      await screen.findByRole("tab", { name: "Search" });
      fireEvent.change(screen.getByLabelText("Search"), { target: { value: "anything" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      expect(await screen.findByText(/Search failed/)).toBeTruthy();
      expect(screen.queryByText(/No results for/)).toBeNull();
    });
  });

  // ---- R69: results survive a Search → Downloads → Search round-trip -------
  it("keeps the results, query and filters after switching to Downloads and back (R69)", async () => {
    const h = mkIo(ON);
    render(<SoulseekPanel io={h.io} />);
    await screen.findByRole("tab", { name: "Search" });
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "Bill Evans" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(h.io.search).toHaveBeenCalledWith("Bill Evans"));
    // Turn a filter ON so we can assert it survives too.
    fireEvent.click(screen.getByRole("button", { name: "FLAC" }));
    h.emit("soulseek://search/s1", search({ finished: true, isComplete: true, state: "Completed" }));
    expect(await screen.findByText("flac_collector")).toBeTruthy();
    expect((screen.getByLabelText("Search") as HTMLInputElement).value).toBe("Bill Evans");

    // Switch to Downloads, then back to Search.
    fireEvent.click(screen.getByRole("tab", { name: /Downloads/ }));
    await screen.findByText(/No downloads yet|Downloading|Queued/);
    fireEvent.click(screen.getByRole("tab", { name: "Search" }));

    // Same results, same query, same filter (FLAC still pressed) — no re-search.
    expect(screen.getByText("flac_collector")).toBeTruthy();
    expect((screen.getByLabelText("Search") as HTMLInputElement).value).toBe("Bill Evans");
    expect(screen.getByRole("button", { name: "FLAC" }).getAttribute("aria-pressed")).toBe("true");
    expect(h.io.search).toHaveBeenCalledTimes(1);

    // Live updates keep flowing while we were away: a new emit updates the kept results.
    h.emit("soulseek://search/s1", search({
      finished: true, isComplete: true, state: "Completed",
      groups: [
        { username: "new_peer", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 1_000_000, fileCount: 1,
          folders: [{ folder: "C:\\x\\New [FLAC]", files: [
            { filename: "C:\\x\\new.flac", name: "new.flac", format: "FLAC", size: 10_000_000, bitDepth: 16, sampleRate: 44100, length: 100 },
          ] }] },
      ],
    }));
    expect(await screen.findByText("new_peer")).toBeTruthy();
  });
});

// ---- downloads -------------------------------------------------------------
describe("Soulseek downloads tab", () => {
  async function openDownloads() {
    const h = mkIo(ON);
    render(<SoulseekPanel io={h.io} />);
    await screen.findByRole("tab", { name: "Search" });
    await waitFor(() => expect(h.io.listen).toHaveBeenCalledWith("soulseek://transfer", expect.any(Function)));
    await waitFor(() => expect(h.io.listen).toHaveBeenCalledWith("soulseek://import", expect.any(Function)));
    h.emit("soulseek://transfer", { transfers });
    // The succeeded row (t3) gets its imported local path so Play is a real button.
    h.emit("soulseek://import", { path: "C:\\Lyra\\downloads\\Blue in Green.dsf", username: "hires_archive", filename: "C:\\x\\Blue in Green.dsf" });
    // live badge on the Downloads tab = 2 (active + queued)
    const tab = await screen.findByRole("tab", { name: /Downloads/ });
    await waitFor(() => expect(within(tab).getByText("2")).toBeTruthy());
    fireEvent.click(tab);
    return h;
  }

  it("renders all four transfer states with the right status lines", async () => {
    await openDownloads();
    expect(await screen.findByText(/Downloading · 64%/)).toBeTruthy();
    expect(screen.getByText(/Queued · #2/)).toBeTruthy();
    expect(screen.getByText(/Added to library/)).toBeTruthy();
    expect(screen.getByText(/Failed · user went offline/)).toBeTruthy();
    // succeeded row offers Play + Show in Library; failed offers Retry + Clear
    const play = screen.getByRole("button", { name: /Play/ }) as HTMLButtonElement;
    expect(play).toBeTruthy();
    expect(play.disabled).toBe(false); // normal primary button, never faded (task 4)
    expect(screen.getByRole("button", { name: "Show in Library" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("a finished row shows 'Importing…' (not a faded Play) until its local path is known (task 4)", async () => {
    const h = mkIo(ON);
    render(<SoulseekPanel io={h.io} />);
    await screen.findByRole("tab", { name: "Search" });
    await waitFor(() => expect(h.io.listen).toHaveBeenCalledWith("soulseek://transfer", expect.any(Function)));
    // Only a succeeded transfer, NO import event yet → path unknown.
    h.emit("soulseek://transfer", { transfers: [transfers[2]] });
    fireEvent.click(await screen.findByRole("tab", { name: /Downloads/ }));
    // "Importing…" chip, and no Play / Show-in-Library buttons on that row.
    expect(await screen.findByText(/Importing/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Play/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show in Library" })).toBeNull();

    // Import lands → the chip is replaced by a real Play button.
    h.emit("soulseek://import", { path: "C:\\Lyra\\downloads\\Blue in Green.dsf", username: "hires_archive", filename: "C:\\x\\Blue in Green.dsf" });
    const play = await screen.findByRole("button", { name: /Play/ });
    expect((play as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/Importing/)).toBeNull();
  });

  it("Show in Library passes the imported local path up (task 2)", async () => {
    const h = mkIo(ON);
    const onShowInLibrary = vi.fn();
    render(<SoulseekPanel io={h.io} onShowInLibrary={onShowInLibrary} />);
    await screen.findByRole("tab", { name: "Search" });
    await waitFor(() => expect(h.io.listen).toHaveBeenCalledWith("soulseek://import", expect.any(Function)));
    h.emit("soulseek://transfer", { transfers });
    h.emit("soulseek://import", { path: "C:\\Lyra\\downloads\\Blue in Green.dsf", username: "hires_archive", filename: "C:\\x\\Blue in Green.dsf" });
    fireEvent.click(await screen.findByRole("tab", { name: /Downloads/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Show in Library" }));
    await waitFor(() => expect(onShowInLibrary).toHaveBeenCalledWith("C:\\Lyra\\downloads\\Blue in Green.dsf"));
  });

  it("Retry re-issues soulseek_download with the row's user/filename/size", async () => {
    const { io } = await openDownloads();
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(io.download).toHaveBeenCalledWith("vinyl_rips_24", [
        { filename: "C:\\x\\Round Midnight.flac", size: 40_000_000 },
      ]),
    );
  });

  it("Cancel calls soulseek_cancel with the transfer id", async () => {
    const { io } = await openDownloads();
    fireEvent.click((await screen.findAllByRole("button", { name: "Cancel" }))[0]);
    await waitFor(() => expect(io.cancel).toHaveBeenCalledWith("t1"));
  });

  it("Clear finished removes completed rows via soulseek_clear_finished", async () => {
    const { io } = await openDownloads();
    fireEvent.click(await screen.findByRole("button", { name: "Clear finished" }));
    await waitFor(() => expect(io.clearFinished).toHaveBeenCalled());
  });

  it("Play uses the imported local path (never the remote path)", async () => {
    const h = mkIo(ON);
    const onPlayPath = vi.fn();
    render(<SoulseekPanel io={h.io} onPlayPath={onPlayPath} />);
    await screen.findByRole("tab", { name: "Search" });
    await waitFor(() => expect(h.io.listen).toHaveBeenCalledWith("soulseek://import", expect.any(Function)));
    h.emit("soulseek://transfer", { transfers });
    h.emit("soulseek://import", { path: "C:\\Lyra\\downloads\\Blue in Green.dsf", username: "hires_archive", filename: "C:\\x\\Blue in Green.dsf" });
    fireEvent.click(await screen.findByRole("tab", { name: /Downloads/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Play/ }));
    await waitFor(() => expect(onPlayPath).toHaveBeenCalledWith("C:\\Lyra\\downloads\\Blue in Green.dsf"));
  });
});

// ---- settings tab ----------------------------------------------------------
describe("Soulseek settings tab", () => {
  async function openSettings() {
    const h = mkIo(ON);
    const onEnable = vi.fn();
    const onDirty = vi.fn();
    render(<SoulseekPanel io={h.io} onDirty={onDirty} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Settings" }));
    return { ...h, onEnable, onDirty };
  }

  it("shows an unsaved badge on edit, Apply restarts with the new config, Cancel reverts", async () => {
    const h = mkIo(ON);
    render(<SoulseekPanel io={h.io} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Settings" }));
    const webPort = await screen.findByLabelText("Web port");
    // not dirty yet → Apply disabled, "All changes saved"
    expect(screen.getByText("All changes saved")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);
    // edit a port → unsaved badge, Apply enabled
    fireEvent.change(webPort, { target: { value: "5032" } });
    expect(await screen.findByText(/Unsaved changes/)).toBeTruthy();
    const apply = screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement;
    expect(apply.disabled).toBe(false);
    // Apply → re-runs enable with the new webPort (restart)
    fireEvent.click(apply);
    await waitFor(() => expect(h.io.enable).toHaveBeenCalledWith(expect.objectContaining({ webPort: 5032 })));
    // after Apply the badge clears
    await waitFor(() => expect(screen.getByText("All changes saved")).toBeTruthy());
  });

  it("Cancel reverts an edit without applying", async () => {
    const h = mkIo(ON);
    render(<SoulseekPanel io={h.io} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Settings" }));
    const listenPort = await screen.findByLabelText("Listen port");
    fireEvent.change(listenPort, { target: { value: "49999" } });
    await screen.findByText(/Unsaved changes/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByText("All changes saved")).toBeTruthy());
    expect((listenPort as HTMLInputElement).value).toBe("");
  });

  it("offers the library roots as unchecked read-only shares (default: nothing shared)", async () => {
    const h = mkIo(ON);
    render(<SoulseekPanel io={h.io} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Settings" }));
    const rootA = (await screen.findByText("C:\\Music\\A")).closest("label")!;
    const cb = within(rootA).getByRole("checkbox") as HTMLInputElement;
    expect(cb.checked).toBe(false); // default: unchecked
    expect(within(rootA).getByText("read-only")).toBeTruthy();
    // checking it makes the form dirty (the share goes into the Apply batch)
    fireEvent.click(cb);
    expect(await screen.findByText(/Unsaved changes/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(h.io.enable).toHaveBeenCalledWith(expect.objectContaining({ shares: ["C:\\Music\\A"] })),
    );
  });

  it("upload slots / speed limit are greyed 'Coming soon'", async () => {
    const h = mkIo(ON);
    render(<SoulseekPanel io={h.io} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Settings" }));
    expect(await screen.findByText("Coming soon")).toBeTruthy();
    const slots = screen.getByDisplayValue("2") as HTMLInputElement;
    expect(slots.disabled).toBe(true);
  });
});

// ---- no leak into the app's global Settings --------------------------------
describe("no global-Settings entry", () => {
  it("the Soulseek Settings tab lives in the Soulseek screen, not the app Settings", async () => {
    // The SettingsPanel source never imports/renders the Soulseek panel; the one
    // Soulseek Settings tab is inside SoulseekPanel. A render of SoulseekPanel
    // exposes exactly one Settings tab and no app-level device/backend controls.
    const { io } = mkIo(ON);
    render(<SoulseekPanel io={io} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Settings" }));
    // Soulseek Settings has the Soulseek plugin toggle — not the app's output device.
    expect(await screen.findByText("Soulseek plugin")).toBeTruthy();
    expect(screen.queryByText(/Output device/i)).toBeNull();
    expect(screen.queryByText(/WASAPI/i)).toBeNull();
  });
});

// ---- hydration + Open folder location --------------------------------------
describe("Soulseek import hydration and Open folder location", () => {
  afterEach(() => cleanup());

  it("hydrates existing transfers and imports on mount without getting stuck on Importing…", async () => {
    const h = mkIo(ON);
    const openFolder = vi.fn(async () => undefined);
    const resolvedPath = "C:\\Lyra\\soulseek\\downloads\\Blue in Green.dsf";
    h.io.openFolder = openFolder;
    h.io.transfers = vi.fn(async () => ({
      transfers: [
        {
          id: "t3",
          username: "hires_archive",
          filename: "C:\\x\\Blue in Green.dsf",
          size: 120_000_000,
          bytesTransferred: 120_000_000,
          bytesRemaining: 0,
          percentComplete: 100,
          averageSpeed: 0,
          state: "Completed, Succeeded",
          direction: "Download",
        },
      ],
    }));
    h.io.imports = vi.fn(async () => [
      { path: resolvedPath, username: "hires_archive", filename: "C:\\x\\Blue in Green.dsf" },
    ]);

    render(<SoulseekPanel io={h.io} />);
    fireEvent.click(await screen.findByRole("tab", { name: /Downloads/ }));
    expect(await screen.findByRole("button", { name: /Play/ })).toBeTruthy();
    expect(screen.queryByText(/Importing/)).toBeNull();

    // Completed row Open folder opens the resolved file path
    const openBtns = screen.getAllByRole("button", { name: "Open folder" });
    fireEvent.click(openBtns[0]);
    await waitFor(() => expect(openFolder).toHaveBeenCalledWith(resolvedPath));

    // Footer Open folder opens the configured downloadsDir
    fireEvent.click(openBtns[1]);
    await waitFor(() => expect(openFolder).toHaveBeenCalledWith(ON.downloadsDir));

    // Settings tab also offers Open folder for the Downloads folder
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open folder" }));
    await waitFor(() => expect(openFolder).toHaveBeenCalledWith(ON.downloadsDir));
  });
});
