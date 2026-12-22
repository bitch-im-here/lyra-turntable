// Task 6 (silver-ui-001): Soulseek Settings tab (account dialog, ports/shares/downloads,
// Apply/Cancel + unsaved), plus SoulseekPanel / SlskSearch handlers the existing
// soulseek*.test.tsx files do not reach. Mock SlskIo only: no network, no slskd.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";

import { SlskSettings } from "../../../src/features/soulseek/SlskSettings";
import { SoulseekPanel } from "../../../src/features/soulseek/SoulseekPanel";
import type { SlskIo, SoulseekStatus, SearchUpdate, Transfer } from "../../../src/features/soulseek/types";

const ON: SoulseekStatus = {
  enabled: true, running: true, slskdVersion: "0.26.2", serverState: "Connected, LoggedIn",
  hasCredentials: true, username: "hoai_listens", downloadsDir: "C:\\Lyra\\dl", pid: 1,
};

function mkIo(over: Partial<SlskIo> = {}) {
  const listeners = new Map<string, Array<(p: unknown) => void>>();
  const emit = (ch: string, payload: unknown) => act(() => { (listeners.get(ch) ?? []).forEach((cb) => cb(payload)); });
  const io: SlskIo = {
    status: vi.fn(async () => ON),
    enable: vi.fn(async () => ON),
    disable: vi.fn(async () => undefined),
    setCredentials: vi.fn(async () => undefined),
    search: vi.fn(async () => "s1"),
    setSearchFilters: vi.fn(async () => undefined),
    download: vi.fn(async () => ["t"]),
    cancel: vi.fn(async () => undefined),
    clearFinished: vi.fn(async () => 0),
    listen: vi.fn(async <T,>(ch: string, cb: (p: T) => void) => {
      const arr = listeners.get(ch) ?? [];
      arr.push(cb as (p: unknown) => void);
      listeners.set(ch, arr);
      return () => listeners.set(ch, (listeners.get(ch) ?? []).filter((x) => x !== (cb as unknown)));
    }),
    pickFolder: vi.fn(async () => "D:\\Picked"),
    libraryRoots: vi.fn(async () => ["C:\\Music\\A", "D:\\Hi-Res"]),
    ...over,
  };
  return { io, emit, listeners };
}

type SettingsProps = React.ComponentProps<typeof SlskSettings>;
function renderSettings(over: Partial<SettingsProps> = {}, ioOver: Partial<SlskIo> = {}) {
  const h = mkIo(ioOver);
  const props: SettingsProps = {
    io: h.io, status: ON, busy: false,
    onEnable: vi.fn(), onDisable: vi.fn(), onApplied: vi.fn(), onDirty: vi.fn(), onToast: vi.fn(), onOpenFolder: vi.fn(),
    ...over,
  };
  const view = render(<SlskSettings {...props} />);
  return { ...h, props, ...view };
}

afterEach(async () => {
  await act(async () => {}); // let the mount-time libraryRoots promise settle inside act
  cleanup();
});

describe("SlskSettings — engine toggle and account row", () => {
  it("the plugin switch turns the engine off when on, and on when off; disabled while busy", async () => {
    const a = renderSettings();
    fireEvent.click(screen.getByRole("switch", { name: "Soulseek plugin" }));
    expect(a.props.onDisable).toHaveBeenCalledTimes(1);
    expect(a.props.onEnable).not.toHaveBeenCalled();
    expect(screen.getByText(/Running/).textContent).toContain("slskd 0.26.2");
    cleanup();

    const b = renderSettings({ status: { ...ON, enabled: false, running: false } });
    fireEvent.click(screen.getByRole("switch", { name: "Soulseek plugin" }));
    expect(b.props.onEnable).toHaveBeenCalledWith();
    expect(screen.getByText("Stopped")).toBeTruthy();
    cleanup();

    renderSettings({ busy: true });
    expect((screen.getByRole("switch", { name: "Soulseek plugin" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    [{ ...ON }, /hoai_listens/, "Connected"],
    [{ ...ON, serverState: "Connected" }, /hoai_listens/, "Signed in to slskd; not logged in to Soulseek yet."],
    [{ ...ON, running: false, serverState: null }, /hoai_listens/, "Saved · turn the plugin on to connect"],
  ])("account row for %j shows the user and state", (status, user, state) => {
    renderSettings({ status: status as SoulseekStatus });
    const row = document.querySelector(".slsk-ro-field")!;
    expect(row.textContent).toMatch(user);
    expect(row.textContent).toContain(state);
  });

  it("with no stored credentials the account row shows a dash, never a name", () => {
    renderSettings({ status: { ...ON, hasCredentials: false, username: null } });
    expect(document.querySelector(".slsk-ro-field")!.textContent).toBe("—");
  });
});

describe("SlskSettings — account dialog", () => {
  const open = () => fireEvent.click(screen.getByRole("button", { name: "Change…" }));

  it("Save is disabled without a username; saving trims the username, sends the password and restarts", async () => {
    const h = renderSettings();
    open();
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Soulseek username"), { target: { value: "   " } });
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Soulseek username"), { target: { value: "  new_user " } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "s3cret!" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(h.io.setCredentials).toHaveBeenCalledWith("new_user", "s3cret!"));
    await waitFor(() => expect(h.props.onApplied).toHaveBeenCalledTimes(1));
    expect(h.props.onToast).toHaveBeenCalledWith("Restarting…");
    expect(screen.queryByLabelText("Soulseek username")).toBeNull(); // dialog closed
  });

  it("the password is a masked field and never appears as visible text anywhere", async () => {
    renderSettings();
    open();
    const pw = screen.getByLabelText("Password") as HTMLInputElement;
    expect(pw.type).toBe("password");
    fireEvent.change(pw, { target: { value: "hunter2-secret" } });
    expect(document.body.textContent).not.toContain("hunter2-secret");
  });

  it("a failed save keeps the dialog open, does not restart, and lets the user retry", async () => {
    const setCredentials = vi.fn<SlskIo["setCredentials"]>().mockRejectedValueOnce(new Error("keyring locked")).mockResolvedValue(undefined);
    const h = renderSettings({}, { setCredentials });
    open();
    fireEvent.change(screen.getByLabelText("Soulseek username"), { target: { value: "u" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(setCredentials).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false));
    expect(h.props.onApplied).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Soulseek username")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.props.onApplied).toHaveBeenCalledTimes(1));
  });

  it("Cancel closes the dialog without saving", () => {
    const h = renderSettings();
    open();
    fireEvent.change(screen.getByLabelText("Soulseek username"), { target: { value: "u" } });
    // the dialog sits above the Apply bar, so its Cancel is the first one
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" })[0]);
    expect(screen.queryByLabelText("Soulseek username")).toBeNull();
    expect(h.io.setCredentials).not.toHaveBeenCalled();
  });
});

describe("SlskSettings — downloads, shares, ports, Apply/Cancel", () => {
  const apply = () => screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement;
  const cancel = () => screen.getAllByRole("button", { name: "Cancel" }).pop() as HTMLButtonElement;

  it("starts clean: nothing unsaved, Apply and Cancel disabled, downloads dir seeded from status", () => {
    renderSettings();
    expect(apply().disabled).toBe(true);
    expect(cancel().disabled).toBe(true);
    expect(screen.getByText("All changes saved")).toBeTruthy();
    expect((screen.getByLabelText("Downloads folder") as HTMLInputElement).value).toBe("C:\\Lyra\\dl");
  });

  it("offers library roots unchecked (default: no shares) with a read-only tag", async () => {
    renderSettings();
    const boxes = await screen.findAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    expect(boxes.every((b) => !(b as HTMLInputElement).checked)).toBe(true);
    expect(screen.getAllByText("read-only").length).toBe(2);
  });

  it("when no roots can be loaded the 'no shared folders' warning shows (libraryRoots rejects)", async () => {
    renderSettings({}, { libraryRoots: vi.fn(async () => { throw new Error("db"); }) });
    expect(await screen.findByText(/Default is no shared folders/)).toBeTruthy();
  });

  it("Apply sends one EnableConfig (ports as numbers, trimmed dir, chosen shares), restarts and goes clean", async () => {
    const h = renderSettings();
    await screen.findAllByRole("checkbox");
    fireEvent.change(screen.getByLabelText("Web port"), { target: { value: " 5031 " } });
    fireEvent.change(screen.getByLabelText("Listen port"), { target: { value: "50300" } });
    fireEvent.change(screen.getByLabelText("Downloads folder"), { target: { value: "  E:\\new dl  " } });
    fireEvent.click(screen.getAllByRole("checkbox")[1]);
    expect(screen.getByText("● Unsaved changes")).toBeTruthy();
    expect(h.props.onDirty).toHaveBeenCalledWith(true);
    expect(h.props.onEnable).not.toHaveBeenCalled(); // pending until Apply
    fireEvent.click(apply());
    expect(h.props.onEnable).toHaveBeenCalledWith({ webPort: 5031, listenPort: 50300, downloadsDir: "E:\\new dl", shares: ["D:\\Hi-Res"] });
    expect(h.props.onToast).toHaveBeenCalledWith("Restarting…");
    expect(screen.getByText("All changes saved")).toBeTruthy();
    expect(apply().disabled).toBe(true);
  });

  it("a non-numeric port is dropped (auto) instead of sending NaN", () => {
    const h = renderSettings();
    fireEvent.change(screen.getByLabelText("Web port"), { target: { value: "abc" } });
    fireEvent.click(apply());
    const cfg = (h.props.onEnable as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(cfg.webPort).toBeUndefined();
    expect(cfg.listenPort).toBeUndefined();
    expect(cfg.shares).toEqual([]);
  });

  it("Cancel reverts the draft and clears the unsaved state", () => {
    const h = renderSettings();
    fireEvent.change(screen.getByLabelText("Web port"), { target: { value: "5031" } });
    expect(cancel().disabled).toBe(false);
    fireEvent.click(cancel());
    expect((screen.getByLabelText("Web port") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("All changes saved")).toBeTruthy();
    expect(h.props.onEnable).not.toHaveBeenCalled();
    expect(h.props.onDirty).toHaveBeenLastCalledWith(false);
  });

  it("while restarting (busy) Apply is disabled and says Restarting…", () => {
    renderSettings({ busy: true });
    fireEvent.change(screen.getByLabelText("Web port"), { target: { value: "5031" } });
    const btn = screen.getByRole("button", { name: "Restarting…" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("Browse… sets the downloads folder; cancelling the picker changes nothing", async () => {
    const pickFolder = vi.fn<SlskIo["pickFolder"]>().mockResolvedValueOnce("F:\\Chosen").mockResolvedValueOnce(null);
    renderSettings({}, { pickFolder });
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect((screen.getByLabelText("Downloads folder") as HTMLInputElement).value).toBe("F:\\Chosen"));
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(pickFolder).toHaveBeenCalledTimes(2));
    expect((screen.getByLabelText("Downloads folder") as HTMLInputElement).value).toBe("F:\\Chosen");
  });

  it("'Add a folder to share' adds and selects the folder once, even if picked twice", async () => {
    const h = renderSettings({}, { pickFolder: vi.fn(async () => "G:\\Extra") });
    await screen.findAllByRole("checkbox");
    fireEvent.click(screen.getByRole("button", { name: /Add a folder to share/ }));
    await screen.findByTitle("G:\\Extra");
    fireEvent.click(screen.getByRole("button", { name: /Add a folder to share/ }));
    await waitFor(() => expect(h.io.pickFolder).toHaveBeenCalledTimes(2));
    expect(screen.getAllByTitle("G:\\Extra")).toHaveLength(1);
    expect((screen.getAllByRole("checkbox")[2] as HTMLInputElement).checked).toBe(true);
    fireEvent.click(apply());
    expect((h.props.onEnable as ReturnType<typeof vi.fn>).mock.calls[0][0].shares).toEqual(["G:\\Extra"]);
  });

  it("Open folder is wired to the current downloads dir and disabled when there is none", () => {
    const a = renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "Open folder" }));
    expect(a.props.onOpenFolder).toHaveBeenCalledWith("C:\\Lyra\\dl");
    cleanup();
    renderSettings({ status: { ...ON, downloadsDir: null } });
    expect((screen.getByRole("button", { name: "Open folder" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("clears the parent's dirty flag on unmount", () => {
    const h = renderSettings();
    h.unmount();
    expect(h.props.onDirty).toHaveBeenLastCalledWith(false);
  });
});

describe("SoulseekPanel — orchestration handlers", () => {
  beforeEach(() => vi.useRealTimers());

  it("hydrates transfers and resolved imports when slskd is running, so a finished file can be played", async () => {
    const done: Transfer = { id: "t", username: "peer", filename: "C:\\x\\a.flac", size: 1, bytesTransferred: 1, bytesRemaining: 0, percentComplete: 100, averageSpeed: 0, state: "Completed, Succeeded", direction: "Download" };
    const h = mkIo({
      transfers: vi.fn(async () => ({ transfers: [done] })),
      imports: vi.fn(async () => [{ path: "D:\\dl\\a.flac", username: "peer", filename: "C:\\x\\a.flac" }]),
    });
    const onPlayPath = vi.fn();
    render(<SoulseekPanel io={h.io} onPlayPath={onPlayPath} />);
    fireEvent.click(await screen.findByRole("tab", { name: /Downloads/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Play/ }));
    expect(onPlayPath).toHaveBeenCalledWith("D:\\dl\\a.flac");
  });

  it("an import event is forwarded to onImport", async () => {
    const h = mkIo();
    const onImport = vi.fn();
    render(<SoulseekPanel io={h.io} onImport={onImport} />);
    await waitFor(() => expect(h.io.listen).toHaveBeenCalledWith("soulseek://import", expect.any(Function)));
    h.emit("soulseek://import", { path: "D:\\dl\\b.flac", username: "peer", filename: "b.flac" });
    expect(onImport).toHaveBeenCalledWith("D:\\dl\\b.flac");
  });

  it("the header switch disables a running plugin; a failing disable raises a toast and the panel recovers", async () => {
    const disable = vi.fn<SlskIo["disable"]>().mockRejectedValueOnce(new Error("sidecar busy"));
    const h = mkIo({ disable });
    const onToast = vi.fn();
    render(<SoulseekPanel io={h.io} onToast={onToast} />);
    fireEvent.click(await screen.findByRole("switch", { name: "On" }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("Error: sidecar busy"));
    expect(screen.getByRole("tab", { name: "Search" })).toBeTruthy(); // still usable
  });

  it("the header switch turns an off plugin on via enable()", async () => {
    const off = { ...ON, enabled: false, running: false };
    const h = mkIo({ status: vi.fn(async () => off) });
    render(<SoulseekPanel io={h.io} />);
    fireEvent.click(await screen.findByRole("switch", { name: "Off" }));
    await waitFor(() => expect(h.io.enable).toHaveBeenCalledTimes(1));
    expect(h.io.enable).toHaveBeenCalledWith(undefined);
  });

  it("an enable that throws without a progress event shows the generic error with Retry", async () => {
    const h = mkIo({
      status: vi.fn(async () => ({ ...ON, hasCredentials: false, enabled: false, running: false })),
      enable: vi.fn(async () => { throw new Error("spawn failed"); }),
    });
    render(<SoulseekPanel io={h.io} />);
    fireEvent.click(await screen.findByRole("button", { name: "Enable Soulseek" }));
    expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy();
    // the enable progress listener was released
    await waitFor(() => expect(h.listeners.get("soulseek://enable")?.length ?? 0).toBe(0));
  });

  it("polls the status every 3 s so the login state follows reality", async () => {
    vi.useFakeTimers();
    try {
      const h = mkIo();
      render(<SoulseekPanel io={h.io} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const first = (h.io.status as ReturnType<typeof vi.fn>).mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect((h.io.status as ReturnType<typeof vi.fn>).mock.calls.length).toBe(first + 1);
      await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
      expect((h.io.status as ReturnType<typeof vi.fn>).mock.calls.length).toBe(first + 3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a status failure keeps the first-run setup (no crash)", async () => {
    const h = mkIo({ status: vi.fn(async () => { throw new Error("backend not up"); }) });
    render(<SoulseekPanel io={h.io} />);
    expect(await screen.findByRole("button", { name: "Enable Soulseek" })).toBeTruthy();
  });

  it("Settings tab: Open folder reveals the downloads dir and a failure is toasted; dirty is reported up", async () => {
    const openFolder = vi.fn<NonNullable<SlskIo["openFolder"]>>().mockRejectedValueOnce(new Error("no explorer"));
    const h = mkIo({ openFolder });
    const onToast = vi.fn();
    const onDirty = vi.fn();
    render(<SoulseekPanel io={h.io} onToast={onToast} onDirty={onDirty} initialTab="settings" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open folder" }));
    expect(openFolder).toHaveBeenCalledWith("C:\\Lyra\\dl");
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("Error: no explorer"));
    fireEvent.change(screen.getByLabelText("Web port"), { target: { value: "5031" } });
    await waitFor(() => expect(onDirty).toHaveBeenCalledWith(true));
    expect(screen.getByRole("heading", { name: "Settings" })).toBeTruthy();
  });

  it("Settings Apply re-enables slskd with the config; the status refreshes", async () => {
    const h = mkIo();
    render(<SoulseekPanel io={h.io} initialTab="settings" />);
    const web = await screen.findByLabelText("Web port");
    fireEvent.change(web, { target: { value: "5099" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(h.io.enable).toHaveBeenCalledWith(expect.objectContaining({ webPort: 5099, shares: [] })));
  });
});

describe("SlskSearch — handlers", () => {
  const result = (over: Partial<SearchUpdate> = {}): SearchUpdate => ({
    id: "s1", state: "Completed", isComplete: true, responseCount: 1, fileCount: 1, finished: true,
    groups: [{
      username: "peer", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 1, fileCount: 1,
      folders: [{ folder: "C:\\x\\Alb", files: [{ filename: "C:\\x\\Alb\\a.flac", name: "a.flac", format: "FLAC", size: 10, bitDepth: 16, sampleRate: 44100, length: 60 }] }],
    }],
    ...over,
  });

  it("downloading a file queues it, toasts the count and opens the Downloads tab", async () => {
    const h = mkIo();
    const onToast = vi.fn();
    render(<SoulseekPanel io={h.io} onToast={onToast} />);
    fireEvent.change(await screen.findByLabelText("Search"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(h.listeners.get("soulseek://search/s1")?.length).toBe(1));
    h.emit("soulseek://search/s1", result());
    fireEvent.click(await screen.findByRole("button", { name: /Download a\.flac/ }));
    await waitFor(() => expect(h.io.download).toHaveBeenCalledWith("peer", [{ filename: "C:\\x\\Alb\\a.flac", size: 10 }]));
    expect(onToast).toHaveBeenCalledWith("Queued 1 file(s)");
    expect(screen.getByRole("tab", { name: /Downloads/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("a failed download is toasted and the user stays on Search", async () => {
    const h = mkIo({ download: vi.fn(async () => { throw new Error("peer offline"); }) });
    const onToast = vi.fn();
    render(<SoulseekPanel io={h.io} onToast={onToast} />);
    fireEvent.change(await screen.findByLabelText("Search"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(h.listeners.get("soulseek://search/s1")?.length).toBe(1));
    h.emit("soulseek://search/s1", result());
    fireEvent.click(await screen.findByRole("button", { name: /Download a\.flac/ }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("Error: peer offline"));
    expect(screen.getByRole("tab", { name: "Search" }).getAttribute("aria-selected")).toBe("true");
  });

  it("a failing set-filters push is toasted, not thrown", async () => {
    const h = mkIo({ setSearchFilters: vi.fn(async () => { throw new Error("filter push failed"); }) });
    const onToast = vi.fn();
    render(<SoulseekPanel io={h.io} onToast={onToast} />);
    fireEvent.change(await screen.findByLabelText("Search"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(h.listeners.get("soulseek://search/s1")?.length).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "FLAC" }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("Error: filter push failed"));
  });

  it("bit-depth and sample-rate selects filter the results and push the minimums to the backend", async () => {
    const h = mkIo();
    render(<SoulseekPanel io={h.io} />);
    fireEvent.change(await screen.findByLabelText("Search"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(h.listeners.get("soulseek://search/s1")?.length).toBe(1));
    h.emit("soulseek://search/s1", result());
    await screen.findByText("a.flac");
    const bits = screen.getAllByRole("combobox").find((s) => /bit/i.test(s.getAttribute("aria-label") ?? ""))!;
    fireEvent.change(bits, { target: { value: "24" } }); // file is 16-bit → hidden
    await waitFor(() => expect(h.io.setSearchFilters).toHaveBeenCalledWith("s1", expect.objectContaining({ minBitDepth: 24 })));
    expect(screen.queryByText("a.flac")).toBeNull();
    expect(screen.getByText(/No files match these filters/)).toBeTruthy();
  });

  it("while a search is running a second submit is ignored, and live updates are coalesced then flushed", async () => {
    vi.useFakeTimers();
    try {
      const h = mkIo();
      render(<SoulseekPanel io={h.io} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      fireEvent.change(screen.getByLabelText("Search"), { target: { value: "x" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(h.io.search).toHaveBeenCalledTimes(1);
      const partial = (n: number) => result({ finished: false, isComplete: false, state: "InProgress", fileCount: n });
      h.emit("soulseek://search/s1", partial(1)); // leading edge: rendered now
      h.emit("soulseek://search/s1", partial(2)); // coalesced
      h.emit("soulseek://search/s1", partial(3));
      expect(document.querySelector(".slsk-live")!.textContent).toContain("1");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(document.querySelector(".slsk-live")!.textContent).toMatch(/3\s/);
    } finally {
      vi.useRealTimers();
    }
  });
});
