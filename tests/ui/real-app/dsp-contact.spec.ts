// dsp-ui-001 — capture the three DSP panels (Crossfeed / ReplayGain / Signal path) in
// each menu style (M1 header bar / M2 bottom dock / M3 side rail) from the REAL exe, for
// the contact sheet the release gate requires. A tone plays on a silent VB-CABLE endpoint
// (when present) so the Signal path is populated; otherwise the panels still render.
import { test, expect, type Page } from "@playwright/test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchRealApp, findAppExe, type RealApp } from "./launch";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img/real-app/dsp");
mkdirSync(SHOTS, { recursive: true });

test.skip(!findAppExe(), "app exe not built");

type Dev = { id: string; name: string };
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
function toneWav(path: string, seconds = 20, sr = 48_000): void {
  const n = sr * seconds;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 9000), 44 + i * 2);
  writeFileSync(path, b);
}

let app: RealApp;
let page: Page;

test.beforeAll(async () => {
  app = await launchRealApp({ port: 9333 });
  page = app.page;
  await page.waitForTimeout(800);
});
test.afterAll(async () => { await app?.close(); });

const MENUS: { radio: string; tag: string }[] = [
  { radio: "Header icon bar", tag: "m1" },
  { radio: "Bottom dock", tag: "m2" },
  { radio: "Side rail", tag: "m3" },
];
const PANELS: { key: string; region: string; tag: string }[] = [
  { key: "2", region: "Crossfeed", tag: "crossfeed" },
  { key: "3", region: "ReplayGain", tag: "replaygain" },
  { key: "4", region: "Signal path", tag: "signal-path" },
];

test("capture the 3 DSP panels × M1/M2/M3 from the real exe", async () => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1100, height: 760 });
  await page.waitForTimeout(400);

  // Play a tone on a cable (if one exists) so the Signal path is populated.
  const cables = (await inv<Dev[]>(page, "devices").catch(() => [])).filter((d) => /CABLE/i.test(d.name));
  if (cables.length) {
    const cab = cables[0];
    const dir = mkdtempSync(join(tmpdir(), "lyra-contact-"));
    const tone = join(dir, "tone.wav");
    toneWav(tone);
    await inv(page, "settings_set", { settings: { backend: "native", deviceId: cab.id, deviceName: cab.name, mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true } });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(800);
    await inv(page, "engine_start", { config: { deviceId: cab.id, mode: "exclusive", dsdMode: "auto" } });
    const pl = await inv<{ id: string }[]>(page, "playlists_list", {}).then((l) => l[0]?.id);
    await inv(page, "playlists_add", { id: pl, paths: [tone] });
    await inv(page, "engine_send", { cmd: { type: "setQueue", paths: [tone] } });
    await inv(page, "engine_send", { cmd: { type: "playAt", index: 0 } });
    await page.waitForTimeout(1000);
  }

  for (const menu of MENUS) {
    // Set the menu style via the real Settings → Appearance radio.
    await page.getByRole("button", { name: "Settings" }).first().click();
    await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
    await page.getByRole("radio", { name: menu.radio, exact: true }).check();
    await page.waitForTimeout(250);
    await page.keyboard.press("Escape");
    for (const panel of PANELS) {
      await page.keyboard.press(panel.key);
      await expect(page.getByRole("region", { name: panel.region })).toBeVisible();
      await page.waitForTimeout(250);
      await page.screenshot({ path: `${SHOTS}/${menu.tag}-${panel.tag}.png` });
    }
    await page.keyboard.press("Escape");
  }
  await inv(page, "engine_shutdown", {}).catch(() => {});
});
