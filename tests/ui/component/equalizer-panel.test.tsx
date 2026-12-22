// Equalizer panel behaviour beyond the basics in equalizer.test.tsx: pointer-driven
// fader and curve-node drags, the parametric filter table, preset save/apply, the A/B
// hold, the deck status strip and the AutoEQ import failure paths. The panel is pure
// (config in, onChange out), so the "command" under test is the EqConfig handed to
// onChange — the App persists exactly that through eq_set.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useState } from "react";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { Equalizer, flatConfig, type EqConfig } from "../../../src/features/equalizer";

function Harness({
  initial,
  spy,
  importDialog,
  ...rest
}: {
  initial: EqConfig;
  spy?: (c: EqConfig) => void;
  importDialog?: () => Promise<string | null>;
  deck?: React.ReactNode;
  onCollapse?: () => void;
  statusInfo?: { title: string | null; artist: string | null; format: string | null };
  nowPlaying?: string | null;
}) {
  const [cfg, setCfg] = useState(initial);
  return (
    <Equalizer
      config={cfg}
      onChange={(c) => {
        spy?.(c);
        setCfg(c);
      }}
      importDialog={importDialog}
      {...rest}
    />
  );
}

const on = (over: Partial<EqConfig> = {}): EqConfig => ({ ...flatConfig(), enabled: true, ...over });
const peak1k = { kind: "peak" as const, freq: 1000, gainDb: 3, q: 1, enabled: true };
const lastCfg = (spy: ReturnType<typeof vi.fn>) => spy.mock.calls.at(-1)![0] as EqConfig;

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("graphic faders (pointer + keyboard)", () => {
  // The track is 100px tall at top 0: clientY 25 -> t=.25 -> +6 dB; 100 -> -12 dB.
  function stubTrack(el: HTMLElement) {
    el.getBoundingClientRect = () => ({ top: 0, height: 100, left: 0, width: 10, right: 10, bottom: 100, x: 0, y: 0, toJSON: () => ({}) });
  }

  it("pressing a fader sets the band from the pointer position and shows the dB value", () => {
    const spy = vi.fn();
    render(<Harness initial={on()} spy={spy} />);
    const fader = screen.getByRole("slider", { name: "1000 Hz" });
    stubTrack(fader);
    fireEvent.pointerDown(fader, { clientY: 25, pointerId: 1 });
    const cfg = lastCfg(spy);
    expect(cfg.graphicGainsDb[5]).toBeCloseTo(6, 5);
    expect(cfg.preset).toBe("custom");
    expect(within(fader.parentElement!).getByText("+6.0")).toBeTruthy();
    expect(fader.getAttribute("aria-valuenow")).toBe("6");
  });

  it("dragging follows pointermove, clamps to ±12 dB and stops after pointerup", () => {
    const spy = vi.fn();
    render(<Harness initial={on()} spy={spy} />);
    const fader = screen.getByRole("slider", { name: "250 Hz" });
    stubTrack(fader);
    fireEvent.pointerDown(fader, { clientY: 50, pointerId: 1 });
    expect(lastCfg(spy).graphicGainsDb[3]).toBeCloseTo(0, 5);
    fireEvent.pointerMove(window, { clientY: 500, pointerId: 1 }); // far below -> -12
    expect(lastCfg(spy).graphicGainsDb[3]).toBe(-12);
    fireEvent.pointerMove(window, { clientY: -500, pointerId: 1 }); // far above -> +12
    expect(lastCfg(spy).graphicGainsDb[3]).toBe(12);
    fireEvent.pointerUp(window, { pointerId: 1 });
    const calls = spy.mock.calls.length;
    fireEvent.pointerMove(window, { clientY: 60, pointerId: 1 });
    expect(spy.mock.calls.length).toBe(calls); // listener removed
  });

  it("ArrowDown lowers a band by 0.5 dB and the other keys do nothing", () => {
    const spy = vi.fn();
    render(<Harness initial={on()} spy={spy} />);
    const fader = screen.getByRole("slider", { name: "62 Hz" });
    fireEvent.keyDown(fader, { key: "ArrowDown" });
    expect(lastCfg(spy).graphicGainsDb[1]).toBe(-0.5);
    expect(screen.getAllByText("-0.5").length).toBe(1);
    const n = spy.mock.calls.length;
    fireEvent.keyDown(fader, { key: "Enter" });
    expect(spy.mock.calls.length).toBe(n);
  });

  it("keyboard steps never go beyond the ±12 dB limit", () => {
    const spy = vi.fn();
    render(<Harness initial={on({ graphicGainsDb: [12, 0, 0, 0, 0, 0, 0, 0, 0, 0] })} spy={spy} />);
    fireEvent.keyDown(screen.getByRole("slider", { name: "31 Hz" }), { key: "ArrowUp" });
    expect(lastCfg(spy).graphicGainsDb[0]).toBe(12);
  });
});

describe("response curve (EqCurveSvg)", () => {
  const svgProto = SVGSVGElement.prototype as unknown as Record<string, unknown>;
  const saved = { p: svgProto.createSVGPoint, c: svgProto.getScreenCTM };
  beforeEach(() => {
    // Identity transform: SVG user units == client pixels.
    svgProto.createSVGPoint = function () {
      const pt = { x: 0, y: 0, matrixTransform: () => ({ x: pt.x, y: pt.y }) };
      return pt;
    };
    svgProto.getScreenCTM = () => ({ inverse: () => ({}) });
  });
  afterEach(() => {
    svgProto.createSVGPoint = saved.p;
    svgProto.getScreenCTM = saved.c;
  });

  const para = () => on({ mode: "parametric", filters: [{ ...peak1k }] });
  const node = (c: HTMLElement) => c.querySelector(".eq-node-n")!.parentElement as unknown as SVGGElement;

  it("dragging a node retunes the filter: x -> frequency, y -> gain (rounded, clamped)", () => {
    const spy = vi.fn();
    const { container } = render(<Harness initial={para()} spy={spy} />);
    fireEvent.pointerDown(node(container), { clientX: 36, clientY: 67, pointerId: 1 });
    expect(spy).not.toHaveBeenCalled(); // pressing alone only selects; movement retunes
    fireEvent.pointerMove(window, { clientX: 36, clientY: 67, pointerId: 1 });
    // x=36 is the left edge (20 Hz); y=67 is +6 dB on the 105/95 scale.
    let f = lastCfg(spy).filters[0];
    expect(f.freq).toBe(20);
    expect(f.gainDb).toBe(6);
    expect(lastCfg(spy).preset).toBe("custom");
    fireEvent.pointerMove(window, { clientX: 10_000, clientY: -500, pointerId: 1 });
    f = lastCfg(spy).filters[0];
    expect(f.freq).toBe(20000); // clamped to F_MAX
    expect(f.gainDb).toBe(12); // clamped to MAX_BAND_DB
    fireEvent.pointerMove(window, { clientX: -50, clientY: 1000, pointerId: 1 });
    f = lastCfg(spy).filters[0];
    expect(f.freq).toBe(20);
    expect(f.gainDb).toBe(-12);
    fireEvent.pointerUp(window, { pointerId: 1 });
    const n = spy.mock.calls.length;
    fireEvent.pointerMove(window, { clientX: 100, clientY: 100, pointerId: 1 });
    expect(spy.mock.calls.length).toBe(n);
    // the table follows the node
    expect((screen.getByLabelText("Freq 1") as HTMLInputElement).value).toBe("20");
  });

  it("dragging a node also selects its table row", () => {
    const cfg = on({ mode: "parametric", filters: [{ ...peak1k }, { ...peak1k, freq: 4000 }] });
    const { container } = render(<Harness initial={cfg} />);
    const nodes = [...container.querySelectorAll(".eq-node-n")].map((t) => t.parentElement as unknown as SVGGElement);
    fireEvent.pointerDown(nodes[1], { clientX: 200, clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(window, { pointerId: 1 });
    const rows = container.querySelectorAll(".eq-filters tbody tr");
    expect(rows[1].className).toBe("sel");
    expect(rows[0].className).toBe("");
  });

  it("the mouse wheel changes Q by ±10% within 0.1..12", () => {
    const spy = vi.fn();
    const { container } = render(<Harness initial={para()} spy={spy} />);
    fireEvent.wheel(node(container), { deltaY: -100 });
    expect(lastCfg(spy).filters[0].q).toBeCloseTo(1.1, 5);
    fireEvent.wheel(node(container), { deltaY: 100 });
    expect(lastCfg(spy).filters[0].q).toBeCloseTo(0.99, 5); // 1.1 * 0.9
  });

  it("the wheel stops at the Q limits", () => {
    const spy = vi.fn();
    const { container } = render(<Harness initial={on({ mode: "parametric", filters: [{ ...peak1k, q: 12 }] })} spy={spy} />);
    fireEvent.wheel(node(container), { deltaY: -100 });
    expect(lastCfg(spy).filters[0].q).toBe(12);
  });

  it("double-clicking the curve in parametric mode adds a peak filter at that point", () => {
    const spy = vi.fn();
    const { container } = render(<Harness initial={on({ mode: "parametric" })} spy={spy} />);
    fireEvent.doubleClick(container.querySelector("svg")!, { clientX: 36, clientY: 67 });
    const cfg = lastCfg(spy);
    expect(cfg.filters).toEqual([{ kind: "peak", freq: 20, gainDb: 6, q: 1, enabled: true }]);
    expect(cfg.preset).toBe("custom");
    expect(container.querySelectorAll(".eq-filters tbody tr").length).toBe(1);
  });

  it("double-clicking the curve in graphic mode does not add a filter", () => {
    const spy = vi.fn();
    const { container } = render(<Harness initial={on()} spy={spy} />);
    fireEvent.doubleClick(container.querySelector("svg")!, { clientX: 100, clientY: 60 });
    expect(spy).not.toHaveBeenCalled();
  });

  it("graphic mode draws one point per band, parametric one numbered node per filter", () => {
    const { container, rerender } = render(<Equalizer config={on()} onChange={() => {}} />);
    expect(container.querySelectorAll("svg circle").length).toBe(10);
    rerender(<Equalizer config={para()} onChange={() => {}} />);
    expect(container.querySelectorAll("svg circle").length).toBe(1);
    expect(container.querySelector(".eq-node-n")!.textContent).toBe("1");
  });
});

describe("parametric filter table", () => {
  const para = (filters = [{ ...peak1k }]) => on({ mode: "parametric", filters });

  it("shows the empty state, and Add filter appends a peak at the first free spread frequency", () => {
    const spy = vi.fn();
    render(<Harness initial={on({ mode: "parametric" })} spy={spy} />);
    expect(screen.getByText(/No filters yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Add filter/ }));
    expect(lastCfg(spy).filters).toEqual([{ kind: "peak", freq: 80, gainDb: 0, q: 1, enabled: true }]);
    expect(screen.queryByText(/No filters yet/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Add filter/ }));
    expect(lastCfg(spy).filters.map((f) => f.freq)).toEqual([80, 220]);
  });

  it("Add filter falls back to 1 kHz when every spread frequency is taken", () => {
    const spy = vi.fn();
    const used = [80, 220, 500, 1200, 3500, 9000, 150].map((freq) => ({ ...peak1k, freq }));
    render(<Harness initial={para(used)} spy={spy} />);
    fireEvent.click(screen.getByRole("button", { name: /Add filter/ }));
    expect(lastCfg(spy).filters.at(-1)!.freq).toBe(1000);
  });

  it("editing frequency, gain and Q commits the typed values", () => {
    const spy = vi.fn();
    render(<Harness initial={para()} spy={spy} />);
    fireEvent.change(screen.getByLabelText("Freq 1"), { target: { value: "2500" } });
    expect(lastCfg(spy).filters[0].freq).toBe(2500);
    fireEvent.change(screen.getByLabelText("Gain 1"), { target: { value: "-4.5" } });
    expect(lastCfg(spy).filters[0].gainDb).toBe(-4.5);
    fireEvent.change(screen.getByLabelText("Q 1"), { target: { value: "2.2" } });
    expect(lastCfg(spy).filters[0].q).toBe(2.2);
    expect((screen.getByLabelText("Gain 1") as HTMLInputElement).value).toBe("-4.5");
    expect(lastCfg(spy).preset).toBe("custom");
  });

  it("the Type dropdown changes the filter kind", () => {
    const spy = vi.fn();
    render(<Harness initial={para()} spy={spy} />);
    fireEvent.click(screen.getByRole("button", { name: /Type 1/ }));
    fireEvent.click(screen.getByRole("option", { name: "High shelf" }));
    expect(lastCfg(spy).filters[0].kind).toBe("highShelf");
  });

  it("the On dot toggles a filter off and on, and the row delete removes it", () => {
    const spy = vi.fn();
    render(<Harness initial={para([{ ...peak1k }, { ...peak1k, freq: 4000 }])} spy={spy} />);
    const dot = screen.getByRole("button", { name: "On 1" });
    expect(dot.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(dot);
    expect(lastCfg(spy).filters[0].enabled).toBe(false);
    expect(screen.getByRole("button", { name: "On 1" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "On 1" }));
    expect(lastCfg(spy).filters[0].enabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove filter 1" }));
    expect(lastCfg(spy).filters.map((f) => f.freq)).toEqual([4000]);
    expect(screen.queryByLabelText("Freq 2")).toBeNull();
  });

  it("clicking a row selects it", () => {
    const { container } = render(<Harness initial={para([{ ...peak1k }, { ...peak1k, freq: 4000 }])} />);
    const rows = () => container.querySelectorAll(".eq-filters tbody tr");
    expect(rows()[0].className).toBe("sel");
    fireEvent.click(rows()[1]);
    expect(rows()[1].className).toBe("sel");
  });

  it("the Graphic tab goes back to faders and the heading follows the mode", () => {
    render(<Harness initial={para()} />);
    expect(screen.getByRole("heading", { name: "Parametric EQ" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Graphic" }));
    expect(screen.getByRole("heading", { name: "Equalizer" })).toBeTruthy();
    expect(screen.getAllByRole("slider", { name: /Hz$/ }).length).toBe(10);
  });
});

describe("presets", () => {
  it("picking Flat resets the gains to zero", () => {
    const spy = vi.fn();
    render(<Harness initial={on({ graphicGainsDb: [3, 3, 3, 3, 3, 3, 3, 3, 3, 3], preset: "custom" })} spy={spy} />);
    fireEvent.click(screen.getByRole("button", { name: /Preset/ }));
    fireEvent.click(screen.getByRole("option", { name: "Flat" }));
    const cfg = lastCfg(spy);
    expect(cfg.graphicGainsDb).toEqual(new Array(10).fill(0));
    expect(cfg.preset).toBe("flat");
    expect(cfg.mode).toBe("graphic");
  });

  it("an unknown preset id is shown as Custom", () => {
    render(<Harness initial={on({ preset: "custom" })} />);
    expect(screen.getByRole("button", { name: "Preset: Custom" })).toBeTruthy();
  });

  it("Save as… stores the current gains under the typed name and selects it", () => {
    const spy = vi.fn();
    vi.spyOn(window, "prompt").mockReturnValue("  My curve  ");
    const gains = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    render(<Harness initial={on({ graphicGainsDb: gains, preset: "custom" })} spy={spy} />);
    fireEvent.click(screen.getByRole("button", { name: /Preset/ }));
    fireEvent.click(screen.getByRole("option", { name: "Save as…" }));
    expect(window.prompt).toHaveBeenCalledWith("Preset name");
    const stored = JSON.parse(localStorage.getItem("tt.eqPresets")!);
    expect(stored).toHaveLength(1);
    expect(stored[0].label).toBe("My curve");
    expect(stored[0].gains).toEqual(gains);
    expect(lastCfg(spy).preset).toBe(stored[0].id);
    // the new preset now shows in the dropdown
    expect(screen.getByRole("button", { name: "Preset: My curve" })).toBeTruthy();
  });

  it("Save as… with an empty or cancelled prompt saves nothing and changes nothing", () => {
    const spy = vi.fn();
    const prompt = vi.spyOn(window, "prompt");
    render(<Harness initial={on()} spy={spy} />);
    for (const answer of ["   ", null]) {
      prompt.mockReturnValueOnce(answer);
      fireEvent.click(screen.getByRole("button", { name: /Preset/ }));
      fireEvent.click(screen.getByRole("option", { name: "Save as…" }));
    }
    expect(localStorage.getItem("tt.eqPresets")).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("a saved custom preset can be applied later from the list", () => {
    localStorage.setItem("tt.eqPresets", JSON.stringify([{ id: "custom:x:1", label: "Mine", gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 5] }]));
    const spy = vi.fn();
    render(<Harness initial={on({ mode: "parametric", preset: "flat" })} spy={spy} />);
    fireEvent.click(screen.getByRole("button", { name: /Preset/ }));
    fireEvent.click(screen.getByRole("option", { name: "Mine" }));
    const cfg = lastCfg(spy);
    expect(cfg.graphicGainsDb[9]).toBe(5);
    expect(cfg.mode).toBe("graphic"); // applying a graphic preset leaves parametric mode
    expect(cfg.preset).toBe("custom:x:1");
  });
});

describe("preamp, headroom and A/B", () => {
  it("the preamp slider and auto-headroom checkbox commit their values", () => {
    const spy = vi.fn();
    render(<Harness initial={on()} spy={spy} />);
    fireEvent.change(screen.getByRole("slider", { name: "Preamp" }), { target: { value: "-3.5" } });
    expect(lastCfg(spy).preampDb).toBe(-3.5);
    fireEvent.click(screen.getByLabelText("Auto headroom"));
    expect(lastCfg(spy).autoHeadroom).toBe(false);
  });

  it("the headroom meter reads 'no boost' flat, 'no clipping' with auto headroom and 'peak' without", () => {
    const boosted = { graphicGainsDb: [0, 0, 0, 0, 0, 6, 0, 0, 0, 0] };
    const { container, rerender } = render(<Equalizer config={on()} onChange={() => {}} />);
    expect(container.querySelector(".eq-hr-val")!.textContent).toBe("no boost");
    rerender(<Equalizer config={on(boosted)} onChange={() => {}} />);
    expect(container.querySelector(".eq-hr-val")!.textContent).toMatch(/^-\d+\.\d dB · no clipping$/);
    rerender(<Equalizer config={on({ ...boosted, autoHeadroom: false })} onChange={() => {}} />);
    expect(container.querySelector(".eq-hr-val")!.textContent).toMatch(/^peak \+\d+\.\d dB$/);
  });

  it("holding A / B previews the flat signal and releasing (or leaving) restores it", () => {
    const { container } = render(
      <Harness initial={on({ graphicGainsDb: [0, 0, 0, 0, 0, 6, 0, 0, 0, 0] })} />,
    );
    const hr = () => container.querySelector(".eq-hr-val")!.textContent;
    expect(hr()).toMatch(/no clipping/);
    const ab = screen.getByRole("button", { name: /A \/ B compare/ });
    fireEvent.pointerDown(ab);
    expect(hr()).toBe("no boost");
    fireEvent.pointerUp(ab);
    expect(hr()).toMatch(/no clipping/);
    fireEvent.pointerDown(ab);
    expect(hr()).toBe("no boost");
    fireEvent.pointerLeave(ab);
    expect(hr()).toMatch(/no clipping/);
    // the faders themselves keep showing the real gains during A/B
    expect(screen.getByText("+6.0")).toBeTruthy();
  });

  it("the enable switch label follows the state", () => {
    render(<Harness initial={flatConfig()} />);
    expect(screen.getByText("EQ OFF")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Enable EQ"));
    expect(screen.getByText("EQ ON")).toBeTruthy();
  });
});

describe("deck, drawer and status strip", () => {
  it("shows the now-playing line, the drawer collapse button and a processed badge when EQ is on", () => {
    const onCollapse = vi.fn();
    render(
      <Equalizer
        config={on({ mode: "parametric" })}
        onChange={() => {}}
        deck={<div>deck</div>}
        onCollapse={onCollapse}
        nowPlaying="Kind of Blue"
        statusInfo={{ title: "So What", artist: "Miles Davis", format: "FLAC 24/96" }}
      />,
    );
    expect(screen.getByText("Kind of Blue")).toBeTruthy();
    expect(screen.getByText("Now playing — Miles Davis · So What · FLAC 24/96")).toBeTruthy();
    expect(screen.getByText("Processed · EQ Parametric")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide equalizer" }));
    expect(onCollapse).toHaveBeenCalledTimes(1);
  });

  it("with EQ bypassed the strip says bit-perfect and 'Nothing playing' without a title", () => {
    render(<Equalizer config={flatConfig()} onChange={() => {}} deck={<div>deck</div>} statusInfo={{ title: null, artist: null, format: null }} />);
    expect(screen.getByText("Nothing playing")).toBeTruthy();
    expect(screen.getByText("Idle · EQ bypassed — bit-perfect")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hide equalizer" })).toBeNull();
  });

  it("an active boost with auto headroom adds the headroom chip to the strip", () => {
    const { container } = render(
      <Equalizer config={on({ graphicGainsDb: [0, 0, 0, 0, 0, 6, 0, 0, 0, 0] })} onChange={() => {}} deck={<div>deck</div>} />,
    );
    expect(container.querySelector(".eq-statusstrip .chip")!.textContent).toMatch(/^Auto headroom -\d+\.\d dB$/);
  });
});

describe("AutoEQ import failure paths", () => {
  const openImport = () => {
    fireEvent.click(screen.getByRole("tab", { name: "Parametric" }));
    fireEvent.click(screen.getByRole("button", { name: /Import ParametricEq/ }));
  };

  it("an unreadable profile shows the error note and leaves the config untouched", async () => {
    const spy = vi.fn();
    render(<Harness initial={on()} spy={spy} importDialog={async () => "this is not an AutoEQ file"} />);
    openImport();
    const note = await screen.findByText("Could not read that profile");
    expect(note.className).toContain("err");
    expect(spy.mock.calls.every((c) => (c[0] as EqConfig).filters.length === 0)).toBe(true); // only the tab switch
  });

  it("a rejecting file dialog shows the error note instead of crashing", async () => {
    render(<Harness initial={on()} importDialog={() => Promise.reject(new Error("dialog failed"))} />);
    openImport();
    expect((await screen.findByText("Could not read that profile")).className).toContain("err");
  });

  it("cancelling the dialog (null) or having no dialog does nothing", async () => {
    const dialog = vi.fn(async () => null);
    const { unmount } = render(<Harness initial={on()} importDialog={dialog} />);
    openImport();
    await waitFor(() => expect(dialog).toHaveBeenCalled());
    expect(screen.queryByText("Could not read that profile")).toBeNull();
    expect(document.querySelector(".eq-autoeq-note")).toBeNull();
    unmount();
    render(<Harness initial={on()} />);
    openImport();
    expect(document.querySelector(".eq-autoeq-note")).toBeNull();
  });

  it("a good profile reports the filter count and preamp, then a bad one replaces it with an error", async () => {
    const texts = ["Preamp: -6.4 dB\nFilter 1: ON PK Fc 105 Hz Gain 2.0 dB Q 0.70\nFilter 2: OFF HSC Fc 8000 Hz Gain -3 dB Q 0.7", "garbage"];
    render(<Harness initial={on()} importDialog={async () => texts.shift()!} />);
    openImport();
    expect(await screen.findByText("2 filters · Preamp -6.4 dB")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Import ParametricEq/ }));
    expect(await screen.findByText("Could not read that profile")).toBeTruthy();
    expect(screen.queryByText(/2 filters/)).toBeNull();
  });
});
