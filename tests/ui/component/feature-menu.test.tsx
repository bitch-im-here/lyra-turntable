// menu-001 — FeatureMenu (M1/M2/M3). Pure presentational component: the eight
// feature entries render in each style, the active entry is marked, the amber
// on-dot appears for "on" features, and clicking an entry calls onSelect.
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { FeatureMenu } from "../../../src/menu/FeatureMenu";
import { FEATURES } from "../../../src/menu/features";
import type { MenuStyle } from "../../../src/appearance";

afterEach(() => cleanup());

const LABELS = ["Equalizer", "Crossfeed", "ReplayGain", "Signal path", "Quality", "Library", "Playlists", "Settings"];

describe("FeatureMenu — three styles", () => {
  for (const style of ["m1", "m2", "m3"] as MenuStyle[]) {
    it(`${style}: renders all eight feature entries`, () => {
      render(<FeatureMenu style={style} active="playlists" onSelect={() => {}} />);
      const nav = screen.getByRole("navigation", { name: "Features" });
      for (const l of LABELS) {
        // label text is present (visually hidden as sr-only in m3, but in the DOM)
        expect(within(nav).getByText(l)).toBeTruthy();
      }
      expect(within(nav).getAllByRole("button")).toHaveLength(8);
    });
  }

  it("marks the active entry with aria-current and the active class", () => {
    render(<FeatureMenu style="m1" active="quality" onSelect={() => {}} />);
    const quality = screen.getByRole("button", { name: /Quality/ });
    expect(quality.getAttribute("aria-current")).toBe("page");
    expect(quality.className).toContain("active");
    const library = screen.getByRole("button", { name: /Library/ });
    expect(library.getAttribute("aria-current")).toBeNull();
  });

  it("marks NO entry active when active is null (A4 — card collapsed)", () => {
    render(<FeatureMenu style="m3" active={null} onSelect={() => {}} />);
    const nav = screen.getByRole("navigation", { name: "Features" });
    for (const b of within(nav).getAllByRole("button")) {
      expect(b.getAttribute("aria-current")).toBeNull();
      expect(b.getAttribute("aria-pressed")).toBe("false");
      expect(b.className).not.toContain("active");
    }
  });

  it("shows the amber on-dot and an sr 'on' hint for on-features", () => {
    const { container } = render(
      <FeatureMenu style="m1" active="playlists" on={{ equalizer: true }} onSelect={() => {}} />,
    );
    expect(container.querySelector(".featmenu-dot")).toBeTruthy();
    const eq = screen.getByRole("button", { name: /Equalizer/ });
    expect(eq.className).toContain("on");
    expect(eq.textContent).toContain("(on)");
    // a feature that is off has no dot
    const lib = screen.getByRole("button", { name: /Library/ });
    expect(lib.querySelector(".featmenu-dot")).toBeNull();
  });

  it("calls onSelect with the entry id when clicked", () => {
    const onSelect = vi.fn();
    render(<FeatureMenu style="m1" active="playlists" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: /Settings/ }));
    expect(onSelect).toHaveBeenCalledWith("settings");
    fireEvent.click(screen.getByRole("button", { name: /Equalizer/ }));
    expect(onSelect).toHaveBeenCalledWith("equalizer");
  });

  it("every entry has a tooltip naming it (+ its shortcut)", () => {
    render(<FeatureMenu style="m1" active="playlists" onSelect={() => {}} />);
    for (const f of FEATURES) {
      const btn = screen.getByRole("button", { name: new RegExp(f.label) });
      const title = btn.getAttribute("title") ?? "";
      expect(title).toContain(f.label);
      if (f.shortcut) expect(title).toContain(f.shortcut);
    }
  });
});
