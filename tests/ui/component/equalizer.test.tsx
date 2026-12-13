// ADR-018 — the Equalizer panel (src/Equalizer.tsx). Verifies the controls a user
// touches: the bypass toggle, Graphic/Parametric tabs, a graphic fader (keyboard),
// preset apply, adding a parametric filter, and AutoEQ import via an injected file
// dialog. The component is pure (config in, onChange out); the engine applies the
// identical maths.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useState } from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { Equalizer } from "../../../src/Equalizer";
import { flatConfig, type EqConfig } from "../../../src/eq-dsp";

// A controlled harness: holds the config and re-renders on change, so assertions see
// the latest state (the real App persists it via eq_set).
function Harness({ initial, onChangeSpy, importDialog }: { initial: EqConfig; onChangeSpy?: (c: EqConfig) => void; importDialog?: () => Promise<string | null> }) {
  const [cfg, setCfg] = useState(initial);
  return (
    <Equalizer
      config={cfg}
      onChange={(c: EqConfig) => { onChangeSpy?.(c); setCfg(c); }}
      onClose={() => {}}
      importDialog={importDialog}
    />
  );
}

beforeEach(() => {
  try { localStorage.clear(); } catch { /* ignore */ }
});
afterEach(() => cleanup());

describe("Equalizer panel", () => {
  it("renders the title, bypass toggle and both mode tabs", () => {
    render(<Equalizer config={flatConfig()} onChange={() => {}} onClose={() => {}} />);
    expect(screen.getByRole("dialog", { name: /equalizer/i })).toBeTruthy();
    expect(screen.getByLabelText(/enable eq/i)).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Graphic" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Parametric" })).toBeTruthy();
  });

  it("the bypass toggle flips enabled", () => {
    const spy = vi.fn();
    render(<Harness initial={flatConfig()} onChangeSpy={spy} />);
    fireEvent.click(screen.getByLabelText(/enable eq/i));
    expect(spy).toHaveBeenCalled();
    expect(spy.mock.calls.at(-1)![0].enabled).toBe(true);
  });

  it("a graphic fader changes its band gain with the keyboard", () => {
    const spy = vi.fn();
    render(<Harness initial={{ ...flatConfig(), enabled: true }} onChangeSpy={spy} />);
    const fader = screen.getByRole("slider", { name: "1000 Hz" });
    fireEvent.keyDown(fader, { key: "ArrowUp" });
    const last = spy.mock.calls.at(-1)![0] as EqConfig;
    expect(last.graphicGainsDb[5]).toBeGreaterThan(0);
    expect(last.preset).toBe("custom");
  });

  it("applying the Bass boost preset sets the low bands", () => {
    const spy = vi.fn();
    render(<Harness initial={{ ...flatConfig(), enabled: true }} onChangeSpy={spy} />);
    // open the preset dropdown and pick Bass boost
    fireEvent.click(screen.getByRole("button", { name: /preset/i }));
    fireEvent.click(screen.getByRole("option", { name: "Bass boost" }));
    const last = spy.mock.calls.at(-1)![0] as EqConfig;
    expect(last.preset).toBe("bass");
    expect(last.graphicGainsDb[0]).toBeGreaterThan(0);
  });

  it("switches to parametric and adds a filter", () => {
    const spy = vi.fn();
    render(<Harness initial={{ ...flatConfig(), enabled: true }} onChangeSpy={spy} />);
    fireEvent.click(screen.getByRole("tab", { name: "Parametric" }));
    fireEvent.click(screen.getByRole("button", { name: /add filter/i }));
    const last = spy.mock.calls.at(-1)![0] as EqConfig;
    expect(last.mode).toBe("parametric");
    expect(last.filters.length).toBe(1);
  });

  it("imports an AutoEQ profile through the injected dialog", async () => {
    const spy = vi.fn();
    const text = ["Preamp: -6.4 dB", "Filter 1: ON PK Fc 105 Hz Gain 2.0 dB Q 0.70"].join("\n");
    render(<Harness initial={{ ...flatConfig(), enabled: true }} onChangeSpy={spy} importDialog={async () => text} />);
    fireEvent.click(screen.getByRole("tab", { name: "Parametric" }));
    fireEvent.click(screen.getByRole("button", { name: /import parametriceq/i }));
    // onChange is async (reads the dialog); wait for it
    await screen.findByText(/filters ·/i);
    const last = spy.mock.calls.at(-1)![0] as EqConfig;
    expect(last.mode).toBe("parametric");
    expect(last.filters.length).toBe(1);
    expect(last.preampDb).toBeCloseTo(-6.4, 3);
  });
});
