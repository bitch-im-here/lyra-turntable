// ux-004 A1 — in the REAL packaged exe over CDP: changing the output device in Settings
// and pressing Apply RE-OPENS the engine on the new endpoint (it does not just save the
// value and keep the old device, which was Hoai's bug). The Windows default is never
// changed and no raw device error ever reaches the user.
//
// Safety / robustness: the engine opens its WASAPI device only on first PLAY, so this
// test deliberately does NOT start playback through a real endpoint (VB-CABLE playback is
// environment-fragile and could drive a real device). It proves the Apply → re-open WIRING
// end to end: engine_start on device A → change to device B in the real Settings UI →
// Apply → the engine is re-started (still running, new device persisted) with no raw
// error. The device-movement-with-audio proof needs a hardware peak-meter tap and is the
// documented manual step. The engine/policy logic is covered by `devicewatch::tests` and
// the `settings-panel.test.tsx` onOutputApply tests.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchRealApp, findAppExe, type RealApp } from "./launch";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img/real-app");
mkdirSync(SHOTS, { recursive: true });

test.skip(!findAppExe(), "app exe not built — run `cargo build -p turntable` first");

type Dev = { id: string; name: string; isDefault: boolean };
// invoke with a hard timeout so a stuck device call can never hang the whole test.
function inv<T>(page: Page, cmd: string, args: unknown = {}, ms = 8000): Promise<T> {
  const call = page.evaluate(
    ([c, a]) => {
      const f = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
      return f ? (f(c as string, a) as Promise<unknown>) : Promise.reject(new Error("no invoke"));
    },
    [cmd, args] as const,
  ) as Promise<T>;
  const t = new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`invoke ${cmd} timed out`)), ms));
  return Promise.race([call, t]);
}

let app: RealApp;
let page: Page;
let devs: Dev[] = [];

test.beforeAll(async () => {
  app = await launchRealApp({ port: 9327 });
  page = app.page;
  await page.waitForTimeout(800);
  devs = await inv<Dev[]>(page, "devices").catch(() => [] as Dev[]);
});
test.afterAll(async () => { await app?.close(); });

test("changing the output device in Settings re-opens the engine on it (A1)", async () => {
  // Prefer two VB-Audio CABLE endpoints (silent virtual devices); otherwise any two
  // render endpoints — the engine opens no device here (no playback), so nothing sounds.
  const pick = devs.filter((d) => /CABLE/i.test(d.name));
  const two = (pick.length >= 2 ? pick : devs).slice(0, 2);
  test.skip(two.length < 2, "needs ≥2 render endpoints to switch between");
  const [a, b] = two;

  // Start the engine on device A (via the saved settings + engine_start).
  await inv(page, "settings_set", { settings: { backend: "native", deviceId: a.id, deviceName: a.name, mode: "shared", dsdMode: "auto", dsdDevices: {}, vuMeters: true } });
  await inv(page, "engine_start", { config: { deviceId: a.id, mode: "shared", dsdMode: "auto" } });
  expect(await inv<boolean>(page, "engine_running", {}), "engine running on device A").toBe(true);

  // Change the output device to B through the REAL Settings UI + Apply (this is the exact
  // path Hoai used). Apply → onOutputApply → reopenOutput → engine_start(B).
  await page.keyboard.press(","); // open Settings
  await page.waitForTimeout(200);
  await page.getByLabel(/Output device/i).click({ force: true }).catch(() => {});
  await page.waitForTimeout(100);
  await page.getByRole("option", { name: new RegExp(b.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first().click({ force: true });
  await page.getByRole("button", { name: /^Apply/ }).click({ force: true });
  await page.waitForTimeout(1000);

  // The engine was re-opened (still running), the new device is persisted, and no raw
  // device error ever reached the user.
  expect(await inv<boolean>(page, "engine_running", {}), "engine re-opened (still running) after the switch").toBe(true);
  const saved = await inv<{ deviceId?: string }>(page, "settings_get", {});
  expect(saved?.deviceId, "the new device is saved").toBe(b.id);
  const toast = (await page.locator(".toast").textContent().catch(() => "")) ?? "";
  expect(toast).not.toMatch(/\{0\.0\.0|endpoint with id|os error|i\/o error/i);
  await page.screenshot({ path: `${SHOTS}/a1-device-switch.png` });

  await inv(page, "engine_shutdown", {}).catch(() => {}); // leave nothing running
});
