// menu-001 — real-window screenshots WITH real corpus data (a loaded playlist, a
// playing track, and a real library scan), so the quality charts render real
// A1/A2/A3 + B1/B2/B3 data. Laptop-only (needs the exe + the read-only corpus);
// skipped elsewhere. Output: docs/benchmarks/img/menu-001/*.
import { test, expect, type Page } from "@playwright/test";
import { launchRealApp, findAppExe, type RealApp } from "./launch";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img/menu-001");
const CORPUS = "C:/SoulSeek_Music/complete";
const AUDIO = /\.(flac|mp3|m4a|wav|aac|ogg|aiff?)$/i;

function collect(dir: string, out: string[], cap: number): void {
  if (out.length >= cap) return;
  let ents: string[] = [];
  try { ents = readdirSync(dir); } catch { return; }
  for (const e of ents) {
    if (out.length >= cap) return;
    const p = join(dir, e);
    let s; try { s = statSync(p); } catch { continue; }
    if (s.isDirectory()) collect(p, out, cap);
    else if (AUDIO.test(e)) out.push(p.replace(/\\/g, "/"));
  }
}

const haveCorpus = existsSync(CORPUS);
test.skip(!findAppExe() || !haveCorpus, "needs the built exe + the local corpus");

let app: RealApp; let page: Page; let files: string[] = [];
test.beforeAll(async () => {
  files = []; collect(CORPUS, files, 28);
  app = await launchRealApp({ port: 9377 });
  page = app.page;
});
test.afterAll(async () => { await app?.close(); });

const inv = (page: Page, cmd: string, args: Record<string, unknown>) =>
  page.evaluate(([c, a]) => (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke(c as string, a), [cmd, args] as const);

async function setChart(page: Page, label: string) {
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  await page.getByRole("radio", { name: label, exact: true }).check();
}

test("capture the menu-001 screens with real data", async () => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(800);

  // Load ~50 corpus files into the shown playlist, then play the first.
  const sel = await page.evaluate(() => {
    const el = document.querySelector(".pl .dd-val, .plhead .dd-val");
    return el?.textContent ?? "";
  });
  expect(files.length).toBeGreaterThan(5);
  const pls = (await inv(page, "playlists_list", {})) as { id: string; title: string }[];
  const def = pls.find((p) => /default/i.test(p.title)) ?? pls[0];
  await inv(page, "playlists_add", { id: def.id, paths: files });
  await page.waitForTimeout(400);
  // Mark the Default playlist "touched" so the startup pass does not clear our added
  // files on reload. fix/ux-001 R5 moved this flag from localStorage to settings.json
  // via the `default_touched_set` command — use that (the old localStorage flag is now
  // ignored, so without this the seeded files are cleared and nothing plays).
  await inv(page, "default_touched_set", { touched: true });
  await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForTimeout(1200);
  // play the first row
  const firstRow = page.locator(".list .row").first();
  if (await firstRow.count()) await firstRow.dblclick({ force: true });
  await page.waitForTimeout(2500); // let the track start + analysis warm

  await page.screenshot({ path: `${SHOTS}/01-main-m1.png` });

  // Settings
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/02-settings.png` });

  // Quality — default A2 + A3 (real analysis of the playing file)
  await page.getByRole("button", { name: /Quality/ }).click();
  await expect(page.getByRole("region", { name: "Audio quality" })).toBeVisible();
  await expect(page.locator(".q-ruler")).toBeVisible({ timeout: 40_000 }); // analysis done
  await expect(page.locator(".q-spectrum")).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/03-quality-a2.png` });

  // Quality A1 spectrogram
  await setChart(page, "Spectrogram");
  await page.getByRole("button", { name: /Quality/ }).click();
  await expect(page.locator(".q-spectrogram")).toBeVisible({ timeout: 40_000 });
  await page.screenshot({ path: `${SHOTS}/03b-quality-a1.png` });

  // Quality A3 ruler only
  await setChart(page, "Frequency + bit ruler");
  await page.getByRole("button", { name: /Quality/ }).click();
  await expect(page.locator(".q-ruler")).toBeVisible({ timeout: 40_000 });
  await page.screenshot({ path: `${SHOTS}/03c-quality-a3.png` });
  // restore A2
  await setChart(page, "Average spectrum");

  // Start (or wait for) a library scan of the corpus. The open Library panel may
  // auto-scan on mount, so a second explicit start races with "a scan is already in
  // progress" — start only when idle, and tolerate the race either way.
  const scanLibrary = async () => {
    const scanning = async () => (await inv(page, "quality_scanning", {})) === true;
    if (!(await scanning())) await inv(page, "quality_scan_library", { roots: files }).catch(() => {});
    await expect.poll(scanning, { timeout: 180_000, intervals: [1500] }).toBe(false);
  };

  // Library — B1 donut + B3 worst-first.
  await page.getByRole("button", { name: /Library/ }).click();
  await expect(page.getByRole("region", { name: "Library quality" })).toBeVisible();
  await scanLibrary();
  await expect(page.locator(".q-donut")).toBeVisible({ timeout: 120_000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/04-library-b1.png` });

  // Library B2 scatter. Switching chart style re-mounts the panel (fresh scan state);
  // the cache makes a re-scan near-instant (scanLibrary tolerates the auto-scan race).
  await setChart(page, "Declared-vs-real scatter");
  await page.getByRole("button", { name: /Library/ }).click();
  await scanLibrary();
  await expect(page.locator(".q-scatter")).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(3500); // lazily fetches per-file detail (cached)
  await page.screenshot({ path: `${SHOTS}/04b-library-b2.png` });
  await setChart(page, "Verdict donut");

  // coming-soon
  await page.getByRole("button", { name: /Crossfeed/ }).click();
  await expect(page.getByRole("region", { name: "Crossfeed" })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/05-coming-soon.png` });

  // M2 dock + M3 rail
  await page.getByRole("button", { name: "Settings" }).first().click();
  await page.getByRole("radio", { name: "Bottom dock" }).check();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${SHOTS}/06-menu-m2.png` });
  await page.getByRole("radio", { name: "Side rail" }).check();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${SHOTS}/07-menu-m3.png` });
  await page.getByRole("radio", { name: "Header icon bar" }).check();

  // playlist (back), with tracks loaded
  await page.getByRole("button", { name: /Playlists/ }).click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${SHOTS}/08-playlist.png` });
});
