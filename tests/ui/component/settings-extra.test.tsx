// Task 6 (silver-ui-001): settings persistence, DSD delivery per device capability,
// the Apply/Reset/unsaved flow with failure, settingsPrefs and appearance.saveTheme.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

const h = vi.hoisted(() => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state = {
    settings: {} as Record<string, unknown>,
    devices: [] as unknown[],
    failSet: false,
    failGet: false,
  };
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    if (cmd === "settings_get") {
      if (state.failGet) throw new Error("no engine");
      return state.settings;
    }
    if (cmd === "settings_set") {
      if (state.failSet) throw new Error("disk full");
      // JSON round-trip drops `undefined` keys exactly like Tauri's IPC serialisation.
      state.settings = { ...state.settings, ...JSON.parse(JSON.stringify(args.settings)) };
      return state.settings;
    }
    if (cmd === "devices") return state.devices;
    if (cmd === "endpoint_volume_get") return 0.5;
    return null;
  });
  const listeners: Array<(e: { payload: { kind: string } }) => void> = [];
  const listen = vi.fn(async (_name: string, cb: (e: { payload: { kind: string } }) => void) => {
    listeners.push(cb);
    return () => {
      const i = listeners.indexOf(cb);
      if (i >= 0) listeners.splice(i, 1);
    };
  });
  return { calls, state, invoke, listen, listeners };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: h.listen }));

import { SettingsPanel, DEFAULT_APPEARANCE } from "../../../src/features/settings";
import { DsdDelivery, defaultPref, type DsdPref } from "../../../src/features/settings/DsdDelivery";
import { maxRateKHz, loadLocalSettings, DEFAULTS } from "../../../src/features/settings/settingsPrefs";
import { loadTheme, saveTheme, DEFAULT_THEME } from "../../../src/features/settings/appearance";
import { SETTINGS_KEY, type DeviceDto } from "../../../src/shared/api/tauri";

const dev = (over: Partial<DeviceDto> = {}): DeviceDto => ({
  id: "dac1",
  name: "Fancy DAC",
  isDefault: false,
  exclusiveFormats: [
    { rate: 44100, format: "i16", validBits: 16 },
    { rate: 192000, format: "i32", validBits: 24 },
  ],
  dopCapable: true,
  nativeDsdRates: [],
  ...over,
});

beforeEach(() => {
  h.calls.length = 0;
  h.listeners.length = 0;
  h.state.settings = { ...DEFAULTS };
  h.state.devices = [];
  h.state.failSet = false;
  h.state.failGet = false;
  localStorage.clear();
});
afterEach(() => cleanup());

describe("settingsPrefs", () => {
  it("maxRateKHz is the highest exclusive rate in kHz, or null with no formats", () => {
    expect(maxRateKHz(dev())).toBe(192);
    expect(maxRateKHz(dev({ exclusiveFormats: [{ rate: 44100, format: "i16", validBits: 16 }] }))).toBe(44.1);
    expect(maxRateKHz(dev({ exclusiveFormats: [] }))).toBeNull();
  });

  it("loadLocalSettings returns defaults when nothing is saved", () => {
    expect(loadLocalSettings()).toEqual(DEFAULTS);
  });

  it("loadLocalSettings round-trips the saved mirror and coerces an unknown mode to exclusive", () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ mode: "shared", vuMeters: false, deviceName: "X" }));
    const s = loadLocalSettings();
    expect(s.mode).toBe("shared");
    expect(s.vuMeters).toBe(false);
    expect(s.deviceName).toBe("X");
    expect(s.backend).toBe(DEFAULTS.backend);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ mode: "bogus" }));
    expect(loadLocalSettings().mode).toBe("exclusive");
  });
});

describe("appearance theme persistence", () => {
  it("saveTheme persists and loadTheme restores it", () => {
    expect(loadTheme()).toBe(DEFAULT_THEME);
    saveTheme("dark");
    expect(localStorage.getItem("tt.theme")).toBe("dark");
    expect(loadTheme()).toBe("dark");
    saveTheme("light");
    expect(loadTheme()).toBe("light");
  });

  it("loadTheme falls back to the default for a corrupt stored value", () => {
    localStorage.setItem("tt.theme", "neon");
    expect(loadTheme()).toBe(DEFAULT_THEME);
  });
});

describe("DsdDelivery — options per device and state", () => {
  const base = { deviceId: "dac1", deviceName: "Fancy DAC", signature: "Fancy DAC|192" };

  it("with no device: DoP radio and Test button are disabled and the hint asks for a device", () => {
    render(<DsdDelivery {...base} deviceId="" pref={defaultPref} onSave={vi.fn()} />);
    expect((screen.getByRole("radio", { name: /DoP/ }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /Test DoP/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Pick a specific output device to set its DSD delivery.")).toBeTruthy();
    // PCM is the one in force
    expect((screen.getByRole("radio", { name: /Convert to PCM/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("the Test button on no device raises the no-device toast instead of starting a test", () => {
    // Force startTest via the DoP radio is impossible (disabled), so use a device-less
    // retest path: sigChanged + empty device id still exposes the Re-test button.
    const onToast = vi.fn();
    const pref: DsdPref = { delivery: "dop", dopTested: true, signature: "old" };
    render(<DsdDelivery {...base} deviceId="" pref={pref} onSave={vi.fn()} onToast={onToast} />);
    fireEvent.click(screen.getByRole("button", { name: "Re-test" }));
    expect(onToast).toHaveBeenCalledWith("Pick a specific output device to set its DSD delivery.");
    expect(h.calls.some((c) => c.cmd === "endpoint_volume_get")).toBe(false);
  });

  it("untested DoP shows the 'needs test first' tag and the device name", () => {
    render(<DsdDelivery {...base} pref={defaultPref} onSave={vi.fn()} />);
    expect(screen.getByText("needs test first")).toBeTruthy();
    expect(screen.getByText(/Fancy DAC\./)).toBeTruthy();
    expect((screen.getByRole("radio", { name: /DoP/ }) as HTMLInputElement).checked).toBe(false);
  });

  it("a tested DoP preference is active and picking DoP saves it without a new test", () => {
    const onSave = vi.fn();
    const tested: DsdPref = { delivery: "pcm", dopTested: true, signature: base.signature };
    render(<DsdDelivery {...base} pref={tested} onSave={onSave} />);
    expect(screen.queryByText("needs test first")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /DoP/ }));
    expect(onSave).toHaveBeenCalledWith({ delivery: "dop", dopTested: true, signature: base.signature });
    expect(h.calls.some((c) => c.cmd === "endpoint_volume_get")).toBe(false);
  });

  it("picking PCM keeps the tested flag but switches delivery to pcm", () => {
    const onSave = vi.fn();
    const active: DsdPref = { delivery: "dop", dopTested: true, signature: base.signature };
    render(<DsdDelivery {...base} pref={active} onSave={onSave} />);
    expect((screen.getByRole("radio", { name: /DoP/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /Convert to PCM/ }));
    expect(onSave).toHaveBeenCalledWith({ delivery: "pcm", dopTested: true, signature: base.signature });
  });

  it("a changed DAC signature invalidates a passed test: DoP not active, re-test prompt shown", () => {
    const stale: DsdPref = { delivery: "dop", dopTested: true, signature: "Other DAC|96" };
    render(<DsdDelivery {...base} pref={stale} onSave={vi.fn()} />);
    expect((screen.getByRole("radio", { name: /DoP/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("radio", { name: /Convert to PCM/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("The DAC or driver changed — please test DoP again.")).toBeTruthy();
    expect(screen.getByText("needs test first")).toBeTruthy();
  });

  it("picking untested DoP starts the safe test (lowers volume, plays) and PCM stays until Yes", async () => {
    const onSave = vi.fn();
    const ipc = {
      volGet: vi.fn(async () => 0.8),
      volSet: vi.fn(async (_d: string, _v: number) => {}),
      testPlay: vi.fn(async () => {}),
      testStop: vi.fn(async () => {}),
    };
    render(<DsdDelivery {...base} pref={defaultPref} onSave={onSave} ipc={ipc} />);
    fireEvent.click(screen.getByRole("radio", { name: /DoP/ }));
    await screen.findByRole("dialog", { name: /DoP/ });
    expect(ipc.volSet).toHaveBeenNthCalledWith(1, "dac1", 0.12); // never louder than the test cap
    expect(ipc.testPlay).toHaveBeenCalledWith("dac1");
    expect(onSave).not.toHaveBeenCalled();
    // the Test button is locked while a test runs
    expect((screen.getByRole("button", { name: /Test DoP/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Yes — enable DoP/ }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith({ delivery: "dop", dopTested: true, signature: base.signature });
    expect(ipc.testStop).toHaveBeenCalledTimes(1);
    expect(ipc.volSet).toHaveBeenLastCalledWith("dac1", 0.8); // volume restored
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("answering No keeps PCM, restores the volume and says so", async () => {
    const onSave = vi.fn();
    const onToast = vi.fn();
    const ipc = {
      volGet: vi.fn(async () => 0.3),
      volSet: vi.fn(async (_d: string, _v: number) => {}),
      testPlay: vi.fn(async () => {}),
      testStop: vi.fn(async () => {}),
    };
    render(<DsdDelivery {...base} pref={defaultPref} onSave={onSave} onToast={onToast} ipc={ipc} />);
    fireEvent.click(screen.getByRole("button", { name: /Test DoP/ }));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: /No — keep PCM/ }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("DAC did not report DSD — kept PCM."));
    expect(onSave).toHaveBeenCalledWith({ ...defaultPref, delivery: "pcm" });
    expect(ipc.volSet).toHaveBeenLastCalledWith("dac1", 0.3);
  });

  it("clicking the backdrop cancels the test like No", async () => {
    const onSave = vi.fn();
    const ipc = {
      volGet: vi.fn(async () => 0.3),
      volSet: vi.fn(async (_d: string, _v: number) => {}),
      testPlay: vi.fn(async () => {}),
      testStop: vi.fn(async () => {}),
    };
    render(<DsdDelivery {...base} pref={defaultPref} onSave={onSave} ipc={ipc} />);
    fireEvent.click(screen.getByRole("button", { name: /Test DoP/ }));
    fireEvent.click(await screen.findByRole("dialog"));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ ...defaultPref, delivery: "pcm" }));
    expect(ipc.testStop).toHaveBeenCalledTimes(1);
  });

  it("a deviceLost engine event during the test cancels it with the unplugged message", async () => {
    const onSave = vi.fn();
    const onToast = vi.fn();
    const ipc = {
      volGet: vi.fn(async () => 0.3),
      volSet: vi.fn(async (_d: string, _v: number) => {}),
      testPlay: vi.fn(async () => {}),
      testStop: vi.fn(async () => {}),
    };
    render(<DsdDelivery {...base} pref={defaultPref} onSave={onSave} onToast={onToast} ipc={ipc} />);
    fireEvent.click(screen.getByRole("button", { name: /Test DoP/ }));
    await screen.findByRole("dialog");
    expect(h.listeners).toHaveLength(1);
    h.listeners[0]({ payload: { kind: "deviceLost" } });
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith("Device unplugged — test cancelled, setting unchanged."),
    );
    expect(onSave).toHaveBeenCalledWith({ ...defaultPref, delivery: "pcm" });
    expect(h.listeners).toHaveLength(0); // listener released
  });

  it("an out-of-range endpoint volume aborts the test with the error toast, nothing is played", async () => {
    const onToast = vi.fn();
    const ipc = {
      volGet: vi.fn(async () => Number.NaN),
      volSet: vi.fn(async (_d: string, _v: number) => {}),
      testPlay: vi.fn(async () => {}),
      testStop: vi.fn(async () => {}),
    };
    render(<DsdDelivery {...base} pref={defaultPref} onSave={vi.fn()} onToast={onToast} ipc={ipc} />);
    fireEvent.click(screen.getByRole("button", { name: /Test DoP/ }));
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith("Could not run the DoP test. Check the device and volume."),
    );
    expect(ipc.testPlay).not.toHaveBeenCalled();
    expect(ipc.volSet).not.toHaveBeenCalled();
    await waitFor(() => expect((screen.getByRole("button", { name: /Test DoP/ }) as HTMLButtonElement).disabled).toBe(false));
  });
});

describe("SettingsPanel — persistence, failure and restore", () => {
  const props = () => ({ appearance: { ...DEFAULT_APPEARANCE }, onAppearanceChange: vi.fn() });
  const ready = async () => {
    await screen.findByRole("region", { name: "Settings" });
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "devices")).toBe(true));
  };

  it("settings_set failure shows the error, keeps the unsaved state and does not notify App", async () => {
    h.state.failSet = true;
    const onToast = vi.fn();
    const onVuChange = vi.fn();
    render(<SettingsPanel {...props()} onToast={onToast} onVuChange={onVuChange} />);
    await ready();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("Error: disk full"));
    expect(onToast).not.toHaveBeenCalledWith("Settings applied");
    expect(onVuChange).not.toHaveBeenCalled();
    // still dirty, Apply still available for a retry
    expect(screen.getAllByText("Unsaved changes").length).toBeGreaterThan(0);
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(false);
    expect(localStorage.getItem(SETTINGS_KEY)).toBeNull(); // mirror not written on failure
    // a retry succeeds
    h.state.failSet = false;
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("Settings applied"));
    expect(onVuChange).toHaveBeenCalledWith(false);
  });

  it("a successful Apply mirrors the saved settings to localStorage and reports the player prefs", async () => {
    const onPlayerChange = vi.fn();
    render(<SettingsPanel {...props()} onPlayerChange={onPlayerChange} />);
    await ready();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(localStorage.getItem(SETTINGS_KEY)).not.toBeNull());
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!)).toMatchObject({ vuMeters: false });
    expect(onPlayerChange).toHaveBeenCalledWith({ style: "turntable", colour: "orange", turntableColour: "walnut", meters: "vu" });
  });

  it("falls back to the local mirror when settings_get fails (no engine)", async () => {
    h.state.failGet = true;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ vuMeters: false }));
    render(<SettingsPanel {...props()} />);
    await ready();
    await waitFor(() => expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false));
    // loaded state is the saved baseline, so it is not "dirty"
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("restores saved settings on remount (persist → remount round trip)", async () => {
    const first = render(<SettingsPanel {...props()} />);
    await ready();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(h.state.settings.vuMeters).toBe(false));
    first.unmount();
    render(<SettingsPanel {...props()} />);
    await waitFor(() => expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("lists devices with their max rate and selecting one sends deviceId + name on Apply", async () => {
    h.state.devices = [dev(), dev({ id: "def", name: "Speakers", isDefault: true, exclusiveFormats: [] })];
    const onOutputApply = vi.fn();
    render(<SettingsPanel {...props()} onOutputApply={onOutputApply} />);
    await ready();
    fireEvent.click(screen.getByLabelText("Output device"));
    expect(screen.getByRole("option", { name: /Fancy DAC.*192 kHz/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /Fancy DAC/ }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "settings_set")).toBe(true));
    const sent = h.calls.find((c) => c.cmd === "settings_set")!.args.settings as Record<string, unknown>;
    expect(sent).toMatchObject({ deviceId: "dac1", deviceName: "Fancy DAC" });
    expect(sent.mode).toBeUndefined();
    expect(onOutputApply).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "dac1", deviceName: "Fancy DAC" }));
  });

  it("a per-device DSD pref is a pending edit: Reset discards it, Apply sends only that device's pref", async () => {
    const tested = { delivery: "pcm", dopTested: true, signature: "Fancy DAC|192" };
    h.state.devices = [dev()];
    h.state.settings = { ...DEFAULTS, deviceId: "dac1", deviceName: "Fancy DAC", dsdDevices: { dac1: tested } };
    render(<SettingsPanel {...props()} />);
    await ready();
    await waitFor(() => expect((screen.getByRole("radio", { name: /DoP/ }) as HTMLInputElement).disabled).toBe(false));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /DoP/ }));
    expect((screen.getByRole("radio", { name: /DoP/ }) as HTMLInputElement).checked).toBe(true);
    expect((await screen.findByRole("status")).textContent).toContain("Unsaved changes");
    expect(h.calls.some((c) => c.cmd === "settings_set")).toBe(false); // pending only
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).toBeNull());
    expect((screen.getByRole("radio", { name: /DoP/ }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("radio", { name: /DoP/ }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "settings_set")).toBe(true));
    const sent = h.calls.find((c) => c.cmd === "settings_set")!.args.settings as { dsdDevices: Record<string, unknown>; deviceId?: string };
    expect(sent.dsdDevices).toEqual({ dac1: { ...tested, delivery: "dop" } });
    expect(sent.deviceId).toBeUndefined();
  });

  it("switching to Cassette sets the LED meter default and shows the cassette colour choice", async () => {
    render(<SettingsPanel {...props()} />);
    await ready();
    expect(screen.queryByRole("radio", { name: "Burgundy & cream" })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Cassette" }));
    expect(screen.getByRole("radio", { name: "Burgundy & cream" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Burgundy & cream" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "settings_set")).toBe(true));
    expect(h.calls.find((c) => c.cmd === "settings_set")!.args.settings).toMatchObject({
      playerStyle: "cassette",
      meterStyle: "led",
      cassetteColour: "black",
    });
  });

  it("theme and library chart choices are applied instantly through their callbacks", async () => {
    const onThemeChange = vi.fn();
    const p = props();
    render(<SettingsPanel {...p} theme="light" onThemeChange={onThemeChange} />);
    await ready();
    fireEvent.click(screen.getByRole("radio", { name: "Dark Walnut" }));
    expect(onThemeChange).toHaveBeenCalledWith("dark");
    fireEvent.click(screen.getByRole("radio", { name: "Declared-vs-real scatter" }));
    expect(p.onAppearanceChange).toHaveBeenCalledWith({ libChart: "b2" });
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("the EQ shortcut and 'Playing on' line render when provided", async () => {
    const onOpenEq = vi.fn();
    render(<SettingsPanel {...props()} onOpenEq={onOpenEq} openDeviceName="Fancy DAC" />);
    await ready();
    expect(screen.getByText("Fancy DAC")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Open the equalizer/ }));
    expect(onOpenEq).toHaveBeenCalledTimes(1);
  });
});
