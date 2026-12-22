// TitleBar — File menu (open/close, keyboard), window buttons, status + signal badge.
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within, act } from "@testing-library/react";
import { useState } from "react";
import { TitleBar, type FileMenuItem } from "../../../src/app/TitleBar";
import type { PlayerBackend } from "../../../src/entities/playback";

const player = (o: Partial<PlayerBackend> = {}) =>
  ({ connected: true, format: null, status: "Playing via Lyra", ...o }) as unknown as PlayerBackend;

type Spies = { open: () => void; save: () => void; pin: () => void; min: () => void; max: () => void; close: () => void; setMenu: (o: boolean) => void };

function Harness({
  p = player(),
  backend = "native",
  startOpen = false,
  items,
  withMax = true,
  pinned = false,
  maximized = false,
  s,
}: {
  p?: PlayerBackend;
  backend?: "native" | "foobar";
  startOpen?: boolean;
  items: FileMenuItem[];
  withMax?: boolean;
  pinned?: boolean;
  maximized?: boolean;
  s: Spies;
}) {
  const [menu, setMenu] = useState(startOpen);
  return (
    <TitleBar
      p={p}
      backend={backend}
      menu={menu}
      setMenu={(o) => { s.setMenu(o); setMenu(o); }}
      items={items}
      titleBadgeState="bitPerfect"
      titleBadgeLabel="Bit-perfect · FLAC 44.1/16"
      pinned={pinned}
      maximized={maximized}
      onTogglePin={s.pin}
      onMinimize={s.min}
      onToggleMaximize={withMax ? s.max : undefined}
      onClose={s.close}
    />
  );
}

const spies = (): Spies => ({ open: vi.fn(), save: vi.fn(), pin: vi.fn(), min: vi.fn(), max: vi.fn(), close: vi.fn(), setMenu: vi.fn() });
const mkItems = (s: Spies): FileMenuItem[] => [
  { label: "Open file…", key: "Ctrl+O", run: s.open },
  null,
  { label: "Save playlist…", run: s.save },
];

afterEach(() => cleanup());

describe("TitleBar File menu", () => {
  it("opens on click, lists items with shortcuts and separators, and focuses the first item", async () => {
    vi.useFakeTimers();
    try {
      const s = spies();
      render(<Harness items={mkItems(s)} s={s} />);
      expect(screen.queryByRole("menu")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /File/ }));
      const menu = screen.getByRole("menu", { name: "File" });
      const entries = within(menu).getAllByRole("menuitem");
      expect(entries.map((e) => e.textContent)).toEqual(["Open file…Ctrl+O", "Save playlist…"]);
      expect(within(menu).getAllByRole("separator")).toHaveLength(1);
      expect(within(menu).getByText("Ctrl+O").tagName).toBe("KBD");
      await act(async () => { vi.advanceTimersByTime(5); });
      expect(document.activeElement).toBe(entries[0]);
      expect(screen.getByRole("button", { name: /File/ }).getAttribute("aria-expanded")).toBe("true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs the clicked item exactly once and closes the menu", () => {
    const s = spies();
    render(<Harness items={mkItems(s)} s={s} startOpen />);
    fireEvent.click(screen.getByRole("menuitem", { name: /Save playlist/ }));
    expect(s.save).toHaveBeenCalledTimes(1);
    expect(s.open).not.toHaveBeenCalled();
    expect(s.setMenu).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("ArrowDown/ArrowUp on the closed File button open the menu", () => {
    const s = spies();
    render(<Harness items={mkItems(s)} s={s} />);
    const btn = screen.getByRole("button", { name: /File/ });
    fireEvent.keyDown(btn, { key: "ArrowDown" });
    expect(screen.getByRole("menu")).toBeTruthy();
    cleanup();
    render(<Harness items={mkItems(s)} s={s} />);
    fireEvent.keyDown(screen.getByRole("button", { name: /File/ }), { key: "ArrowUp" });
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("Escape on the File button closes an open menu", () => {
    const s = spies();
    render(<Harness items={mkItems(s)} s={s} startOpen />);
    fireEvent.keyDown(screen.getByRole("button", { name: /File/ }), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("arrow keys move focus with wrap-around; Home/End jump to first/last", () => {
    const s = spies();
    render(<Harness items={[...mkItems(s), { label: "Exit", run: vi.fn() }]} s={s} startOpen />);
    const menu = screen.getByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items).toHaveLength(3);

    // nothing focused yet in the menu: ArrowDown -> first, ArrowUp -> last
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(menu, { key: "ArrowDown" }); // wraps to first
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "ArrowUp" }); // wraps to last
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(menu, { key: "ArrowUp" }); // none focused: ArrowUp -> last
    expect(document.activeElement).toBe(items[2]);
  });

  it.each(["Escape", "Tab"])("%s inside the menu closes it and returns focus to the File button", (key) => {
    const s = spies();
    render(<Harness items={mkItems(s)} s={s} startOpen />);
    fireEvent.keyDown(screen.getByRole("menu"), { key });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /File/ }));
  });

  it("a pointer press outside the menu closes it", () => {
    const s = spies();
    render(<Harness items={mkItems(s)} s={s} startOpen />);
    fireEvent.pointerDown(document.body);
    expect(s.setMenu).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("clicking the title bar background closes the menu", () => {
    const s = spies();
    render(<Harness items={mkItems(s)} s={s} startOpen />);
    fireEvent.click(document.querySelector("header.titlebar")!);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("TitleBar window buttons", () => {
  it("pin, minimize, maximize and close each call their own callback once", () => {
    const s = spies();
    render(<Harness items={[]} s={s} />);
    fireEvent.click(screen.getByRole("button", { name: "Always on top" }));
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
    fireEvent.click(screen.getByRole("button", { name: "Close window" }));
    expect(s.pin).toHaveBeenCalledTimes(1);
    expect(s.min).toHaveBeenCalledTimes(1);
    expect(s.max).toHaveBeenCalledTimes(1);
    expect(s.close).toHaveBeenCalledTimes(1);
  });

  it("reflects pinned and maximized state in labels and aria-pressed", () => {
    const s = spies();
    render(<Harness items={[]} s={s} pinned maximized />);
    const pin = screen.getByRole("button", { name: "Unpin" });
    expect(pin.getAttribute("aria-pressed")).toBe("true");
    expect(pin.className).toContain("on");
    expect(screen.getByRole("button", { name: "Restore window" }).textContent).toBe("❐");
    expect(screen.queryByRole("button", { name: "Always on top" })).toBeNull();
  });

  it("renders no maximize button when no handler is supplied", () => {
    const s = spies();
    render(<Harness items={[]} s={s} withMax={false} />);
    expect(screen.queryByRole("button", { name: /Maximize|Restore/ })).toBeNull();
  });

  it("double-click on the bare title bar toggles maximize; on a button or the menu wrap it does not", () => {
    const s = spies();
    render(<Harness items={mkItems(s)} s={s} />);
    fireEvent.doubleClick(document.querySelector("header.titlebar")!);
    expect(s.max).toHaveBeenCalledTimes(1);
    fireEvent.doubleClick(screen.getByRole("button", { name: "Minimize" }));
    fireEvent.doubleClick(screen.getByRole("button", { name: /File/ }));
    expect(s.max).toHaveBeenCalledTimes(1);
  });

  it("double-click without a maximize handler does nothing and does not throw", () => {
    const s = spies();
    render(<Harness items={[]} s={s} withMax={false} />);
    expect(() => fireEvent.doubleClick(document.querySelector("header.titlebar")!)).not.toThrow();
    expect(s.max).not.toHaveBeenCalled();
  });
});

describe("TitleBar status", () => {
  it("shows the backend name and badge when connected with a format", () => {
    const s = spies();
    const { container } = render(<Harness p={player({ format: "FLAC 44.1/16" } as Partial<PlayerBackend>)} items={[]} s={s} />);
    const status = container.querySelector(".status")!;
    expect(status.textContent).toBe("Lyra");
    expect(status.className).toContain("ok");
    expect(status.getAttribute("title")).toBe("Playing via Lyra");
    const badge = container.querySelector(".ds-signal-badge")!;
    expect(badge.className).toContain("ds-signal-bitPerfect");
    expect(badge.textContent).toBe("Bit-perfect · FLAC 44.1/16");
  });

  it("names foobar2000 for the foobar backend", () => {
    const s = spies();
    const { container } = render(<Harness p={player()} backend="foobar" items={[]} s={s} />);
    expect(container.querySelector(".status")!.textContent).toBe("foobar2000");
  });

  it("shows 'waiting…' and no badge when disconnected", () => {
    const s = spies();
    const { container } = render(<Harness p={player({ connected: false, format: "FLAC" } as Partial<PlayerBackend>)} items={[]} s={s} />);
    const status = container.querySelector(".status")!;
    expect(status.textContent).toBe("waiting…");
    expect(status.className).not.toContain("ok");
    expect(container.querySelector(".ds-signal-badge")).toBeNull();
  });
});
