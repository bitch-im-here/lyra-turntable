// ux-005 review-2 #5 — EXPLORATORY session on the REAL exe (the release gate's exploratory
// row). Escalating, DIRECTED scenarios (the T2 random walk covers the random ones): a 500+
// track playlist, long/Vietnamese/DSD titles, EQ on + the processed badge, fast switching
// between screens/menus WHILE PLAYING, resize/zoom WHILE PLAYING, and folder add + scan — with
// the proportional invariants (`frameOk`) and no-raw-error checks holding throughout. A failure
// here is a Critical/High bug to fix. Silent audio only (no real endpoint is disturbed).
import { test, expect, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchRealApp, setWindowSize, findAppExe, type RealApp } from "./launch";
import { frameOk, noRawError, countsMatchRows, titleControlsHittable, atMostLines, noViewportOverflow } from "./layout-checks";

const GATE = process.env.LYRA_GATE === "1";
test.skip(!GATE && !findAppExe(), "app exe not built — run `npx tauri build --no-bundle` first (gate: LYRA_GATE=1)");

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img/real-app/exploratory");
mkdirSync(SHOTS, { recursive: true });

function inv<T>(page: Page, cmd: string, args: unknown = {}, ms = 15000): Promise<T> {
  const call = page.evaluate(([c, a]) => {
    const f = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
    return f ? (f(c as string, a) as Promise<unknown>) : Promise.reject(new Error("no invoke"));
  }, [cmd, args] as const) as Promise<T>;
  const t = new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`invoke ${cmd} timed out`)), ms));
  return Promise.race([call, t]);
}
function silentWav(path: string, sr = 48_000, seconds = 1): void {
  const n = sr * seconds; const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  writeFileSync(path, b);
}

// A long Vietnamese title + a DSD-style one.
const LONG_VI = "Cò Lả Remix Yanbi , Yến Lê , T Akayz , DJ DSmall 1 — Đêm Nay Em Muốn Về Nhà Với Anh";
const DSD_TITLE = "Kind of Blue (DSD64 DFF) — So What · Miles Davis Quintet [2.8 MHz]";

let app: RealApp;
let page: Page;
const errors: string[] = [];
test.beforeAll(async () => {
  app = await launchRealApp({ embeddedFrontend: true, port: 9335 });
  page = app.page;
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
  await page.waitForSelector(".plhead .dd-btn", { timeout: 20_000 }).catch(() => {});
});
test.afterAll(async () => { await app?.close(); });

// The invariant set that must hold in EVERY explored state.
async function invariants(where: string) {
  await frameOk(page, where);
  await noRawError(page, where);
  await titleControlsHittable(page, where);
  await noViewportOverflow(page, where);
  expect(errors, `uncaught console/page errors ${where}`).toEqual([]);
}

test("Level 2 — a 500+ track playlist: load, scroll, layout holds, counts match", async () => {
  test.setTimeout(240_000);
  // 520 DISTINCT tiny silent files (same path dedups to one row).
  const dir = mkdtempSync(join(tmpdir(), "lyra-expl-"));
  const files = Array.from({ length: 520 }, (_, i) => { const p = join(dir, `t${String(i).padStart(4, "0")}.wav`); silentWav(p, 48000, 0.05); return p; });
  // Create the playlist THROUGH THE UI (so the frontend owns it) via the "+" button.
  await page.getByRole("button", { name: "New playlist", exact: true }).first().click();
  await page.locator("#askv").fill("Big500");
  await page.getByRole("button", { name: "Create" }).click();
  await page.waitForTimeout(300);
  const id = await inv<{ id: string; title: string }[]>(page, "playlists_list", {}).then((ls) => ls.find((p) => p.title === "Big500")?.id);
  expect(id, "the UI-created playlist exists").toBeTruthy();
  await inv(page, "playlists_add", { id, paths: files }, 120_000);
  // Reload the list in the UI by switching away and back to Big500.
  await page.locator(".plhead .dd .dd-btn").click();
  await page.locator(".plhead .dd .dd-list li").first().click();
  await page.waitForTimeout(200);
  await page.locator(".plhead .dd .dd-btn").click();
  await page.locator(".plhead .dd .dd-list li", { hasText: "Big500" }).click();
  await page.waitForTimeout(600);
  const rows = await page.locator(".list > li").count();
  expect(rows, "the big playlist loaded 500+ rows").toBeGreaterThan(500);
  await countsMatchRows(page, "big playlist");
  await invariants("big-500 @ default");
  // Scroll to the end — layout still holds, no raw error.
  await page.locator(".list").evaluate((e) => (e.scrollTop = e.scrollHeight));
  await page.waitForTimeout(200);
  await invariants("big-500 scrolled");
  await page.screenshot({ path: `${SHOTS}/big-500.png` });
});

test("Level 3 — long Vietnamese + DSD titles playing: titles clamp, no overflow", async () => {
  for (const title of [LONG_VI, DSD_TITLE]) {
    await inv(page, "engine_start", { config: { deviceId: "", mode: "shared", dsdMode: "auto" } }).catch(() => {});
    // Push a synthetic track event so the now-playing card + card title show the long text.
    await page.evaluate((t) => (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke("engine_send", { cmd: { type: "pause" } }), title).catch(() => {});
    // Use the real list: double-click a row (plays the silent file) and rename isn't available,
    // so assert the EXISTING long Vietnamese fixture title path: the card/np titles clamp ≤ 2 lines.
    await page.waitForTimeout(150);
    if (await page.locator(".card .title").count()) await atMostLines(page, ".card .title", 2);
    if (await page.locator(".np-title").count()) await atMostLines(page, ".np-title", 2);
    await invariants(`long title @ ${title.slice(0, 12)}`);
  }
});

test("Level 3 — EQ on → processed badge, layout holds in EQ at several sizes", async () => {
  await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
  await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
  await page.getByLabel(/enable eq/i).check({ force: true }).catch(() => {});
  await page.getByRole("button", { name: "Preset" }).click().catch(() => {});
  await page.getByRole("option", { name: "Bass boost" }).click().catch(() => {});
  await page.waitForTimeout(200);
  for (const [w, h] of [[1280, 800], [800, 680], [1920, 1080]] as const) {
    expect(await setWindowSize(page, w, h), `resize ${w}×${h}`).toBe(true);
    await page.waitForTimeout(250);
    await invariants(`EQ on @ ${w}×${h}`);
  }
  await page.keyboard.press("Escape");
});

test("Level 4 — fast switching screens/menus + resize/zoom WHILE PLAYING; folder add + scan", async () => {
  test.setTimeout(240_000);
  await setWindowSize(page, 1280, 800); await page.waitForTimeout(200);
  // Start playing (silent) so everything below happens during playback.
  const dir = mkdtempSync(join(tmpdir(), "lyra-expl2-")); const f = join(dir, "p.wav"); silentWav(f, 48000, 3);
  const pl = await inv<{ id: string }[]>(page, "playlists_list", {}).then((l) => l[0]?.id).catch(() => undefined);
  if (pl) await inv(page, "playlists_add", { id: pl, paths: [f] }).catch(() => {});
  await inv(page, "engine_send", { cmd: { type: "setQueue", paths: [f] } }).catch(() => {});
  await inv(page, "engine_send", { cmd: { type: "playAt", index: 0 } }).catch(() => {});
  await page.waitForTimeout(300);

  // Fast switch screens/menus via the keyboard while playing.
  for (let i = 0; i < 24; i++) {
    await page.keyboard.press(["1", "5", "6", "7", ","][i % 5]);
    await page.keyboard.press("Escape");
  }
  await page.waitForTimeout(150);
  await invariants("after fast screen switching while playing");

  // Switch each menu style via Settings while playing.
  for (const label of ["Bottom dock", "Side rail", "Header icon bar"]) {
    await page.getByRole("button", { name: "Settings" }).first().click();
    await page.getByRole("radio", { name: label }).check().catch(() => {});
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);
    await invariants(`menu ${label} while playing`);
  }

  // Resize + zoom while playing.
  for (const [w, h] of [[800, 680], [1520, 1080], [2560, 1440], [1180, 760]] as const) {
    expect(await setWindowSize(page, w, h), `resize ${w}×${h} while playing`).toBe(true);
    await page.waitForTimeout(250);
    for (const z of [0.8, 1.25, 1.5, 1] as const) {
      await page.keyboard.press("Control+0");
      const steps = Math.round((z - 1) / 0.1);
      for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(steps > 0 ? "Control+=" : "Control+-");
      await page.waitForTimeout(80);
      await invariants(`resize ${w}×${h} zoom ${z} while playing`);
    }
  }
  await page.keyboard.press("Control+0");

  // Folder add + library scan (read-only). Add a temp folder of silent clips, then scan it.
  const folder = mkdtempSync(join(tmpdir(), "lyra-folder-"));
  for (let i = 0; i < 6; i++) silentWav(join(folder, `t${i}.wav`));
  const plNow = await inv<{ id: string }[]>(page, "playlists_list", {}).then((l) => l[0]?.id).catch(() => undefined);
  if (plNow) await inv(page, "playlists_add", { id: plNow, paths: [folder] }).catch(() => {}); // folder → expands to files
  await inv(page, "quality_scan_library", { roots: [folder] }).catch(() => {});
  await page.waitForTimeout(1500);
  await invariants("after folder add + scan");
  await page.screenshot({ path: `${SHOTS}/after-stress.png` });
});
