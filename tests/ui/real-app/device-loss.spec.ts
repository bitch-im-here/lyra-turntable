// ux-005 — device loss / return in the REAL exe over CDP (Hoai's decision, ROADMAP
// 2026-12-14). The engine plays for real; unplug/replug is simulated ONLY through the
// watcher's notifier seam (`devicewatch_simulate`, live only under LYRA_E2E=1): it feeds
// the same channel the IMMNotificationClient feeds and marks the endpoint "absent" for
// device resolution. No real device is ever disabled and the Windows default is never
// changed.
//
//   cable A = the chosen device ("headphones"), cable B = "what is available now".
//   1. A unplugged while playing → paused (engine paused, UI "Paused", friendly toast)
//   2. Play while A is still gone → plays on B, at the kept place
//   3. A plugged in while playing on B → switches to A now, keeps playing + place
//   4. A unplugged again, then plugged back while paused by the unplug → resumes on A
//
// Safety: only VB-Audio CABLE endpoints (silent unless something records CABLE Output).
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchRealApp, findAppExe, type RealApp } from "./launch";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img/real-app");
mkdirSync(SHOTS, { recursive: true });

test.skip(!findAppExe(), "app exe not built — run `cargo build -p turntable` first");

type Dev = { id: string; name: string; isDefault: boolean };
type Status = { running: boolean; openDeviceId: string; openDeviceName: string; state: string; positionMs: number };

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
const status = (page: Page) => inv<Status>(page, "engine_status", {});

function toneWav(path: string, seconds = 60, freq = 440, sr = 48_000): void {
  const n = sr * seconds;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sr) * 16000), 44 + i * 2);
  writeFileSync(path, b);
}

let app: RealApp;
let page: Page;
let cables: Dev[] = [];

test.beforeAll(async () => {
  app = await launchRealApp({ port: 9331 });
  page = app.page;
  await page.waitForTimeout(800);
  const devs = await inv<Dev[]>(page, "devices").catch(() => [] as Dev[]);
  cables = devs.filter((d) => /CABLE/i.test(d.name));
});
test.afterAll(async () => {
  await inv(page, "engine_shutdown", {}).catch(() => {}); // leave no cable streaming
  await app?.close();
});

test("unplug pauses, Play uses what is available, replug switches back / resumes (rules 1–4)", async () => {
  test.setTimeout(180_000);
  test.skip(cables.length < 2, "needs ≥2 VB-Audio CABLE endpoints (silent) to simulate safely");
  const [a, b] = cables;
  const log: string[] = [];
  const note = (s: string) => { log.push(s); console.log(s); };

  // Chosen device = cable A (saved in Rust settings AND the webview mirror the restart reads).
  const settings = { backend: "native", deviceId: a.id, deviceName: a.name, mode: "shared", dsdMode: "auto", dsdDevices: {}, vuMeters: true };
  await inv(page, "settings_set", { settings });
  await page.evaluate((s) => localStorage.setItem("tt.settings", JSON.stringify(s)), settings);

  const dir = mkdtempSync(join(tmpdir(), "lyra-ux005-"));
  const file = join(dir, "tone.wav");
  toneWav(file);
  const pl = await inv<{ id: string }[]>(page, "playlists_list", {}).then((l) => l[0]?.id);
  await inv(page, "playlists_add", { id: pl, paths: [file] });
  await inv(page, "engine_start", { config: { deviceId: a.id, mode: "shared", dsdMode: "auto" } });
  await inv(page, "engine_send", { cmd: { type: "setQueue", paths: [file] } });
  await inv(page, "engine_send", { cmd: { type: "playAt", index: 0 } });
  await expect.poll(async () => (await status(page)).positionMs, { timeout: 20_000, intervals: [250] }).toBeGreaterThan(4000);
  const s0 = await status(page);
  expect(s0.openDeviceId, "playing on A").toBe(a.id);
  note(`start: on A, state=${s0.state}, pos=${s0.positionMs}ms`);

  // --- Rule 1: A unplugged while playing → paused ---------------------------------
  await inv(page, "devicewatch_simulate", { kind: "gone", id: a.id, fallbackId: b.id });
  await expect.poll(async () => (await status(page)).state, { timeout: 5000, intervals: [100] }).not.toBe("playing");
  await expect(page.locator("p.kicker").first()).toHaveText("Paused", { timeout: 5000 });
  await expect(page.locator(".toast").first()).toContainText("disconnected", { timeout: 5000 });
  const s1 = await status(page);
  // The place is kept: wait a bit — a paused engine does not advance.
  await page.waitForTimeout(1500);
  const s1b = await status(page);
  expect(s1b.positionMs, "paused: position does not advance").toBeLessThanOrEqual(s1.positionMs + 100);
  note(`rule 1: paused (engine ${s1b.state}) at ${s1.positionMs}ms; toast ok`);
  await page.screenshot({ path: `${SHOTS}/ux005-1-unplugged-paused.png` });

  // --- Rule 2: Play while A is still gone → plays on B at the kept place ------------
  const kept = s1.positionMs;
  await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
  await expect.poll(async () => (await status(page)).openDeviceId, { timeout: 15_000, intervals: [250] }).toBe(b.id);
  await expect.poll(async () => (await status(page)).state, { timeout: 10_000, intervals: [200] }).toBe("playing");
  await page.waitForTimeout(1500);
  const s2 = await status(page);
  expect(s2.positionMs, `kept place on B (was ${kept}ms; a restart would be ~1500ms)`).toBeGreaterThan(kept);
  const t2 = (await page.locator(".toast").first().textContent().catch(() => "")) ?? "";
  expect(t2).not.toMatch(/\{0\.0\.0|endpoint with id|os error|error/i);
  note(`rule 2: playing on B at ${s2.positionMs}ms (kept ${kept}ms); toast "${t2.trim()}"`);
  await page.screenshot({ path: `${SHOTS}/ux005-2-play-on-available.png` });

  // --- Rule 3: A plugged in while playing on B → switch now, keep playing + place ----
  const before3 = (await status(page)).positionMs;
  await inv(page, "devicewatch_simulate", { kind: "active", id: a.id });
  await expect.poll(async () => (await status(page)).openDeviceId, { timeout: 15_000, intervals: [250] }).toBe(a.id);
  await expect.poll(async () => (await status(page)).state, { timeout: 10_000, intervals: [200] }).toBe("playing");
  await page.waitForTimeout(1500);
  const s3 = await status(page);
  expect(s3.positionMs, `kept place on A (was ${before3}ms)`).toBeGreaterThan(before3);
  await expect(page.locator(".toast").first()).toContainText("is back");
  note(`rule 3: switched to A, playing at ${s3.positionMs}ms (was ${before3}ms)`);

  // --- Rule 4: unplug A again, then plug it back → resume on A ----------------------
  await inv(page, "devicewatch_simulate", { kind: "gone", id: a.id, fallbackId: b.id });
  await expect(page.locator("p.kicker").first()).toHaveText("Paused", { timeout: 5000 });
  const kept4 = (await status(page)).positionMs;
  await page.waitForTimeout(1500);
  await inv(page, "devicewatch_simulate", { kind: "active", id: a.id });
  await expect.poll(async () => (await status(page)).state, { timeout: 15_000, intervals: [200] }).toBe("playing");
  await page.waitForTimeout(1500);
  const s4 = await status(page);
  expect(s4.openDeviceId, "resumed on A").toBe(a.id);
  expect(s4.positionMs, `resumed at the kept place (was ${kept4}ms)`).toBeGreaterThan(kept4);
  await expect(page.locator("p.kicker").first()).toHaveText("Now playing");
  note(`rule 4: resumed on A at ${s4.positionMs}ms (kept ${kept4}ms)`);
  await page.screenshot({ path: `${SHOTS}/ux005-4-replug-resumed.png` });

  const out = resolve(HERE, "../../../target/cc-runs/ux-005");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "real-app-device-loss.log"), log.join("\n") + "\n", "utf8");
});
