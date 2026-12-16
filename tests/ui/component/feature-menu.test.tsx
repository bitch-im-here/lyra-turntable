// menu-001 / ux-008 — FeatureMenu is now the Bottom dock (M2) only. Pure presentational
// component: the nine feature entries render (incl. Soulseek, slsk-ui), the active entry is marked, the amber
// on-dot appears for "on" features, and clicking an entry calls onSelect.
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { FeatureMenu } from "../../../src/menu/FeatureMenu";
import { FEATURES } from "../../../src/menu/features";

afterEach(() => cleanup());

const LABELS = ["Equalizer", "Crossfeed", "ReplayGain", "Signal path", "Quality", "Library", "Playlists", "Soulseek", "Settings"];

describe("FeatureMenu — bottom dock", () => {
  it("renders as the bottom dock (featmenu-m2)", () => {
    const { container } = render(<FeatureMenu active="playlists" onSelect={() => {}} />);
    expect(container.querySelector(".featmenu.featmenu-m2")).toBeTruthy();
    // No dead M1/M3 markup is emitted.
    expect(container.querySelector(".featmenu-m1, .featmenu-m3")).toBeNull();
  });

  it("renders all nine feature entries (incl. Soulseek)", () => {
    render(<FeatureMenu active="playlists" onSelect={() => {}} />);
    const nav = screen.getByRole("navigation", { name: "Features" });
    for (const l of LABELS) {
      expect(within(nav).getByText(l)).toBeTruthy();
    }
    expect(within(nav).getAllByRole("button")).toHaveLength(9);
  });

  it("marks the active entry with aria-current and the active class", () => {
    render(<FeatureMenu active="quality" onSelect={() => {}} />);
    const quality = screen.getByRole("button", { name: /Quality/ });
    expect(quality.getAttribute("aria-current")).toBe("page");
    expect(quality.className).toContain("active");
    const library = screen.getByRole("button", { name: /Library/ });
    expect(library.getAttribute("aria-current")).toBeNull();
  });

  it("marks NO entry active when active is null (A4 — card collapsed)", () => {
    render(<FeatureMenu active={null} onSelect={() => {}} />);
    const nav = screen.getByRole("navigation", { name: "Features" });
    for (const b of within(nav).getAllByRole("button")) {
      expect(b.getAttribute("aria-current")).toBeNull();
      expect(b.getAttribute("aria-pressed")).toBe("false");
      expect(b.className).not.toContain("active");
    }
  });

  it("shows the amber on-dot and an sr 'on' hint for on-features", () => {
    const { container } = render(
      <FeatureMenu active="playlists" on={{ equalizer: true }} onSelect={() => {}} />,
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
    render(<FeatureMenu active="playlists" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: /Settings/ }));
    expect(onSelect).toHaveBeenCalledWith("settings");
    fireEvent.click(screen.getByRole("button", { name: /Equalizer/ }));
    expect(onSelect).toHaveBeenCalledWith("equalizer");
  });

  it("every entry has a tooltip naming it (+ its shortcut)", () => {
    render(<FeatureMenu active="playlists" onSelect={() => {}} />);
    for (const f of FEATURES) {
      const btn = screen.getByRole("button", { name: new RegExp(f.label) });
      const title = btn.getAttribute("title") ?? "";
      expect(title).toContain(f.label);
      if (f.shortcut) expect(title).toContain(f.shortcut);
    }
  });
});
