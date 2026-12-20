// PlaylistPanel — header / empty state / search + sort / delete+clear confirmation /
// selection, keyboard and pointer-drag reorder. Rendered with a fake PlayerBackend; every
// assertion is on what the user sees or on the exact arguments of the prop callbacks.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, act, within } from "@testing-library/react";
import { useRef, useState } from "react";
import type { PlayerBackend, Track } from "../../../src/entities/playback";
import { PlaylistPanel } from "../../../src/features/playlist/PlaylistPanel";
import { S } from "../../../src/shared/i18n";

const trk = (title: string, over: Partial<Track> = {}): Track => ({ title, artist: "", album: "", length: 125, key: title, ...over });

function makePlayer(over: Partial<PlayerBackend> = {}): PlayerBackend {
  return {
    connected: true,
    status: "",
    state: "stopped",
    track: null,
    position: 0,
    duration: 0,
    volume: 1,
    art: null,
    playlists: [
      { id: "mix", title: "Mixtape", isCurrent: true, itemCount: 3 },
      { id: "def", title: "Default Playlist", isCurrent: false, itemCount: 0 },
    ],
    selected: "mix",
    list: [trk("Alpha", { artist: "Zed" }), trk("Bravo", { artist: "Amy" }), trk("Charlie", { artist: "Max" })],
    current: -1,
    playPause: vi.fn(),
    next: vi.fn(),
    prev: vi.fn(),
    seek: vi.fn(),
    setVolume: vi.fn(),
    playAt: vi.fn(),
    selectPlaylist: vi.fn(async () => {}),
    newPlaylist: vi.fn(async () => "n"),
    removeItems: vi.fn(async () => {}),
    moveItem: vi.fn(async () => {}),
    sortItems: vi.fn(async () => {}),
    setTrackLoop: vi.fn(async () => {}),
    deletePlaylist: vi.fn(async () => {}),
    clearPlaylist: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
    waitForItems: vi.fn(async () => true),
    ensureDefault: vi.fn(async () => null),
    clearById: vi.fn(async () => {}),
    playIn: vi.fn(),
    playingPlaylist: null,
    ...over,
  };
}

type Spies = {
  onClearShown: ReturnType<typeof vi.fn>;
  onNewPlaylist: ReturnType<typeof vi.fn>;
  onAddFiles: ReturnType<typeof vi.fn>;
  onAddFolder: ReturnType<typeof vi.fn>;
  onLoadPlaylist: ReturnType<typeof vi.fn>;
  onToast: ReturnType<typeof vi.fn>;
  anchor: { current: number };
  verdictFor: ReturnType<typeof vi.fn>;
};
const makeSpies = (): Spies => ({
  onClearShown: vi.fn(),
  onNewPlaylist: vi.fn(),
  onAddFiles: vi.fn(),
  onAddFolder: vi.fn(),
  onLoadPlaylist: vi.fn(),
  onToast: vi.fn(),
  anchor: { current: -1 },
  verdictFor: vi.fn(() => null),
});

function Host({ p, sp, backend = "native", selIsDefault = false, toast = "" }: { p: PlayerBackend; sp: Spies; backend?: "foobar" | "native"; selIsDefault?: boolean; toast?: string }) {
  const [sel, setSel] = useState<Set<number>>(new Set());
  const listRef = useRef<HTMLOListElement>(null);
  return (
    <PlaylistPanel
      p={p}
      backend={backend}
      showList
      selIsDefault={selIsDefault}
      toast={toast}
      listRef={listRef}
      sel={sel}
      setSel={setSel}
      anchor={sp.anchor}
      verdictFor={sp.verdictFor as never}
      onClearShown={sp.onClearShown as () => void}
      onNewPlaylist={sp.onNewPlaylist as () => void}
      onAddFiles={sp.onAddFiles as () => void}
      onAddFolder={sp.onAddFolder as () => void}
      onLoadPlaylist={sp.onLoadPlaylist as () => void}
      onToast={sp.onToast as (m: string) => void}
    />
  );
}

const lis = () => [...document.querySelectorAll(".list > li")] as HTMLElement[];
const titles = () => lis().map((li) => li.querySelector(".t")?.childNodes[0]?.textContent);
const rowBtn = (i: number) => lis()[i].querySelector("button.row") as HTMLElement;
const selFlags = () => lis().map((li) => li.getAttribute("data-sel"));
const ROW_H = 40;
function layoutRows() {
  lis().forEach((li, i) => {
    li.getBoundingClientRect = () =>
      ({ top: i * ROW_H, bottom: i * ROW_H + ROW_H, height: ROW_H, left: 0, right: 200, width: 200, x: 0, y: i * ROW_H, toJSON() {} }) as DOMRect;
  });
}
const list = () => document.querySelector(".list") as HTMLElement;

beforeEach(() => vi.useRealTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("PlaylistPanel — header and now-playing card", () => {
  it.each([
    ["playing", "Now playing"],
    ["paused", "Paused"],
    ["stopped", "Stopped"],
  ] as const)("shows '%s' state as '%s'", (state, label) => {
    render(<Host p={makePlayer({ state })} sp={makeSpies()} />);
    expect(document.querySelector(".kicker")?.textContent).toBe(label);
  });

  it("shows the track title, and artist — album when known", () => {
    render(<Host p={makePlayer({ track: trk("Song", { artist: "Band", album: "LP" }) })} sp={makeSpies()} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Song");
    expect(document.querySelector(".artist")?.textContent).toBe("Band — LP");
  });

  it("shows only the album when there is no artist, and no line when both are empty", () => {
    const { rerender } = render(<Host p={makePlayer({ track: trk("S", { album: "LP" }) })} sp={makeSpies()} />);
    expect(document.querySelector(".artist")?.textContent).toBe("LP");
    rerender(<Host p={makePlayer({ track: trk("S") })} sp={makeSpies()} />);
    expect(document.querySelector(".artist")).toBeNull();
  });

  it("says 'Nothing playing' when connected without a track", () => {
    render(<Host p={makePlayer()} sp={makeSpies()} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Nothing playing");
  });

  it("shows the engine-starting text while the native backend is not connected", () => {
    render(<Host p={makePlayer({ connected: false })} sp={makeSpies()} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(S.engineStarting);
  });

  it("shows the foobar2000 starting text while the foobar backend is not connected", () => {
    render(<Host backend="foobar" p={makePlayer({ connected: false })} sp={makeSpies()} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Starting foobar2000…");
  });

  it("the seek slider is disabled without a duration and seeks proportionally with one", () => {
    const { rerender } = render(<Host p={makePlayer()} sp={makeSpies()} />);
    const seek = () => screen.getByRole("slider", { name: "Position in track" }) as HTMLInputElement;
    expect(seek().disabled).toBe(true);
    const p = makePlayer({ duration: 200, position: 50 });
    rerender(<Host p={p} sp={makeSpies()} />);
    expect(seek().disabled).toBe(false);
    expect(seek().value).toBe("250");
    fireEvent.change(seek(), { target: { value: "500" } });
    expect(p.seek).toHaveBeenCalledWith(100);
  });

  it("renders the toast text in a status region", () => {
    render(<Host p={makePlayer()} sp={makeSpies()} toast="Added 2 item(s) to Mixtape" />);
    expect(screen.getByRole("status").textContent).toBe("Added 2 item(s) to Mixtape");
  });
});

describe("PlaylistPanel — playlist picker, new / delete / clear", () => {
  it("lists playlists as 'Title · count' and selects the chosen one", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    fireEvent.click(document.querySelector(".plhead .dd-btn")!);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Mixtape · 3", "Default Playlist · 0"]);
    fireEvent.click(screen.getByRole("option", { name: "Default Playlist · 0" }));
    expect(p.selectPlaylist).toHaveBeenCalledWith("def");
  });

  it("the ＋ button asks for a new playlist", () => {
    const sp = makeSpies();
    render(<Host p={makePlayer()} sp={sp} />);
    fireEvent.click(screen.getByRole("button", { name: "New playlist" }));
    expect(sp.onNewPlaylist).toHaveBeenCalledTimes(1);
  });

  it("the delete button needs a second click ('Sure?') and then deletes the selected playlist and toasts", async () => {
    const p = makePlayer();
    const sp = makeSpies();
    render(<Host p={p} sp={sp} />);
    const del = screen.getByRole("button", { name: "Delete this playlist" });
    fireEvent.click(del);
    expect(del.textContent).toBe("Sure?");
    expect(p.deletePlaylist).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(del); });
    expect(p.deletePlaylist).toHaveBeenCalledWith("mix");
    expect(sp.onToast).toHaveBeenCalledWith("Deleted Mixtape");
    expect(del.textContent).toBe("🗑");
  });

  it("the delete confirmation expires after 3 seconds", () => {
    vi.useFakeTimers();
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    const del = screen.getByRole("button", { name: "Delete this playlist" });
    fireEvent.click(del);
    expect(del.textContent).toBe("Sure?");
    act(() => { vi.advanceTimersByTime(3100); });
    expect(del.textContent).toBe("🗑");
    fireEvent.click(del); // back to the first click: still only arms
    expect(p.deletePlaylist).not.toHaveBeenCalled();
  });

  it("toasts the reason when deleting fails", async () => {
    const p = makePlayer({ deletePlaylist: vi.fn(async () => { throw new Error("in use"); }) });
    const sp = makeSpies();
    render(<Host p={p} sp={sp} />);
    const del = screen.getByRole("button", { name: "Delete this playlist" });
    fireEvent.click(del);
    await act(async () => { fireEvent.click(del); });
    expect(sp.onToast).toHaveBeenCalledWith("Cannot delete: Error: in use");
  });

  it("the Default Playlist cannot be deleted (button disabled, explanatory title)", () => {
    render(<Host p={makePlayer({ selected: "def" })} sp={makeSpies()} selIsDefault />);
    const del = screen.getByRole("button", { name: "Delete this playlist" }) as HTMLButtonElement;
    expect(del.disabled).toBe(true);
    expect(del.title).toBe("The Default Playlist cannot be deleted");
  });

  it("no delete button when the backend cannot delete playlists", () => {
    render(<Host p={makePlayer({ deletePlaylist: undefined })} sp={makeSpies()} />);
    expect(screen.queryByRole("button", { name: "Delete this playlist" })).toBeNull();
  });

  it("delete is disabled with no selected playlist", () => {
    render(<Host p={makePlayer({ selected: null })} sp={makeSpies()} />);
    expect((screen.getByRole("button", { name: "Delete this playlist" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("Clear needs a second click, then calls onClearShown once", () => {
    const sp = makeSpies();
    render(<Host p={makePlayer()} sp={sp} />);
    const clear = screen.getByRole("button", { name: "Clear" });
    fireEvent.click(clear);
    expect(clear.textContent).toBe("Sure?");
    expect(sp.onClearShown).not.toHaveBeenCalled();
    fireEvent.click(clear);
    expect(sp.onClearShown).toHaveBeenCalledTimes(1);
    expect(clear.textContent).toBe("Clear");
  });

  it("the Clear confirmation expires after 3 seconds without clearing", () => {
    vi.useFakeTimers();
    const sp = makeSpies();
    render(<Host p={makePlayer()} sp={sp} />);
    const clear = screen.getByRole("button", { name: "Clear" });
    fireEvent.click(clear);
    act(() => { vi.advanceTimersByTime(3100); });
    expect(clear.textContent).toBe("Clear");
    expect(sp.onClearShown).not.toHaveBeenCalled();
  });

  it("Clear is disabled for an empty playlist", () => {
    render(<Host p={makePlayer({ list: [] })} sp={makeSpies()} />);
    expect((screen.getByRole("button", { name: "Clear" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("switching playlist cancels a pending Clear confirmation", () => {
    const sp = makeSpies();
    render(<Host p={makePlayer()} sp={sp} />);
    const clear = screen.getByRole("button", { name: "Clear" });
    fireEvent.click(clear);
    fireEvent.click(document.querySelector(".plhead .dd-btn")!);
    fireEvent.click(screen.getByRole("option", { name: "Default Playlist · 0" }));
    expect(clear.textContent).toBe("Clear");
  });
});

describe("PlaylistPanel — empty state", () => {
  it("shows the drop hint and the three starter actions, each wired to its callback", () => {
    const sp = makeSpies();
    render(<Host p={makePlayer({ list: [] })} sp={sp} />);
    expect(screen.getByText("Drop music files or folders here")).toBeTruthy();
    expect(document.querySelector(".list")).toBeNull();
    expect(screen.queryByLabelText("Search tracks")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add files…" }));
    fireEvent.click(screen.getByRole("button", { name: "Add folder…" }));
    fireEvent.click(screen.getByRole("button", { name: "Open playlist…" }));
    expect(sp.onAddFiles).toHaveBeenCalledTimes(1);
    expect(sp.onAddFolder).toHaveBeenCalledTimes(1);
    expect(sp.onLoadPlaylist).toHaveBeenCalledTimes(1);
  });
});

describe("PlaylistPanel — search and sort", () => {
  it("filters rows as you type, keeps the real index for play, and 'Clear search' restores all", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    fireEvent.change(screen.getByLabelText("Search tracks"), { target: { value: "max" } }); // artist of Charlie
    expect(titles()).toEqual(["Charlie"]);
    expect(lis()[0].querySelector(".n")?.textContent).toBe("03"); // original number preserved
    fireEvent.doubleClick(rowBtn(0));
    expect(p.playAt).toHaveBeenCalledWith(2);
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(titles()).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("shows a no-match message with a working Clear search button", () => {
    render(<Host p={makePlayer()} sp={makeSpies()} />);
    fireEvent.change(screen.getByLabelText("Search tracks"), { target: { value: "  zzz  " } });
    expect(document.querySelector(".list")).toBeNull();
    expect(screen.getByText("No tracks match “zzz”")).toBeTruthy();
    // two "Clear search" buttons exist (the × in the box and this one); use the text one
    const btn = document.querySelector(".plnomatch button") as HTMLElement;
    fireEvent.click(btn);
    expect(titles()).toEqual(["Alpha", "Bravo", "Charlie"]);
    expect((screen.getByLabelText("Search tracks") as HTMLInputElement).value).toBe("");
  });

  it("clears the search when the selected playlist changes", () => {
    const p = makePlayer();
    const sp = makeSpies();
    const { rerender } = render(<Host p={p} sp={sp} />);
    fireEvent.change(screen.getByLabelText("Search tracks"), { target: { value: "alpha" } });
    expect(titles()).toEqual(["Alpha"]);
    rerender(<Host p={{ ...p, selected: "def" }} sp={sp} />);
    expect(titles()).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("offers sorting only for lists of 2+ tracks on a backend that can sort", () => {
    const { rerender } = render(<Host p={makePlayer({ list: [trk("only")] })} sp={makeSpies()} />);
    expect(screen.queryByRole("button", { name: /^Sort playlist/ })).toBeNull();
    rerender(<Host p={makePlayer({ sortItems: undefined })} sp={makeSpies()} />);
    expect(screen.queryByRole("button", { name: /^Sort playlist/ })).toBeNull();
    rerender(<Host p={makePlayer()} sp={makeSpies()} />);
    expect(screen.getByRole("button", { name: "Sort playlist: Sort…" })).toBeTruthy();
  });

  it("picking a sort sends the computed permutation and shows the chosen label", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    fireEvent.click(screen.getByRole("button", { name: /^Sort playlist/ }));
    fireEvent.click(screen.getByRole("option", { name: "Artist · A–Z" }));
    // artists: Alpha=Zed, Bravo=Amy, Charlie=Max -> Bravo, Charlie, Alpha
    expect(p.sortItems).toHaveBeenCalledWith([1, 2, 0]);
    expect(screen.getByRole("button", { name: "Sort playlist: Artist · A–Z" })).toBeTruthy();
  });

  it("sorting keeps the selected rows (and the anchor) on the same tracks", () => {
    const p = makePlayer();
    const sp = makeSpies();
    render(<Host p={p} sp={sp} />);
    fireEvent.click(rowBtn(0)); // select Alpha (index 0), anchor 0
    expect(sp.anchor.current).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: /^Sort playlist/ }));
    fireEvent.click(screen.getByRole("option", { name: "Artist · A–Z" }));
    // Alpha moves from old index 0 to new index 2
    expect(selFlags()).toEqual(["false", "false", "true"]);
    expect(sp.anchor.current).toBe(2);
  });

  it("choosing 'Sort…' (custom) does not reorder anything", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    fireEvent.click(screen.getByRole("button", { name: /^Sort playlist/ }));
    fireEvent.click(screen.getByRole("option", { name: "Title · Z–A" }));
    expect(p.sortItems).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /^Sort playlist/ }));
    fireEvent.click(screen.getByRole("option", { name: "Sort…" }));
    expect(p.sortItems).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Sort playlist: Sort…" })).toBeTruthy();
  });
});

describe("PlaylistPanel — rows, selection and keyboard", () => {
  it("marks the playing row", () => {
    render(<Host p={makePlayer({ current: 1 })} sp={makeSpies()} />);
    expect(lis().map((li) => li.getAttribute("data-current"))).toEqual(["false", "true", "false"]);
  });

  it("click selects one row; Ctrl and Meta click toggle rows", () => {
    render(<Host p={makePlayer()} sp={makeSpies()} />);
    fireEvent.click(rowBtn(0));
    expect(selFlags()).toEqual(["true", "false", "false"]);
    fireEvent.click(rowBtn(2), { ctrlKey: true });
    expect(selFlags()).toEqual(["true", "false", "true"]);
    fireEvent.click(rowBtn(0), { metaKey: true }); // toggle off
    expect(selFlags()).toEqual(["false", "false", "true"]);
  });

  it("Shift-click selects the range from the anchor; Ctrl+Shift adds the range to the existing selection", () => {
    render(<Host p={makePlayer({ list: [trk("a"), trk("b"), trk("c"), trk("d")] })} sp={makeSpies()} />);
    fireEvent.click(rowBtn(0));
    fireEvent.click(rowBtn(2), { shiftKey: true });
    expect(selFlags()).toEqual(["true", "true", "true", "false"]);
    fireEvent.click(rowBtn(3)); // single again, anchor 3
    fireEvent.click(rowBtn(1), { ctrlKey: true }); // keep 3, add 1, anchor 1
    fireEvent.click(rowBtn(2), { shiftKey: true, ctrlKey: true });
    expect(selFlags()).toEqual(["false", "true", "true", "true"]);
  });

  it("Shift-click with no anchor selects just that row's range from itself", () => {
    render(<Host p={makePlayer()} sp={makeSpies()} />);
    fireEvent.click(rowBtn(1), { shiftKey: true });
    expect(selFlags()).toEqual(["false", "true", "false"]);
  });

  it("double-click plays the row and selects only it; Enter plays too", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    fireEvent.doubleClick(rowBtn(1));
    expect(p.playAt).toHaveBeenCalledWith(1);
    expect(selFlags()).toEqual(["false", "true", "false"]);
    fireEvent.keyDown(rowBtn(2), { key: "Enter" });
    expect(p.playAt).toHaveBeenLastCalledWith(2);
    fireEvent.keyDown(rowBtn(0), { key: "x" });
    expect(p.playAt).toHaveBeenCalledTimes(2);
  });

  it("Delete removes the selected rows in ascending order and clears the selection", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    fireEvent.click(rowBtn(2));
    fireEvent.click(rowBtn(0), { ctrlKey: true });
    fireEvent.keyDown(list(), { key: "Delete" });
    expect(p.removeItems).toHaveBeenCalledWith([0, 2]);
    expect(selFlags()).toEqual(["false", "false", "false"]);
  });

  it("Delete with nothing selected does nothing", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    fireEvent.keyDown(list(), { key: "Delete" });
    expect(p.removeItems).not.toHaveBeenCalled();
  });

  it("Ctrl+A selects every row (upper and lower case key); plain 'a' does not", () => {
    render(<Host p={makePlayer()} sp={makeSpies()} />);
    fireEvent.keyDown(list(), { key: "a" });
    expect(selFlags()).toEqual(["false", "false", "false"]);
    fireEvent.keyDown(list(), { key: "a", ctrlKey: true });
    expect(selFlags()).toEqual(["true", "true", "true"]);
    fireEvent.click(rowBtn(1));
    fireEvent.keyDown(list(), { key: "A", ctrlKey: true });
    expect(selFlags()).toEqual(["true", "true", "true"]);
  });

  it("Ctrl+A while searching selects only the visible rows (by their real index)", () => {
    render(<Host p={makePlayer()} sp={makeSpies()} />);
    fireEvent.change(screen.getByLabelText("Search tracks"), { target: { value: "a" } }); // Alpha, Bravo(Amy), Charlie
    fireEvent.change(screen.getByLabelText("Search tracks"), { target: { value: "bravo" } });
    fireEvent.keyDown(list(), { key: "a", ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(selFlags()).toEqual(["false", "true", "false"]);
  });

  it("the row × removes just that track and clears the selection", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    fireEvent.click(rowBtn(0));
    fireEvent.click(screen.getByRole("button", { name: "Remove Bravo from playlist" }));
    expect(p.removeItems).toHaveBeenCalledWith([1]);
    expect(selFlags()).toEqual(["false", "false", "false"]);
  });

  it("formats the track length, and leaves it blank when unknown", () => {
    render(<Host p={makePlayer({ list: [trk("a", { length: 125 }), trk("b", { length: 0 })] })} sp={makeSpies()} />);
    expect(lis().map((li) => li.querySelector(".d")?.textContent)).toEqual(["2:05", ""]);
  });

  it("shows artist — album under the title", () => {
    render(<Host p={makePlayer({ list: [trk("a", { artist: "Ar", album: "Al" })] })} sp={makeSpies()} />);
    expect(lis()[0].querySelector("em")?.textContent).toBe("Ar — Al");
  });

  it("shows a quality pill from verdictFor, looked up by path (falling back to key)", () => {
    const sp = makeSpies();
    sp.verdictFor.mockImplementation((k: string) => (k === "C:/a.flac" ? { verdict: "genuine", reason: "Full band" } : null));
    render(<Host p={makePlayer({ list: [trk("a", { path: "C:/a.flac" }), trk("b")] })} sp={sp} />);
    const pill = lis()[0].querySelector(".row-verdict") as HTMLElement;
    expect(pill.textContent).toBe("Lossless");
    expect(pill.title).toBe("Full band");
    expect(lis()[1].querySelector(".row-verdict")).toBeNull();
    expect(sp.verdictFor).toHaveBeenCalledWith("C:/a.flac");
    expect(sp.verdictFor).toHaveBeenCalledWith("b"); // no path -> key
  });
});

describe("PlaylistPanel — loop count", () => {
  it("editing a row's loop count calls setTrackLoop with the real index and the clamped value", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    const input = screen.getByLabelText("Loop count for Bravo") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "4" } });
    fireEvent.blur(input);
    expect(p.setTrackLoop).toHaveBeenCalledWith(1, 4);
  });

  it("shows the active pass instead of '×' on the playing, looping row", () => {
    const p = makePlayer({
      current: 1,
      list: [trk("a"), trk("b", { loopCount: 3 }), trk("c")],
      loopPass: { index: 1, pass: 2, total: 3 },
    });
    render(<Host p={p} sp={makeSpies()} />);
    expect(within(lis()[1]).getByLabelText("Loop pass 2/3").textContent).toBe("2/3");
    expect(lis()[0].querySelector(".row-loop-pass")).toBeNull();
    expect(lis()[0].querySelector(".row-loop-unit")).not.toBeNull();
  });

  it("has no loop control when the backend cannot loop tracks", () => {
    render(<Host p={makePlayer({ setTrackLoop: undefined })} sp={makeSpies()} />);
    expect(screen.queryByLabelText("Loop count for Alpha")).toBeNull();
  });
});

describe("PlaylistPanel — drag to reorder", () => {
  it("dragging a row up moves it: moveItem(from, to), selects the destination and resets the sort", () => {
    const p = makePlayer();
    const sp = makeSpies();
    render(<Host p={p} sp={sp} />);
    layoutRows();
    // sort first so we can prove a manual move falls back to "custom"
    fireEvent.click(screen.getByRole("button", { name: /^Sort playlist/ }));
    fireEvent.click(screen.getByRole("option", { name: "Title · A–Z" }));
    expect(screen.getByRole("button", { name: "Sort playlist: Title · A–Z" })).toBeTruthy();

    fireEvent.pointerDown(lis()[2], { button: 0, clientY: 2 * ROW_H + 5, pointerId: 3 });
    fireEvent.pointerMove(list(), { clientY: 5, pointerId: 3 });
    expect(list().className).toContain("dragging");
    expect(lis()[2].getAttribute("data-drag")).toBe("true");
    expect(lis()[0].getAttribute("data-over")).toBe("above");
    fireEvent.pointerUp(list());
    expect(p.moveItem).toHaveBeenCalledWith(2, 0);
    expect(selFlags()).toEqual(["true", "false", "false"]);
    expect(sp.anchor.current).toBe(0);
    expect(list().className).not.toContain("dragging");
    expect(screen.getByRole("button", { name: "Sort playlist: Sort…" })).toBeTruthy();
  });

  it("dragging a row down lands just before the row under the pointer", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    layoutRows();
    fireEvent.pointerDown(lis()[0], { button: 0, clientY: 5, pointerId: 1 });
    fireEvent.pointerMove(list(), { clientY: 70, pointerId: 1 }); // over row 1's lower half -> insert before row 2
    expect(lis()[1].getAttribute("data-over")).toBe("below");
    fireEvent.pointerUp(list());
    expect(p.moveItem).toHaveBeenCalledWith(0, 1);
  });

  it("a tiny pointer movement (< 6px) is a click, not a drag", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    layoutRows();
    fireEvent.pointerDown(lis()[1], { button: 0, clientY: 50, pointerId: 1 });
    fireEvent.pointerMove(list(), { clientY: 53, pointerId: 1 });
    expect(list().className).not.toContain("dragging");
    fireEvent.pointerUp(list());
    expect(p.moveItem).not.toHaveBeenCalled();
  });

  it("dropping where it started does not call moveItem", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    layoutRows();
    fireEvent.pointerDown(lis()[1], { button: 0, clientY: 45, pointerId: 1 });
    fireEvent.pointerMove(list(), { clientY: 55, pointerId: 1 }); // still row 1
    fireEvent.pointerUp(list());
    expect(p.moveItem).not.toHaveBeenCalled();
  });

  it("the click that ends a drag does not change the selection", () => {
    render(<Host p={makePlayer()} sp={makeSpies()} />);
    layoutRows();
    fireEvent.pointerDown(lis()[2], { button: 0, clientY: 85, pointerId: 1 });
    fireEvent.pointerMove(list(), { clientY: 5, pointerId: 1 });
    fireEvent.pointerUp(list());
    fireEvent.click(rowBtn(2)); // browser fires click right after pointerup
    expect(selFlags()).toEqual(["true", "false", "false"]); // still the drop target, not row 2
  });

  it("pointer cancel abandons the drag", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    layoutRows();
    fireEvent.pointerDown(lis()[2], { button: 0, clientY: 85, pointerId: 1 });
    fireEvent.pointerMove(list(), { clientY: 5, pointerId: 1 });
    expect(list().className).toContain("dragging");
    fireEvent.pointerCancel(list());
    expect(list().className).not.toContain("dragging");
    fireEvent.pointerUp(list());
    expect(p.moveItem).not.toHaveBeenCalled();
  });

  it("no drag from the right mouse button, the remove button or the loop box", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    layoutRows();
    fireEvent.pointerDown(lis()[2], { button: 2, clientY: 85, pointerId: 1 });
    fireEvent.pointerMove(list(), { clientY: 5, pointerId: 1 });
    expect(list().className).not.toContain("dragging");
    fireEvent.pointerDown(lis()[2].querySelector(".rm")!, { button: 0, clientY: 85, pointerId: 1 });
    fireEvent.pointerMove(list(), { clientY: 5, pointerId: 1 });
    expect(list().className).not.toContain("dragging");
    fireEvent.pointerDown(lis()[2].querySelector(".row-loop-in")!, { button: 0, clientY: 85, pointerId: 1 });
    fireEvent.pointerMove(list(), { clientY: 5, pointerId: 1 });
    expect(list().className).not.toContain("dragging");
    expect(p.moveItem).not.toHaveBeenCalled();
  });

  it("no drag while a search filter is active (indices would not match)", () => {
    const p = makePlayer();
    render(<Host p={p} sp={makeSpies()} />);
    fireEvent.change(screen.getByLabelText("Search tracks"), { target: { value: "a" } });
    layoutRows();
    fireEvent.pointerDown(lis()[1], { button: 0, clientY: 45, pointerId: 1 });
    fireEvent.pointerMove(list(), { clientY: 0, pointerId: 1 });
    expect(list().className).not.toContain("dragging");
    fireEvent.pointerUp(list());
    expect(p.moveItem).not.toHaveBeenCalled();
  });

  it("no drag when the backend cannot move items", () => {
    render(<Host p={makePlayer({ moveItem: undefined })} sp={makeSpies()} />);
    layoutRows();
    fireEvent.pointerDown(lis()[2], { button: 0, clientY: 85, pointerId: 1 });
    fireEvent.pointerMove(list(), { clientY: 5, pointerId: 1 });
    expect(list().className).not.toContain("dragging");
  });
});
