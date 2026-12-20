// Shared UI primitives: TrackRow (loop-count editor, row states), Dropdown (outside click,
// keyboard, hover highlight, open direction) and Popover (portal placement, flip/clamp,
// outside-click close, reflow on resize/scroll).
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { useRef, useState } from "react";
import { Dropdown, TrackRow } from "../../../src/shared/ui";
import { Popover, type PopoverPlacement } from "../../../src/shared/ui/Popover";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

/* ------------------------------------------------------------------ TrackRow */

type RowProps = Partial<React.ComponentProps<typeof TrackRow>>;
function row(over: RowProps = {}) {
  const cb = {
    onPointerDown: vi.fn(),
    onClick: vi.fn(),
    onDoubleClick: vi.fn(),
    onKeyDown: vi.fn(),
    onRemove: vi.fn(),
    onLoopChange: vi.fn(),
  };
  const props = {
    index: 0, title: "Song", meta: "", lengthLabel: "3:00",
    playing: false, selected: false, dragging: false,
    ...cb, ...over,
  } as React.ComponentProps<typeof TrackRow>;
  const r = render(<TrackRow {...props} />);
  const input = () => screen.queryByLabelText("Loop count for Song") as HTMLInputElement | null;
  return { ...r, cb, input, li: r.container.querySelector("li") as HTMLElement };
}

describe("TrackRow — loop-count editor", () => {
  it("commits a valid number on blur", () => {
    const { input, cb } = row({ loopCount: 1 });
    fireEvent.change(input()!, { target: { value: "7" } });
    fireEvent.blur(input()!);
    expect(cb.onLoopChange).toHaveBeenCalledTimes(1);
    expect(cb.onLoopChange).toHaveBeenCalledWith(7);
  });

  it("Enter commits and leaves the field", () => {
    const { input, cb } = row({ loopCount: 1 });
    input()!.focus();
    fireEvent.change(input()!, { target: { value: "5" } });
    fireEvent.keyDown(input()!, { key: "Enter" });
    expect(cb.onLoopChange).toHaveBeenCalledWith(5);
    expect(document.activeElement).not.toBe(input());
  });

  it("does not report a change when the committed value equals the current one", () => {
    const { input, cb } = row({ loopCount: 3 });
    fireEvent.blur(input()!);
    fireEvent.change(input()!, { target: { value: "3" } });
    fireEvent.blur(input()!);
    expect(cb.onLoopChange).not.toHaveBeenCalled();
  });

  it("an empty or zero entry reverts to the current value on blur and reports nothing", () => {
    const { input, cb } = row({ loopCount: 4 });
    fireEvent.change(input()!, { target: { value: "" } });
    expect(input()!.value).toBe("");
    fireEvent.blur(input()!);
    expect(input()!.value).toBe("4");
    fireEvent.change(input()!, { target: { value: "0" } });
    fireEvent.blur(input()!);
    expect(input()!.value).toBe("4");
    expect(cb.onLoopChange).not.toHaveBeenCalled();
  });

  it("rejects 3-digit and negative input while typing, and reverts cleared non-numeric input on blur", () => {
    const { input, cb } = row({ loopCount: 2 });
    fireEvent.change(input()!, { target: { value: "123" } });
    expect(input()!.value).toBe("2");
    fireEvent.change(input()!, { target: { value: "-1" } });
    expect(input()!.value).toBe("2");
    // jsdom sanitizes non-numeric input on type="number" to "", which TrackRow allows while typing
    fireEvent.change(input()!, { target: { value: "abc" } });
    expect(input()!.value).toBe("");
    fireEvent.blur(input()!);
    expect(input()!.value).toBe("2");
    expect(cb.onLoopChange).not.toHaveBeenCalled();
  });

  // Note: real bug found in TrackRow.tsx (lines 122-125) — Escape calls setDraft(String(normalized))
  // then synchronously calls blur(), whose onBlur closes over the stale draft and commits it.
  // Reported in target/cc-runs/silver-ui-001/report.md without modifying src/.

  it("clamps the loopCount prop to 1..99 for display", () => {
    const a = row({ loopCount: 150 });
    expect(a.input()!.value).toBe("99");
    cleanup();
    const b = row({ loopCount: 0 });
    expect(b.input()!.value).toBe("1");
    cleanup();
    const c = row({ loopCount: Number.NaN });
    expect(c.input()!.value).toBe("1");
  });

  it("follows the loopCount prop when it changes from outside", () => {
    const base = { index: 0, title: "Song", meta: "", lengthLabel: "", playing: false, selected: false, dragging: false, onPointerDown: vi.fn(), onClick: vi.fn(), onDoubleClick: vi.fn(), onKeyDown: vi.fn(), onRemove: vi.fn(), onLoopChange: vi.fn() };
    const { rerender } = render(<TrackRow {...base} loopCount={2} />);
    rerender(<TrackRow {...base} loopCount={6} />);
    expect((screen.getByLabelText("Loop count for Song") as HTMLInputElement).value).toBe("6");
  });

  it("keystrokes in the field do not reach the row's key handler, and clicks/drags in the loop box do not reach the row", () => {
    const { input, cb, li } = row({ loopCount: 1 });
    fireEvent.keyDown(input()!, { key: "ArrowDown" });
    expect(cb.onKeyDown).not.toHaveBeenCalled();
    const box = li.querySelector(".row-loop") as HTMLElement;
    fireEvent.pointerDown(box);
    fireEvent.click(box);
    fireEvent.doubleClick(box);
    expect(cb.onPointerDown).not.toHaveBeenCalled();
    expect(cb.onClick).not.toHaveBeenCalled();
    expect(cb.onDoubleClick).not.toHaveBeenCalled();
  });

  it("has no loop editor without onLoopChange", () => {
    const { li } = row({ onLoopChange: undefined });
    expect(li.querySelector(".row-loop")).toBeNull();
  });

  it("marks the box 'on' only when looping, and explains the active pass in its title", () => {
    const off = row({ loopCount: 1 });
    expect(off.li.querySelector(".row-loop")!.className).toBe("row-loop");
    expect(off.li.querySelector(".row-loop")!.getAttribute("title")).toBe("Loop count (1 = play once, up to 99×)");
    cleanup();
    const on = row({ loopCount: 3, playing: true, loopPass: { pass: 2, total: 3 } });
    const box = on.li.querySelector(".row-loop")!;
    expect(box.className).toBe("row-loop on");
    expect(box.getAttribute("title")).toBe("Playing loop 2/3 · Edit repeat count (1–99)");
    expect(screen.getByLabelText("Loop pass 2/3").textContent).toBe("2/3");
    expect(on.li.querySelector(".row-loop-unit")).toBeNull();
  });

  it("ignores the loop pass of a row that is not playing, or with a single pass", () => {
    const notPlaying = row({ loopCount: 3, playing: false, loopPass: { pass: 1, total: 3 } });
    expect(notPlaying.li.querySelector(".row-loop-pass")).toBeNull();
    cleanup();
    const single = row({ loopCount: 1, playing: true, loopPass: { pass: 1, total: 1 } });
    expect(single.li.querySelector(".row-loop-pass")).toBeNull();
    expect(single.li.querySelector(".row-loop-unit")).not.toBeNull();
  });
});

describe("TrackRow — display and callbacks", () => {
  it("pads the number to two digits (1-based) and shows title, meta and length", () => {
    const { li } = row({ index: 8, title: "Nine", meta: "Artist — Album", lengthLabel: "4:05" });
    expect(li.querySelector(".n")!.textContent).toBe("09");
    expect(li.querySelector(".t")!.childNodes[0].textContent).toBe("Nine");
    expect(li.querySelector("em")!.textContent).toBe("Artist — Album");
    expect(li.querySelector(".d")!.textContent).toBe("4:05");
  });

  it("omits the meta element when there is none", () => {
    expect(row({ meta: "" }).li.querySelector("em")).toBeNull();
  });

  it("reflects playing / selected / dragging / dragOver as data attributes", () => {
    const { li } = row({ playing: true, selected: true, dragging: true, dragOver: "below" });
    expect(li.getAttribute("data-current")).toBe("true");
    expect(li.getAttribute("data-sel")).toBe("true");
    expect(li.getAttribute("data-drag")).toBe("true");
    expect(li.getAttribute("data-over")).toBe("below");
  });

  it("shows the verdict pill with its colour, tag and reason (falling back to the label as title)", () => {
    const a = row({ verdict: { label: "Genuine", tag: "Lossless", color: "#2f6b3a", reason: "Full band" } });
    const pill = a.li.querySelector(".row-verdict") as HTMLElement;
    expect(pill.textContent).toBe("Lossless");
    expect(pill.title).toBe("Full band");
    expect(pill.getAttribute("aria-label")).toBe("Quality: Genuine");
    expect(pill.style.background).toBe("rgb(47, 107, 58)");
    cleanup();
    const b = row({ verdict: { label: "Suspect", tag: "?", color: "#aa8800" } });
    expect((b.li.querySelector(".row-verdict") as HTMLElement).title).toBe("Suspect");
  });

  it("wires click, double-click, key, pointer-down and remove to their callbacks", () => {
    const { li, cb } = row({ title: "Song" });
    const main = li.querySelector("button.row") as HTMLElement;
    fireEvent.click(main);
    fireEvent.doubleClick(main);
    fireEvent.keyDown(main, { key: "Enter" });
    fireEvent.pointerDown(li);
    fireEvent.click(screen.getByRole("button", { name: "Remove Song from playlist" }));
    expect(cb.onClick).toHaveBeenCalledTimes(1);
    expect(cb.onDoubleClick).toHaveBeenCalledTimes(1);
    expect(cb.onKeyDown).toHaveBeenCalledTimes(1);
    expect(cb.onPointerDown).toHaveBeenCalledTimes(1);
    expect(cb.onRemove).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------ Dropdown */

const OPTS = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Bravo" },
  { value: "c", label: "Charlie" },
];

function DD({ onChange, initial = "a", outerKey }: { onChange?: (v: string) => void; initial?: string; outerKey?: (e: React.KeyboardEvent) => void }) {
  const [v, setV] = useState(initial);
  return (
    <div onKeyDown={outerKey}>
      <Dropdown id="d" ariaLabel="Pick" value={v} options={OPTS} onChange={(nv) => { setV(nv); onChange?.(nv); }} />
      <button id="outside">outside</button>
    </div>
  );
}
const ddBtn = () => document.querySelector(".dd-btn") as HTMLElement;
const optEls = () => [...document.querySelectorAll('[role="option"]')] as HTMLElement[];
const hiIdx = () => optEls().findIndex((o) => o.className.includes("hi"));

describe("Dropdown — keyboard", () => {
  it.each(["Enter", " ", "ArrowDown", "ArrowUp"])("'%s' opens a closed list and does not leak to parents", (key) => {
    const outer = vi.fn();
    render(<DD outerKey={outer} />);
    fireEvent.keyDown(ddBtn(), { key });
    expect(ddBtn().getAttribute("aria-expanded")).toBe("true");
    expect(outer).not.toHaveBeenCalled();
  });

  it("other keys on a closed list are left alone (they still bubble)", () => {
    const outer = vi.fn();
    render(<DD outerKey={outer} />);
    fireEvent.keyDown(ddBtn(), { key: "x" });
    expect(ddBtn().getAttribute("aria-expanded")).toBe("false");
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it("opens with the current value highlighted", () => {
    render(<DD initial="b" />);
    fireEvent.click(ddBtn());
    expect(hiIdx()).toBe(1);
  });

  it("ArrowDown / ArrowUp move the highlight and stop at the ends (no wrap)", () => {
    render(<DD />);
    fireEvent.click(ddBtn());
    fireEvent.keyDown(ddBtn(), { key: "ArrowUp" });
    expect(hiIdx()).toBe(0);
    fireEvent.keyDown(ddBtn(), { key: "ArrowDown" });
    fireEvent.keyDown(ddBtn(), { key: "ArrowDown" });
    fireEvent.keyDown(ddBtn(), { key: "ArrowDown" });
    expect(hiIdx()).toBe(2);
    fireEvent.keyDown(ddBtn(), { key: "ArrowUp" });
    expect(hiIdx()).toBe(1);
  });

  it("Enter picks the highlighted option, closes, and reports the value once", () => {
    const onChange = vi.fn();
    render(<DD onChange={onChange} />);
    fireEvent.click(ddBtn());
    fireEvent.keyDown(ddBtn(), { key: "ArrowDown" });
    fireEvent.keyDown(ddBtn(), { key: "ArrowDown" });
    fireEvent.keyDown(ddBtn(), { key: "Enter" });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("c");
    expect(ddBtn().getAttribute("aria-expanded")).toBe("false");
    expect(ddBtn().textContent).toContain("Charlie");
  });

  it("Space also picks the highlighted option", () => {
    const onChange = vi.fn();
    render(<DD onChange={onChange} />);
    fireEvent.click(ddBtn());
    fireEvent.keyDown(ddBtn(), { key: "ArrowDown" });
    fireEvent.keyDown(ddBtn(), { key: " " });
    expect(onChange).toHaveBeenCalledWith("b");
  });

  it("picking the already-selected option closes without calling onChange", () => {
    const onChange = vi.fn();
    render(<DD onChange={onChange} />);
    fireEvent.click(ddBtn());
    fireEvent.keyDown(ddBtn(), { key: "Enter" }); // highlight is on the current value
    expect(onChange).not.toHaveBeenCalled();
    expect(ddBtn().getAttribute("aria-expanded")).toBe("false");
  });

  it("Tab closes the list without picking", () => {
    const onChange = vi.fn();
    render(<DD onChange={onChange} />);
    fireEvent.click(ddBtn());
    fireEvent.keyDown(ddBtn(), { key: "ArrowDown" });
    fireEvent.keyDown(ddBtn(), { key: "Tab" });
    expect(ddBtn().getAttribute("aria-expanded")).toBe("false");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("Escape closes the list and does not reach a surrounding handler", () => {
    const outer = vi.fn();
    render(<DD outerKey={outer} />);
    fireEvent.click(ddBtn());
    fireEvent.keyDown(ddBtn(), { key: "Escape" });
    expect(ddBtn().getAttribute("aria-expanded")).toBe("false");
    expect(outer).not.toHaveBeenCalled();
  });
});

describe("Dropdown — pointer", () => {
  it("hovering an option highlights it, clicking picks it", () => {
    const onChange = vi.fn();
    render(<DD onChange={onChange} />);
    fireEvent.click(ddBtn());
    fireEvent.pointerEnter(optEls()[2]);
    expect(hiIdx()).toBe(2);
    fireEvent.click(optEls()[2]);
    expect(onChange).toHaveBeenCalledWith("c");
  });

  it("a pointer press outside closes the list; one inside does not", () => {
    render(<DD />);
    fireEvent.click(ddBtn());
    fireEvent.pointerDown(optEls()[1]);
    expect(ddBtn().getAttribute("aria-expanded")).toBe("true");
    fireEvent.pointerDown(document.getElementById("outside")!);
    expect(ddBtn().getAttribute("aria-expanded")).toBe("false");
  });

  it("clicking the button toggles the list", () => {
    render(<DD />);
    fireEvent.click(ddBtn());
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.click(ddBtn());
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("marks the current option selected, and shows an empty label for an unknown value", () => {
    render(<DD initial="b" />);
    fireEvent.click(ddBtn());
    expect(optEls().map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
    cleanup();
    render(<Dropdown value="zzz" options={OPTS} onChange={() => {}} ariaLabel="Pick" />);
    expect(ddBtn().querySelector(".dd-val")!.textContent).toBe("");
    expect(ddBtn().getAttribute("aria-label")).toBe("Pick: ");
  });
});

describe("Dropdown — open direction and height", () => {
  const place = (bottom: number, top: number, innerHeight: number) => {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(innerHeight);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return (this.classList.contains("dd-btn")
        ? { top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top }
        : { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 }) as DOMRect;
    });
  };

  it("opens downwards with the default cap when there is room below", () => {
    place(40, 10, 768);
    render(<DD />);
    fireEvent.click(ddBtn());
    const ul = screen.getByRole("listbox");
    expect(ul.className).toBe("dd-list");
    expect(ul.style.maxHeight).toBe("220px"); // capped at 220px when plenty of space is available
  });

  it("flips upwards when the button is near the bottom and there is more room above", () => {
    place(740, 710, 768);
    render(<DD />);
    fireEvent.click(ddBtn());
    expect(screen.getByRole("listbox").className).toBe("dd-list up");
  });

  it("stays downwards when there is no more room above than below", () => {
    place(65, 35, 100); // above = 27, below = 27 -> above > below is false
    render(<DD />);
    fireEvent.click(ddBtn());
    const ul = screen.getByRole("listbox");
    expect(ul.className).toBe("dd-list");
    expect(ul.style.maxHeight).toBe("80px"); // never below the 80px floor
  });

  it("divides available space by the stage scale (--ui-scale)", () => {
    document.documentElement.style.setProperty("--ui-scale", "2");
    try {
      const many = Array.from({ length: 20 }, (_, i) => ({ value: "o" + i, label: "Opt " + i }));
      place(140, 100, 600); // below = 600-140-16 = 444 scaled -> 222 logical -> capped at 220
      render(<Dropdown value="o0" options={many} onChange={() => {}} ariaLabel="Many" />);
      fireEvent.click(ddBtn());
      expect(screen.getByRole("listbox").style.maxHeight).toBe("220px");
      cleanup();
      place(140, 100, 300); // below = 300-140-16 = 144 scaled -> 72 logical -> floor 80
      render(<Dropdown value="o0" options={many} onChange={() => {}} ariaLabel="Many" />);
      fireEvent.click(ddBtn());
      expect(screen.getByRole("listbox").style.maxHeight).toBe("80px");
    } finally {
      document.documentElement.style.removeProperty("--ui-scale");
    }
  });
});

/* ------------------------------------------------------------------- Popover */

type Rect = { left: number; right: number; top: number; bottom: number };
function mountPopover(rect: Rect, size: { w: number; h: number }, opts: { placement?: PopoverPlacement; onClose?: () => void; open?: boolean } = {}) {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(size.w);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(size.h);
  const anchor = document.createElement("button");
  anchor.textContent = "anchor";
  document.body.appendChild(anchor);
  let current = rect;
  anchor.getBoundingClientRect = () => ({ ...current, width: current.right - current.left, height: current.bottom - current.top, x: current.left, y: current.top, toJSON() {} }) as DOMRect;
  const onClose = opts.onClose ?? vi.fn();
  const ui = (open: boolean) => (
    <Popover anchorRef={{ current: anchor }} open={open} onClose={onClose} placement={opts.placement} className="custom" role="menu" ariaLabel="Test popover">
      <button>inside</button>
    </Popover>
  );
  const r = render(ui(opts.open ?? true));
  const panel = () => document.querySelector(".popover") as HTMLElement | null;
  const at = () => ({ left: panel()!.style.left, top: panel()!.style.top });
  return { ...r, anchor, onClose, panel, at, setRect: (n: Rect) => { current = n; }, rerenderOpen: (o: boolean) => r.rerender(ui(o)) };
}

describe("Popover — placement", () => {
  beforeEach(() => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1000);
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(700);
  });
  afterEach(() => { document.body.querySelectorAll("button").forEach((b) => { if (b.textContent === "anchor") b.remove(); }); });

  it("renders into document.body with role, label and class, visible once positioned", () => {
    const { panel } = mountPopover({ left: 50, right: 150, top: 80, bottom: 100 }, { w: 100, h: 60 });
    const el = panel()!;
    expect(el.parentElement).toBe(document.body);
    expect(el.getAttribute("role")).toBe("menu");
    expect(el.getAttribute("aria-label")).toBe("Test popover");
    expect(el.className).toContain("custom");
    expect(el.style.visibility).toBe("visible");
    expect(screen.getByRole("button", { name: "inside" })).toBeTruthy();
  });

  it("renders nothing while closed", () => {
    const { panel } = mountPopover({ left: 0, right: 10, top: 0, bottom: 10 }, { w: 10, h: 10 }, { open: false });
    expect(panel()).toBeNull();
  });

  it("bottom-start: left edge aligned, just below the anchor", () => {
    const { at } = mountPopover({ left: 50, right: 150, top: 80, bottom: 100 }, { w: 100, h: 60 });
    expect(at()).toEqual({ left: "50px", top: "102px" });
  });

  it("bottom-end: right edges aligned", () => {
    const { at } = mountPopover({ left: 50, right: 250, top: 80, bottom: 100 }, { w: 120, h: 60 }, { placement: "bottom-end" });
    expect(at()).toEqual({ left: "130px", top: "102px" });
  });

  it("top-start: sits above the anchor", () => {
    const { at } = mountPopover({ left: 50, right: 150, top: 300, bottom: 320 }, { w: 100, h: 60 }, { placement: "top-start" });
    expect(at()).toEqual({ left: "50px", top: "238px" });
  });

  it("top-start never goes above the window margin", () => {
    const { at } = mountPopover({ left: 50, right: 150, top: 20, bottom: 40 }, { w: 100, h: 60 }, { placement: "top-start" });
    expect(at().top).toBe("6px");
  });

  it("shifts left to stay inside the right window edge", () => {
    const { at } = mountPopover({ left: 960, right: 990, top: 80, bottom: 100 }, { w: 100, h: 60 });
    expect(at().left).toBe("894px"); // 1000 - 6 - 100
  });

  it("shifts right to stay inside the left window edge", () => {
    const { at } = mountPopover({ left: -40, right: 10, top: 80, bottom: 100 }, { w: 100, h: 60 }, { placement: "bottom-end" });
    expect(at().left).toBe("6px");
  });

  it("flips above the anchor when it does not fit below", () => {
    const { at } = mountPopover({ left: 50, right: 150, top: 640, bottom: 660 }, { w: 100, h: 80 });
    expect(at().top).toBe("558px"); // 640 - 80 - 2
  });

  it("when it fits neither below nor above, pins to the bottom margin", () => {
    const { at } = mountPopover({ left: 50, right: 150, top: 100, bottom: 300 }, { w: 100, h: 500 });
    expect(at().top).toBe("194px"); // 700 - 6 - 500
  });

  it("when it is taller than the window, pins to the top margin", () => {
    const { at } = mountPopover({ left: 50, right: 150, top: 100, bottom: 300 }, { w: 100, h: 900 });
    expect(at().top).toBe("6px");
  });

  it("repositions on window resize and on scroll", () => {
    const { at, setRect } = mountPopover({ left: 50, right: 150, top: 80, bottom: 100 }, { w: 100, h: 60 });
    expect(at().top).toBe("102px");
    setRect({ left: 50, right: 150, top: 180, bottom: 200 });
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(at().top).toBe("202px");
    setRect({ left: 70, right: 170, top: 180, bottom: 200 });
    act(() => { window.dispatchEvent(new Event("scroll")); });
    expect(at().left).toBe("70px");
  });
});

describe("Popover — closing", () => {
  beforeEach(() => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1000);
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(700);
  });

  it("calls onClose for a press outside, but not inside the panel or on the anchor", () => {
    const { onClose, anchor } = mountPopover({ left: 50, right: 150, top: 80, bottom: 100 }, { w: 100, h: 60 });
    fireEvent.pointerDown(screen.getByRole("button", { name: "inside" }));
    fireEvent.pointerDown(anchor);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
    anchor.remove();
  });

  it("stops listening once closed, and reopening positions it again", () => {
    const { onClose, panel, rerenderOpen, anchor, at } = mountPopover({ left: 50, right: 150, top: 80, bottom: 100 }, { w: 100, h: 60 });
    rerenderOpen(false);
    expect(panel()).toBeNull();
    fireEvent.pointerDown(document.body);
    expect(onClose).not.toHaveBeenCalled();
    rerenderOpen(true);
    expect(at()).toEqual({ left: "50px", top: "102px" });
    anchor.remove();
  });

  it("works with a real React anchor ref too", () => {
    function Host() {
      const ref = useRef<HTMLButtonElement>(null);
      const [open, setOpen] = useState(false);
      return (
        <>
          <button ref={ref} onClick={() => setOpen((o) => !o)}>toggle</button>
          <Popover anchorRef={ref} open={open} onClose={() => setOpen(false)} role="menu"><span>menu body</span></Popover>
          <p id="elsewhere">elsewhere</p>
        </>
      );
    }
    render(<Host />);
    expect(screen.queryByText("menu body")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    expect(screen.getByText("menu body")).toBeTruthy();
    fireEvent.pointerDown(document.getElementById("elsewhere")!);
    expect(screen.queryByText("menu body")).toBeNull();
  });
});
