// P8.3b — Settings panel (src/Settings.tsx). Verifies the 0.4.1 fixes in situ:
//   * every Settings control is English (no Vietnamese) — fix #1,
//   * every dropdown (device / mode / DSD) is an app-drawn Dropdown that opens,
//     lists options and, when picked, persists via settings_set — fix #2,
//   * the backend radio persists and notifies the app,
//   * Escape closes an open dropdown but NOT the dialog around it.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within, act } from "@testing-library/react";

const h = vi.hoisted(() => {
  type S = { backend: string; deviceId: string; mode: string; dsdMode: string; dsdDevices: Record<string, unknown>; vuMeters: boolean };
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let endpointVolume = 0.5;
  let settings: S = { backend: "foobar", deviceId: "", mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true };
  const devices = [
    {
      id: "dev-xmos",
      name: "XMOS USB DAC",
      isDefault: true,
      exclusiveFormats: [{ rate: 96000, format: "s24", validBits: 24 }, { rate: 192000, format: "s32", validBits: 24 }],
      dopCapable: true,
      nativeDsdRates: [],
    },
  ];
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    if (cmd === "settings_get") return settings;
    if (cmd === "settings_set") { settings = { ...settings, ...args.settings as Partial<S> }; return null; }
    if (cmd === "devices") return devices;
    if (cmd === "endpoint_volume_get") return endpointVolume;
    if (cmd === "endpoint_volume_set") { endpointVolume = args.level as number; return null; }
    if (cmd === "dsd_test_play") return "C:/tmp/dop-test.dsf";
    if (cmd === "dsd_test_stop") return null;
    return null;
  });
  const reset = () => {
    calls.length = 0;
    endpointVolume = 0.5;
    settings = { backend: "foobar", deviceId: "", mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true };
    try { localStorage.clear(); } catch { /* ignore */ }
  };
  return { calls, invoke, reset };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
// The Test DoP flow subscribes to engine events while testing; stub it so jsdom
// (which has no real Tauri IPC transformCallback) does not throw.
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { Settings } from "../../../src/Settings";
import { DsdDelivery, defaultPref } from "../../../src/DsdDelivery";

describe("DoP test volume recovery", () => {
  afterEach(cleanup);

  function setup() {
    const ipc = {
      volGet: vi.fn(async () => 0.45),
      volSet: vi.fn(async (_device: string, _level: number) => {}),
      armRestore: vi.fn(async () => {}),
      disarmRestore: vi.fn(async () => {}),
      testPlay: vi.fn(async () => {}),
      testStop: vi.fn(async () => {}),
    };
    const onSave = vi.fn();
    const onToast = vi.fn();
    const view = render(<DsdDelivery deviceId="dac" deviceName="DAC" signature="dac"
      pref={defaultPref} ipc={ipc} onSave={onSave} onToast={onToast} />);
    const start = () => fireEvent.click(screen.getByRole("button", { name: /Test DoP/ }));
    return { ipc, onSave, onToast, start, unmount: view.unmount };
  }

  it.each(["endpoint_volume_get", "dsd_test_arm_restore", "endpoint_volume_set"])("aborts before playback when %s fails", async (step) => {
    h.reset();
    const onToast = vi.fn();
    const onSave = vi.fn();
    render(<DsdDelivery deviceId="dac" deviceName="DAC" signature="dac"
      pref={defaultPref} onSave={onSave} onToast={onToast} />);
    const invoke = h.invoke.getMockImplementation()!;
    let failed = false;
    await h.invoke.withImplementation(async (cmd, args) => {
      if (cmd === step && !failed) {
        failed = true;
        throw new Error(step);
      }
      return invoke(cmd, args);
    }, async () => {
      fireEvent.click(screen.getByRole("button", { name: /Test DoP/ }));
      await waitFor(() => expect(onToast).toHaveBeenCalled());
    });
    expect(failed).toBe(true);
    expect(h.calls.some((c) => c.cmd === "dsd_test_play")).toBe(false);
    expect(onSave).not.toHaveBeenCalled();
    const levels = h.calls.filter((c) => c.cmd === "endpoint_volume_set").map((c) => c.args.level);
    expect(levels).toEqual(step === "endpoint_volume_set" ? [0.5] : []);
  });

  it("stops before restoring on unmount and never raises a quiet device for the test", async () => {
    const { ipc, start, unmount, onSave } = setup();
    ipc.volGet.mockResolvedValue(0.03);
    start();
    await screen.findByRole("dialog");
    unmount();
    await waitFor(() => expect(ipc.disarmRestore).toHaveBeenCalledTimes(1));
    expect(ipc.volSet.mock.calls).toEqual([["dac", 0.03], ["dac", 0.03]]);
    expect(ipc.testStop.mock.invocationCallOrder[0]).toBeLessThan(ipc.volSet.mock.invocationCallOrder[1]);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("cancels during setup without starting a late stream", async () => {
    const { ipc, start, unmount } = setup();
    let release!: () => void;
    ipc.volSet.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    start();
    await waitFor(() => expect(ipc.volSet).toHaveBeenCalled());
    unmount();
    release();
    await waitFor(() => expect(ipc.disarmRestore).toHaveBeenCalledTimes(1));
    expect(ipc.volSet).toHaveBeenLastCalledWith("dac", 0.45);
    expect(ipc.testPlay).not.toHaveBeenCalled();
  });

  it("leaves recovery armed if the endpoint disappears during restore", async () => {
    const { ipc, start, onToast, onSave } = setup();
    start();
    await screen.findByRole("dialog");
    ipc.volSet.mockRejectedValueOnce(new Error("disconnected"));
    fireEvent.click(screen.getByRole("button", { name: /Yes — enable DoP/ }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith(expect.stringContaining("pending")));
    expect(ipc.disarmRestore).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });
});

const lastSet = () => {
  const c = h.calls.filter((x) => x.cmd === "settings_set");
  return c.length ? (c[c.length - 1].args.settings as Record<string, unknown>) : undefined;
};
// Open the app-drawn dropdown that is labelled by the given legend text.
function openDropdownFor(labelText: string) {
  const label = screen.getByText(labelText);
  const field = label.closest("fieldset") as HTMLElement;
  const btn = within(field).getByRole("button");
  fireEvent.click(btn);
  return field;
}

// Vietnamese precomposed Latin letters (U+00C0..U+1EF9), excluding the math
// symbols × (U+00D7) and ÷ (U+00F7) which are legitimate UI glyphs.
const VIET = /[À-ÖØ-öø-ɏḀ-ỿ]/;

describe("Settings panel — English UI, working dropdowns, persistence (0.4.1)", () => {
  beforeEach(() => h.reset());
  afterEach(() => cleanup());

  it("renders an English dialog with English radios and labels", async () => {
    render(<Settings onClose={() => {}} />);
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(dialog).toBeTruthy();
    expect(within(dialog).getByText("Player backend")).toBeTruthy();
    expect(screen.getByRole("radio", { name: /foobar2000 \(requires foobar2000\)/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Lyra \(bit-perfect\)/ })).toBeTruthy();
    expect(within(dialog).getByText("Output device")).toBeTruthy();
    expect(within(dialog).getByText("Mode")).toBeTruthy();
    expect(within(dialog).getByText("DSD delivery")).toBeTruthy();
    expect(within(dialog).getByText("VU meters")).toBeTruthy();
  });

  it("contains no Vietnamese text anywhere in the panel", async () => {
    render(<Settings onClose={() => {}} />);
    await screen.findByRole("dialog", { name: "Settings" });
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "devices")).toBe(true));
    // open every dropdown so its option text is included in the scan (DSD is now
    // radios + a Test flow, not a dropdown, so it is already in the DOM text)
    for (const lbl of ["Output device", "Mode"]) {
      openDropdownFor(lbl);
    }
    const text = document.querySelector(".dialog")?.textContent ?? "";
    const offenders = [...text].filter((ch) => VIET.test(ch));
    expect(offenders, `Vietnamese chars found: ${JSON.stringify(offenders)} in: ${text}`).toEqual([]);
  });

  it("the backend radio persists via settings_set and notifies the app", async () => {
    const onBackendChange = vi.fn();
    render(<Settings onClose={() => {}} onBackendChange={onBackendChange} />);
    await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(screen.getByRole("radio", { name: /Lyra \(bit-perfect\)/ }));
    await waitFor(() => expect(lastSet()?.backend).toBe("native"));
    expect(onBackendChange).toHaveBeenCalledWith("native");
  });

  it("the Mode dropdown opens, lists English options and persists the pick", async () => {
    render(<Settings onClose={() => {}} />);
    await screen.findByRole("dialog", { name: "Settings" });
    const field = openDropdownFor("Mode");
    const opts = within(field).getAllByRole("option").map((o) => o.textContent);
    expect(opts).toEqual(["WASAPI exclusive (bit-perfect)", "WASAPI shared (not bit-perfect)"]);
    fireEvent.click(within(field).getByRole("option", { name: "WASAPI shared (not bit-perfect)" }));
    await waitFor(() => expect(lastSet()?.mode).toBe("shared"));
  });

  it("DSD delivery: Convert-to-PCM is the default; DoP opens the safe Test flow and keeps PCM on 'No'", async () => {
    render(<Settings onClose={() => {}} />);
    await screen.findByRole("dialog", { name: "Settings" });
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "devices")).toBe(true));
    // Pick a specific device so per-device DSD applies.
    const devField = openDropdownFor("Output device");
    fireEvent.click(within(devField).getByRole("option", { name: /XMOS USB DAC/ }));
    await waitFor(() => expect(lastSet()?.deviceId).toBe("dev-xmos"));

    // Two delivery radios; "Convert to PCM" is selected by default (safe).
    const pcm = screen.getByRole("radio", { name: /Convert to PCM/ });
    const dop = screen.getByRole("radio", { name: /DoP/ });
    expect((pcm as HTMLInputElement).checked).toBe(true);
    expect((dop as HTMLInputElement).checked).toBe(false);
    // DoP is not enabled until a test passes.
    expect(screen.getByText(/needs test first/)).toBeTruthy();

    // Start the Test DoP flow: it lowers the endpoint volume and plays the signal.
    fireEvent.click(screen.getByRole("button", { name: /Test DoP/ }));
    await screen.findByRole("dialog", { name: /Test DoP on this device/ });
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "dsd_test_play")).toBe(true));
    const vols = h.calls.filter((c) => c.cmd === "endpoint_volume_set");
    expect((vols.at(-1)!.args.level as number)).toBeLessThan(0.5); // lowered for the test
    // R20: a crash-safe restore is ARMED (persisted) with the original volume BEFORE
    // the volume is lowered, so a close/crash mid-test cannot leave the DAC turned down.
    const armIdx = h.calls.findIndex((c) => c.cmd === "dsd_test_arm_restore");
    const lowerIdx = h.calls.findIndex((c) => c.cmd === "endpoint_volume_set" && (c.args.level as number) < 0.5);
    expect(armIdx).toBeGreaterThanOrEqual(0);
    expect(armIdx).toBeLessThan(lowerIdx); // armed before lowering
    expect(h.calls[armIdx].args.level).toBe(0.5); // the pre-test volume
    expect(h.calls[armIdx].args.deviceId).toBe("dev-xmos");

    // Answer "No": stays on PCM, restores the volume, stops the test engine.
    fireEvent.click(screen.getByRole("button", { name: /No — keep PCM/ }));
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "dsd_test_stop")).toBe(true));
    await waitFor(() => {
      const pref = (lastSet()?.dsdDevices as Record<string, { delivery: string }>)["dev-xmos"];
      expect(pref?.delivery).toBe("pcm");
    });
    const restored = h.calls.filter((c) => c.cmd === "endpoint_volume_set").at(-1);
    expect(restored!.args.level).toBe(0.5); // original volume restored
    // R20: the volume is back, so the persisted restore is DISARMED (no stale restore
    // on the next start).
    expect(h.calls.some((c) => c.cmd === "dsd_test_disarm_restore")).toBe(true);
  });

  it("DSD delivery: 'Yes' enables DoP for this device and marks it tested", async () => {
    render(<Settings onClose={() => {}} />);
    await screen.findByRole("dialog", { name: "Settings" });
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "devices")).toBe(true));
    const devField = openDropdownFor("Output device");
    fireEvent.click(within(devField).getByRole("option", { name: /XMOS USB DAC/ }));
    await waitFor(() => expect(lastSet()?.deviceId).toBe("dev-xmos"));

    fireEvent.click(screen.getByRole("button", { name: /Test DoP/ }));
    await screen.findByRole("dialog", { name: /Test DoP on this device/ });
    fireEvent.click(screen.getByRole("button", { name: /Yes — enable DoP/ }));
    await waitFor(() => {
      const pref = (lastSet()?.dsdDevices as Record<string, { delivery: string; dopTested: boolean }>)["dev-xmos"];
      expect(pref?.delivery).toBe("dop");
      expect(pref?.dopTested).toBe(true);
    });
  });

  it("the Output-device dropdown lists probed devices and persists the pick", async () => {
    render(<Settings onClose={() => {}} />);
    await screen.findByRole("dialog", { name: "Settings" });
    await waitFor(() => expect(h.calls.some((c) => c.cmd === "devices")).toBe(true));
    const field = openDropdownFor("Output device");
    // System default + the probed XMOS DAC (with its max exclusive rate)
    const opts = within(field).getAllByRole("option").map((o) => o.textContent);
    expect(opts[0]).toBe("System default");
    expect(opts.some((o) => o?.includes("XMOS USB DAC") && o.includes("192 kHz"))).toBe(true);
    fireEvent.click(within(field).getByRole("option", { name: /XMOS USB DAC/ }));
    await waitFor(() => expect(lastSet()?.deviceId).toBe("dev-xmos"));
  });

  it("Escape closes an open dropdown but does NOT close the dialog; a second Escape does", async () => {
    const onClose = vi.fn();
    render(<Settings onClose={onClose} />);
    await screen.findByRole("dialog", { name: "Settings" });
    const field = openDropdownFor("Mode");
    expect(within(field).queryByRole("listbox")).toBeTruthy();
    // Escape while the dropdown is open: closes the list, dialog stays
    await act(async () => {
      fireEvent.keyDown(within(field).getAllByRole("option")[0], { key: "Escape" });
    });
    expect(within(field).queryByRole("listbox")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    // Escape with no dropdown open: closes the dialog
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
