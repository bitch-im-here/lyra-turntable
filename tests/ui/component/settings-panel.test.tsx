// menu-001 — SettingsPanel: the pending-until-Apply flow (R14). Audio/engine
// settings are a draft: an unsaved badge shows when the draft differs, Apply is
// disabled until something changes, Apply persists via settings_set + confirms +
// notifies App, Reset reverts. Appearance (menu/chart styles) applies instantly
// and is NOT part of the Apply batch. Verifies no persist happens before Apply.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";

const h = vi.hoisted(() => {
  type S = { backend: string; deviceId: string; deviceName: string; mode: string; dsdMode: string; dsdDevices: Record<string, unknown>; vuMeters: boolean };
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let settings: S = { backend: "native", deviceId: "", deviceName: "", mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true };
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    if (cmd === "settings_get") return settings;
    if (cmd === "settings_set") { settings = { ...settings, ...args.settings as Partial<S> }; return null; }
    if (cmd === "devices") return [];
    if (cmd === "endpoint_volume_get") return 0.5;
    return null;
  });
  const reset = () => { calls.length = 0; settings = { backend: "native", deviceId: "", deviceName: "", mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true }; try { localStorage.clear(); } catch { /* ignore */ } };
  return { calls, invoke, reset };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { SettingsPanel } from "../../../src/settings/SettingsPanel";
import { DEFAULT_APPEARANCE, type Appearance } from "../../../src/appearance";

const sets = () => h.calls.filter((c) => c.cmd === "settings_set");
const lastSet = () => { const c = sets(); return c.length ? (c[c.length - 1].args.settings as Record<string, unknown>) : undefined; };

function renderPanel(extra: Partial<React.ComponentProps<typeof SettingsPanel>> = {}) {
  let appearance: Appearance = { ...DEFAULT_APPEARANCE };
  const onAppearanceChange = vi.fn((patch: Partial<Appearance>) => { appearance = { ...appearance, ...patch }; });
  const props = {
    appearance,
    onAppearanceChange,
    ...extra,
  } as React.ComponentProps<typeof SettingsPanel>;
  const utils = render(<SettingsPanel {...props} />);
  return { ...utils, onAppearanceChange };
}

describe("SettingsPanel — Apply / Reset / unsaved (R14)", () => {
  beforeEach(() => h.reset());
  afterEach(() => cleanup());

  it("starts clean: no unsaved badge, Apply disabled, nothing persisted", async () => {
    renderPanel();
    await screen.findByRole("region", { name: "Settings" });
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "settings_get")).toBe(true));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);
    expect(sets()).toHaveLength(0);
  });

  it("editing a field shows unsaved + enables Apply but does NOT persist until Apply", async () => {
    const onVuChange = vi.fn();
    renderPanel({ onVuChange });
    await screen.findByRole("region", { name: "Settings" });
    // toggle VU off (checkbox is checked by default)
    const vu = screen.getByRole("checkbox");
    fireEvent.click(vu);
    expect(await screen.findByText("Unsaved changes")).toBeTruthy();
    const apply = screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement;
    expect(apply.disabled).toBe(false);
    // nothing persisted yet
    expect(sets()).toHaveLength(0);
    expect(onVuChange).not.toHaveBeenCalled();
    // Apply now
    fireEvent.click(apply);
    await waitFor(() => expect(lastSet()?.vuMeters).toBe(false));
    expect(lastSet()).toMatchObject({ vuMeters: false });
    expect(lastSet()?.mode).toBeUndefined();
    expect(lastSet()?.backend).toBeUndefined();
    expect(onVuChange).toHaveBeenCalledWith(false);
    await waitFor(() => expect(apply.disabled).toBe(true)); // clean again
  });

  it("Apply confirms with a toast and applies the backend choice", async () => {
    const onBackendChange = vi.fn();
    const onToast = vi.fn();
    renderPanel({ onBackendChange, onToast });
    await screen.findByRole("region", { name: "Settings" });
    // reveal + pick the legacy foobar backend
    fireEvent.click(screen.getByRole("radio", { name: /foobar2000/ }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet()?.backend).toBe("foobar"));
    expect(onBackendChange).toHaveBeenCalledWith("foobar");
    expect(onToast).toHaveBeenCalledWith("Settings applied");
  });

  it("Reset reverts the draft and clears the unsaved state", async () => {
    renderPanel();
    await screen.findByRole("region", { name: "Settings" });
    fireEvent.click(screen.getByRole("checkbox")); // VU off → dirty
    expect(await screen.findByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).toBeNull());
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(true); // reverted
    expect(sets()).toHaveLength(0);
  });

  it("reports dirty state up via onDirty", async () => {
    const onDirty = vi.fn();
    renderPanel({ onDirty });
    await screen.findByRole("region", { name: "Settings" });
    fireEvent.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(onDirty).toHaveBeenCalledWith(true));
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(false));
  });

  it("Apply fires onOutputApply when the output config changes (A1 — re-open the stream)", async () => {
    const onOutputApply = vi.fn();
    renderPanel({ onOutputApply });
    await screen.findByRole("region", { name: "Settings" });
    // Open the Mode dropdown (its button is labelled by the "Mode" legend) and pick shared.
    fireEvent.click(screen.getByLabelText("Mode"));
    fireEvent.click(screen.getByRole("option", { name: "WASAPI shared (not bit-perfect)" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet()?.mode).toBe("shared"));
    expect(onOutputApply).toHaveBeenCalledWith(
      expect.objectContaining({ backend: "native", mode: "shared", deviceId: "", dsdMode: "auto" }),
    );
  });

  it("Apply does NOT fire onOutputApply when only a non-output field changed (A1)", async () => {
    const onOutputApply = vi.fn();
    renderPanel({ onOutputApply });
    await screen.findByRole("region", { name: "Settings" });
    fireEvent.click(screen.getByRole("checkbox")); // VU meters off — not an output change
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet()?.vuMeters).toBe(false));
    expect(onOutputApply).not.toHaveBeenCalled();
  });

  it("Appearance applies instantly (onAppearanceChange) and is not part of Apply", async () => {
    const { onAppearanceChange } = renderPanel();
    await screen.findByRole("region", { name: "Settings" });
    // the per-track chart style A1 spectrogram
    fireEvent.click(screen.getByRole("radio", { name: "Spectrogram" }));
    expect(onAppearanceChange).toHaveBeenCalledWith({ trackChart: "a1" });
    // appearance never triggers an audio-settings persist, and does not mark dirty
    expect(sets()).toHaveLength(0);
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("ux-008: the MENU STYLE control is gone (app is always the bottom dock)", async () => {
    renderPanel();
    await screen.findByRole("region", { name: "Settings" });
    // The three old menu-style options must no longer exist anywhere in Settings.
    expect(screen.queryByText("Menu style")).toBeNull();
    expect(screen.queryByRole("group", { name: "Menu style" })).toBeNull();
    for (const label of ["Header icon bar", "Bottom dock", "Side rail"]) {
      expect(screen.queryByRole("radio", { name: label })).toBeNull();
      expect(screen.queryByText(label)).toBeNull();
    }
  });
});
