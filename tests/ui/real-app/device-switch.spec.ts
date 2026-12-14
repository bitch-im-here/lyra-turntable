// ux-004 A1 — in the REAL packaged exe over CDP: changing the output device in Settings
// and pressing Apply RE-OPENS the engine on the NEW endpoint, keeping the user's position.
// Hoai's bug: she picked a device, the setting saved and the engine kept running, but the
// SOUND stayed on the old endpoint. So this test proves the thing that was wrong — which
// endpoint the engine has OPEN — two ways:
//   1. the app's own truthful snapshot `engine_status.openDeviceId` (the id the WASAPI
//      output actually opened, not the saved setting), and
//   2. INDEPENDENTLY from the Windows side: `endpoint_session.ps1` enumerates the audio
//      sessions on each endpoint and confirms turntable.exe has an ACTIVE render session on
//      endpoint B and not on A.
//
// Safety: only VB-Audio CABLE endpoints (virtual, silent unless something records CABLE
// Output) — never Hoai's Senary speakers/headphones; the Windows default is never changed.
import { test, expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchRealApp, findAppExe, type RealApp } from "./launch";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img/real-app");
const SESSION_PS1 = resolve(HERE, "../../../tools/cc/endpoint_session.ps1");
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

// Audio sessions on `endpointId` as parsed rows { pid, state, peak }.
function sessionsOn(endpointId: string): { pid: number; state: number; peak: number }[] {
  const out = execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SESSION_PS1, "-Id", endpointId], {
    encoding: "utf8", timeout: 20_000,
  });
  return out.split(/\r?\n/).map((l) => l.match(/^(\d+) state=(-?\d+) peak=([\d.]+)/)).filter(Boolean).map((m) => ({
    pid: Number(m![1]), state: Number(m![2]), peak: Number(m![3]),
  }));
}
const activeForPid = (endpointId: string, pid: number) => sessionsOn(endpointId).some((s) => s.pid === pid && s.state === 1);
// Each PowerShell call recompiles the COM shim (~1.5 s), so poll it sparingly.
async function waitActive(endpointId: string, pid: number, tries = 5): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (activeForPid(endpointId, pid)) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

// A real, audible 30 s tone WAV (so the endpoint peak meter can corroborate too). Safe:
// it only ever plays on a silent VB-CABLE endpoint.
function toneWav(path: string, seconds = 30, freq = 440, sr = 48_000): void {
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
  app = await launchRealApp({ port: 9327 });
  page = app.page;
  await page.waitForTimeout(800);
  const devs = await inv<Dev[]>(page, "devices").catch(() => [] as Dev[]);
  cables = devs.filter((d) => /CABLE/i.test(d.name));
});
test.afterAll(async () => { await app?.close(); });

test("re-opens the stream on the chosen device, keeping position (A1)", async () => {
  test.setTimeout(240_000); // the Windows COM session checks recompile a C# shim each call
  test.skip(cables.length < 2, "needs ≥2 VB-Audio CABLE endpoints to switch safely (silent)");
  const pid = app.proc.pid!;
  const [a, b] = cables;

  // Play a tone on cable A via the real IPC (no UI click that could race the window).
  const dir = mkdtempSync(join(tmpdir(), "lyra-a1-"));
  const file = join(dir, "tone.wav");
  toneWav(file);
  await inv(page, "settings_set", { settings: { backend: "native", deviceId: a.id, deviceName: a.name, mode: "shared", dsdMode: "auto", dsdDevices: {}, vuMeters: true } });
  await inv(page, "engine_start", { config: { deviceId: a.id, mode: "shared", dsdMode: "auto" } });
  const pl = await inv<{ id: string }[]>(page, "playlists_list", {}).then((l) => l[0]?.id);
  await inv(page, "playlists_add", { id: pl, paths: [file] });
  await inv(page, "engine_send", { cmd: { type: "setQueue", paths: [file] } });
  await inv(page, "engine_send", { cmd: { type: "playAt", index: 0 } });

  // Play well past 3 s on cable A, so that after the switch a KEPT position (~posBefore +
  // a little) is clearly distinguishable from a RESTART at 0 (which would be ~0 + the small
  // settle), regardless of real-time advance.
  await expect.poll(async () => (await inv<Status>(page, "engine_status", {})).positionMs, { timeout: 20_000, intervals: [250] }).toBeGreaterThan(3000);
  const onA = await inv<Status>(page, "engine_status", {});
  expect(onA.state, "playing on A").toBe("playing");
  expect(onA.openDeviceId, "engine actually opened cable A").toBe(a.id);
  // Independent Windows-side proof: turntable.exe has an ACTIVE session on A.
  expect(await waitActive(a.id, pid), "active render session on A").toBe(true);

  const posBefore = onA.positionMs;

  // Switch the output to cable B through the REAL Settings UI + Apply (the exact path Hoai used).
  await page.keyboard.press(","); // open Settings
  await page.waitForTimeout(250);
  await page.getByLabel(/Output device/i).click({ force: true }).catch(() => {});
  await page.waitForTimeout(100);
  await page.getByRole("option", { name: new RegExp(b.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first().click({ force: true });
  await page.getByRole("button", { name: /^Apply/ }).click({ force: true });

  // The engine RE-OPENED on cable B (truthful self-report).
  await expect.poll(async () => (await inv<Status>(page, "engine_status", {})).openDeviceId, { timeout: 15_000, intervals: [300] }).toBe(b.id);
  // Let the re-open settle: the resume seeks back to the kept position once the new track
  // is playing. Give it ~2.5 s, then the position must be PAST posBefore — only possible if
  // it resumed near posBefore and kept advancing. A restart-at-0 would be ~2.5 s here, i.e.
  // BELOW posBefore (which is > 3 s), so this distinguishes "kept" from "restarted".
  await page.waitForTimeout(2500);
  const onB = await inv<Status>(page, "engine_status", {});
  expect(onB.state, "still playing after the switch").toBe("playing");
  expect(onB.openDeviceId, "engine actually opened cable B").toBe(b.id);
  expect(onB.positionMs, `position kept (was ${posBefore}ms, now ${onB.positionMs}ms — a restart would be ~2500ms)`).toBeGreaterThan(posBefore);

  // Independent Windows-side proof: the ACTIVE render session is now on B, not A.
  expect(await waitActive(b.id, pid), "active render session moved to B").toBe(true);
  expect(activeForPid(a.id, pid), "no active session left on A").toBe(false);

  // The "Playing on …" line in Settings names cable B (UI tells the truth).
  await expect(page.locator(".set-playing-on")).toContainText(b.name.slice(0, 8), { timeout: 5_000 });

  // No raw device error ever reached the user.
  // No raw device error ever reached the user (read the toast only if one is present —
  // textContent() auto-waits for the element, which would hang when there is no toast).
  const toast = (await page.locator(".toast").count()) ? await page.locator(".toast").first().textContent({ timeout: 1000 }).catch(() => "") : "";
  expect(toast ?? "").not.toMatch(/\{0\.0\.0|endpoint with id|os error|i\/o error/i);
  await page.screenshot({ path: `${SHOTS}/a1-device-switch.png` });

  await inv(page, "engine_shutdown", {}).catch(() => {}); // leave no cable streaming
});

// Hardware device-REMOVAL during playback (unplug the real DAC) stays a documented manual
// step — we never change the Windows default or drive Hoai's Senary endpoints from a test.
test.skip("device removed during playback (manual/hardware)", async () => {
  // Manual: play on the Senary endpoint, physically unplug → friendly pause notice, no raw
  // id; replug → auto-return. Default-follow is covered by devicewatch::tests (no simulation).
});
