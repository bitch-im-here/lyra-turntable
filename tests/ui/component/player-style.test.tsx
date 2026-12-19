// ui-007 (design-006) — component tests for the new player skin:
//  • transport in the Now-playing card (click / keyboard / aria), not on the deck;
//  • the deck has no EQ key;
//  • the Cassette renders, reels animate only while playing, the LED meter reacts;
//  • Settings → Player (style / colour / meters) with Apply/Cancel + persistence.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import type { PlayerView } from "../../../src/entities/playback";
import { NowPlaying, Turntable, CassetteDeck, LedMeter, VuMeter } from "../../../src/features/player-deck";

afterEach(() => cleanup());

function view(partial: Partial<PlayerView> = {}): PlayerView {
  return {
    connected: true, status: "", state: "stopped", track: null, position: 0, duration: 0,
    volume: 0.5, art: null, playlists: [], selected: null, list: [], current: -1,
    playPause: vi.fn(), next: vi.fn(), prev: vi.fn(), seek: vi.fn(), setVolume: vi.fn(),
    playAt: vi.fn(), selectPlaylist: vi.fn(async () => {}), newPlaylist: vi.fn(async () => null),
    removeItems: vi.fn(async () => {}), clearPlaylist: vi.fn(async () => {}), refresh: vi.fn(async () => {}),
    waitForItems: vi.fn(async () => true), ensureDefault: vi.fn(async () => null), clearById: vi.fn(async () => {}),
    playIn: vi.fn(), playingPlaylist: null, ...partial,
  };
}

describe("NowPlaying transport (design-006 Option A)", () => {
  const base = { title: "Blue in Green", artist: "Trio", album: "Night", elapsed: "0:00", total: "5:37", format: "FLAC 24/96", pct: 0, nextTitle: null, nextArtist: null, seekable: true, onSeek: vi.fn() };

  it("renders PREV / PLAY / NEXT with accessible names", () => {
    render(<NowPlaying {...base} playing={false} onPrev={vi.fn()} onPlayPause={vi.fn()} onNext={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Previous" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next" })).toBeTruthy();
  });

  it("the play/pause key toggles its label with state", () => {
    const { rerender } = render(<NowPlaying {...base} playing={false} onPrev={vi.fn()} onPlayPause={vi.fn()} onNext={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
    rerender(<NowPlaying {...base} playing onPrev={vi.fn()} onPlayPause={vi.fn()} onNext={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Play" })).toBeNull();
  });

  it("clicking the keys calls the handlers", () => {
    const onPrev = vi.fn(), onPlayPause = vi.fn(), onNext = vi.fn();
    render(<NowPlaying {...base} playing={false} onPrev={onPrev} onPlayPause={onPlayPause} onNext={onNext} />);
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(onPrev).toHaveBeenCalledTimes(1);
    expect(onPlayPause).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it("the transport group has an accessible label", () => {
    render(<NowPlaying {...base} playing={false} onPrev={vi.fn()} onPlayPause={vi.fn()} onNext={vi.fn()} />);
    expect(screen.getByRole("group", { name: "Transport" })).toBeTruthy();
  });

  it("omitting the handlers hides the transport (bare preview)", () => {
    render(<NowPlaying {...base} />);
    expect(screen.queryByRole("group", { name: "Transport" })).toBeNull();
  });
});

describe("Turntable deck — no EQ key, no on-deck transport (design-006)", () => {
  it("has no 'Open the equalizer' key and no PREV/PLAY/NEXT on the deck", () => {
    render(<Turntable p={view({ state: "playing", track: { title: "x", artist: "", album: "", key: "x" } as PlayerView["track"] })} />);
    expect(screen.queryByRole("button", { name: /equalizer/i })).toBeNull();
    // the only button-like control left on the deck is the volume slider
    expect(screen.queryByRole("button", { name: "Play" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
    expect(screen.getByRole("slider", { name: "Volume" })).toBeTruthy();
  });

  it("the speed switch + POWER lamp are still present (freed-corner fill)", () => {
    const { container } = render(<Turntable p={view()} />);
    expect(container.textContent).toContain("POWER");
    expect(container.textContent).toContain("33");
    expect(container.textContent).toContain("45");
  });
});

describe("CassetteDeck (design-006, flat art)", () => {
  const track = { title: "Blue in Green", artist: "Trio", album: "Night", key: "x" } as PlayerView["track"];

  it("renders as a cassette deck with original LYRA / C-90 art and a volume knob", () => {
    const { container } = render(<CassetteDeck p={view({ track })} colour="orange" />);
    expect(screen.getByRole("group", { name: "Cassette deck" })).toBeTruthy();
    expect(container.textContent).toContain("LYRA");
    expect(container.textContent).toContain("C-90");
    expect(container.textContent).toContain("SIDE A");
    expect(screen.getByRole("slider", { name: "Volume" })).toBeTruthy();
    // IP: no real brand names anywhere in the art
    const t = container.textContent ?? "";
    for (const banned of ["Philips", "Compact Cassette", "SQ-C", "TDK", "Sony", "BASF", "Maxell"]) {
      expect(t).not.toContain(banned);
    }
  });

  it("the reels spin while playing and freeze on pause", () => {
    const { container, rerender } = render(<CassetteDeck p={view({ state: "playing", track })} colour="orange" />);
    let reels = container.querySelectorAll(".reel");
    expect(reels.length).toBe(2);
    expect([...reels].every((r) => !r.classList.contains("paused"))).toBe(true);
    rerender(<CassetteDeck p={view({ state: "paused", track })} colour="orange" />);
    reels = container.querySelectorAll(".reel");
    expect([...reels].every((r) => r.classList.contains("paused"))).toBe(true);
  });

  it("honours the colourway (orange vs burgundy & cream)", () => {
    const orange = render(<CassetteDeck p={view({ track })} colour="orange" />).container.innerHTML;
    cleanup();
    const black = render(<CassetteDeck p={view({ track })} colour="black" />).container.innerHTML;
    expect(orange).toContain("#ef7d1a"); // flat orange band
    expect(black).not.toContain("#ef7d1a");
    expect(black).toContain("#8b1e1a"); // deep burgundy band
    expect(black).toContain("#f4ede0"); // milky cream shell
  });

  it("truncates a long handwritten title with an ellipsis", () => {
    const long = { title: "A Very Long Cassette Title That Overflows The Small Index Strip", artist: "", album: "", key: "y" } as PlayerView["track"];
    const { container } = render(<CassetteDeck p={view({ track: long })} colour="orange" />);
    expect(container.textContent).toContain("…");
  });
});

describe("LedMeter (design-006)", () => {
  it("renders an accessible stereo LED panel with L/R rows", () => {
    const { container } = render(<LedMeter levelL={0.6} levelR={0.3} active />);
    expect(screen.getByRole("img", { name: "Stereo LED meters" })).toBeTruthy();
    expect(container.textContent).toContain("L");
    expect(container.textContent).toContain("R");
    expect(container.textContent).toContain("PEAK");
    // segments: 24 per channel × 2 = 48 rects at least
    expect(container.querySelectorAll("rect").length).toBeGreaterThanOrEqual(48);
  });

  it("lights more segments for a higher level (reduced-motion static render)", () => {
    // jsdom matchMedia defaults to no-match; force reduced motion so the render is static.
    const mm = vi.spyOn(window, "matchMedia").mockImplementation(((q: string) => ({ matches: true, media: q, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() })) as unknown as typeof window.matchMedia);
    const lit = (c: HTMLElement) => [...c.querySelectorAll("rect")].filter((r) => (r.getAttribute("fill") ?? "").toLowerCase() === "#3fae53").length;
    const low = render(<LedMeter levelL={0.1} levelR={0.1} active />);
    const nLow = lit(low.container);
    cleanup();
    const high = render(<LedMeter levelL={0.95} levelR={0.95} active />);
    const nHigh = lit(high.container);
    expect(nHigh).toBeGreaterThan(nLow);
    mm.mockRestore();
  });

  it("lights lower segments on quiet passages (-26 dBFS) matching its -40 dB scale", () => {
    const mm = vi.spyOn(window, "matchMedia").mockImplementation(((q: string) => ({ matches: true, media: q, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() })) as unknown as typeof window.matchMedia);
    const { container } = render(<LedMeter levelL={0.05} levelR={0.05} active />);
    const litGreen = [...container.querySelectorAll("rect")].filter((r) => (r.getAttribute("fill") ?? "").toLowerCase() === "#3fae53").length;
    expect(litGreen).toBeGreaterThan(0);
    mm.mockRestore();
  });

  it("rests at zero when inactive", () => {
    const mm = vi.spyOn(window, "matchMedia").mockImplementation(((q: string) => ({ matches: true, media: q, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() })) as unknown as typeof window.matchMedia);
    const { container } = render(<LedMeter levelL={0.9} levelR={0.9} active={false} />);
    const litGreen = [...container.querySelectorAll("rect")].filter((r) => (r.getAttribute("fill") ?? "").toLowerCase() === "#3fae53").length;
    expect(litGreen).toBe(0);
    mm.mockRestore();
  });
});

// ---- Settings → Player (part of the Apply/Cancel batch) -----------------------------
const h = vi.hoisted(() => {
  type S = Record<string, unknown>;
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let settings: S = { backend: "native", deviceId: "", deviceName: "", mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true, playerStyle: "turntable", cassetteColour: "orange", turntableColour: "walnut", meterStyle: "vu" };
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    if (cmd === "settings_get") return settings;
    if (cmd === "settings_set") { settings = args.settings as S; return null; }
    if (cmd === "devices") return [];
    return null;
  });
  const reset = () => { calls.length = 0; settings = { backend: "native", deviceId: "", deviceName: "", mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true, playerStyle: "turntable", cassetteColour: "orange", turntableColour: "walnut", meterStyle: "vu" }; try { localStorage.clear(); } catch { /* ignore */ } };
  return { calls, invoke, reset };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { SettingsPanel, DEFAULT_APPEARANCE, type Appearance } from "../../../src/features/settings";

const sets = () => h.calls.filter((c) => c.cmd === "settings_set");
const lastSet = () => { const c = sets(); return c.length ? (c[c.length - 1].args.settings as Record<string, unknown>) : undefined; };

function renderPanel(extra: Partial<React.ComponentProps<typeof SettingsPanel>> = {}) {
  let appearance: Appearance = { ...DEFAULT_APPEARANCE };
  const onAppearanceChange = vi.fn((patch: Partial<Appearance>) => { appearance = { ...appearance, ...patch }; });
  const props = { appearance, onAppearanceChange, ...extra } as React.ComponentProps<typeof SettingsPanel>;
  return render(<SettingsPanel {...props} />);
}

describe("Settings → Player (ui-007)", () => {
  beforeEach(() => h.reset());
  afterEach(() => cleanup());

  it("shows finish options per style: Turntable finishes vs Cassette colours", async () => {
    renderPanel();
    await screen.findByRole("region", { name: "Settings" });
    expect(screen.getByRole("radio", { name: "Turntable", exact: true })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Cassette", exact: true })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Walnut & Brass", exact: true })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Obsidian & Silver", exact: true })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Needle VU", exact: true })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Segmented LED", exact: true })).toBeTruthy();
    // Cassette colours hidden while Turntable is selected
    expect(screen.queryByRole("radio", { name: "Orange", exact: true })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Cassette", exact: true }));
    expect(await screen.findByRole("radio", { name: "Orange", exact: true })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Burgundy & cream", exact: true })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Walnut & Brass", exact: true })).toBeNull();
  });

  it("persists Turntable Obsidian & Silver finish on Apply", async () => {
    const onPlayerChange = vi.fn();
    renderPanel({ onPlayerChange });
    await screen.findByRole("region", { name: "Settings" });
    fireEvent.click(screen.getByRole("radio", { name: "Obsidian & Silver", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet()?.turntableColour).toBe("obsidian"));
    expect(onPlayerChange).toHaveBeenCalledWith({ style: "turntable", colour: "orange", turntableColour: "obsidian", meters: "vu" });
  });

  it("choosing Cassette defaults the meter to Segmented LED (brief)", async () => {
    renderPanel();
    await screen.findByRole("region", { name: "Settings" });
    fireEvent.click(screen.getByRole("radio", { name: "Cassette", exact: true }));
    await waitFor(() => expect((screen.getByRole("radio", { name: "Segmented LED", exact: true }) as HTMLInputElement).checked).toBe(true));
    // and switching back to Turntable restores Needle VU
    fireEvent.click(screen.getByRole("radio", { name: "Turntable", exact: true }));
    await waitFor(() => expect((screen.getByRole("radio", { name: "Needle VU", exact: true }) as HTMLInputElement).checked).toBe(true));
  });

  it("is pending until Apply, then persists + notifies onPlayerChange", async () => {
    const onPlayerChange = vi.fn();
    renderPanel({ onPlayerChange });
    await screen.findByRole("region", { name: "Settings" });
    fireEvent.click(screen.getByRole("radio", { name: "Cassette", exact: true }));
    fireEvent.click(screen.getByRole("radio", { name: "Burgundy & cream", exact: true }));
    expect(await screen.findByText("Unsaved changes")).toBeTruthy();
    expect(sets()).toHaveLength(0); // nothing persisted yet
    expect(onPlayerChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet()?.playerStyle).toBe("cassette"));
    expect(lastSet()?.cassetteColour).toBe("black");
    expect(lastSet()?.meterStyle).toBe("led"); // defaulted on the style switch
    expect(onPlayerChange).toHaveBeenCalledWith({ style: "cassette", colour: "black", turntableColour: "walnut", meters: "led" });
  });

  it("Reset reverts a pending player change", async () => {
    renderPanel();
    await screen.findByRole("region", { name: "Settings" });
    fireEvent.click(screen.getByRole("radio", { name: "Cassette", exact: true }));
    expect(await screen.findByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).toBeNull());
    expect((screen.getByRole("radio", { name: "Turntable", exact: true }) as HTMLInputElement).checked).toBe(true);
    expect(sets()).toHaveLength(0);
  });
});

describe("Equalizer duplicate deck SVG isolation + redesigned tape bridge", () => {
  afterEach(() => cleanup());

  it("scopes SVG defs IDs per instance so shell + Equalizer never collide on bandClip", () => {
    const p = view({ state: "playing", track: { title: "Devil in Disguise", artist: "Marino", album: "", key: "x" } });
    const { container } = render(
      <>
        <div className="shell-mock">
          <LedMeter active levelL={0.4} levelR={0.4} />
          <VuMeter active levelL={0.4} levelR={0.4} />
          <CassetteDeck p={p} colour="black" />
        </div>
        <div className="eq-mock">
          <LedMeter active levelL={0.4} levelR={0.4} />
          <VuMeter active levelL={0.4} levelR={0.4} />
          <CassetteDeck p={p} colour="black" />
        </div>
      </>,
    );
    const defsIds = [...container.querySelectorAll("defs [id]")].map((el) => el.id);
    expect(defsIds.length).toBeGreaterThan(10);
    expect(new Set(defsIds).size).toBe(defsIds.length);
    const clips = container.querySelectorAll("clipPath");
    expect(clips).toHaveLength(2);
    expect(clips[0].id).not.toBe(clips[1].id);
    const bridgeStop = container.querySelector("linearGradient[id$='-tape']");
    expect(bridgeStop).toBeTruthy();
  });

  it("scopes Turntable SVG defs IDs per instance across shell + Equalizer", () => {
    const p = view({ state: "playing", track: { title: "i/o", artist: "Peter Gabriel", album: "", key: "x" } });
    const { container } = render(
      <>
        <Turntable p={p} colour="walnut" />
        <Turntable p={p} colour="obsidian" />
      </>,
    );
    const defsIds = [...container.querySelectorAll("defs [id]")].map((el) => el.id);
    expect(defsIds.length).toBeGreaterThanOrEqual(20);
    expect(new Set(defsIds).size).toBe(defsIds.length);
  });
});
