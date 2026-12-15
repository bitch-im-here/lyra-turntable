// ux-005 — generate the browser (mocked-engine) contact-sheet shots: every screen ×
// menu style across the size matrix, so the proportional layout can be eyeballed in one
// image (`node tools/contact-sheet.mjs docs/benchmarks/img/ux-005`). Not an assertion
// spec — it only writes screenshots (always "passes").
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, "../../../docs/benchmarks/img/ux-005");
mkdirSync(OUT, { recursive: true });
const URL = "/tests/ui/e2e/index.html";

async function load(page: Page) {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
  await page.evaluate(() =>
    (window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine({
      kind: "track", path: "C:/music/Album/Co La.flac", title: "Cò Lả Remix Yanbi , Yến Lê", artist: "Yến Lê", album: "Remix", durationSeconds: 254, source: "FLAC",
    }),
  );
  await page.evaluate(() => (window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine({ kind: "state", state: "playing" }));
}

async function setMenu(page: Page, style: "m1" | "m2" | "m3") {
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  const label = style === "m1" ? "Header icon bar" : style === "m2" ? "Bottom dock" : "Side rail";
  await page.getByRole("radio", { name: label }).check();
  await page.keyboard.press("Escape");
}

const SIZES = [
  { name: "min", width: 800, height: 680 },
  { name: "default", width: 1180, height: 760 },
  { name: "1920", width: 1920, height: 1080 },
];

for (const menu of ["m1", "m2", "m3"] as const) {
  test(`contact shots — ${menu}`, async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 760 });
    await load(page);
    await setMenu(page, menu);

    // main (playlist) at every size — shows uniform scaling with no reflow.
    for (const s of SIZES) {
      await page.setViewportSize({ width: s.width, height: s.height });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(80);
      await page.screenshot({ path: `${OUT}/${menu}-main-${s.name}.png` });
    }
    // EQ, Settings, Library at the default size.
    await page.setViewportSize({ width: 1180, height: 760 });
    await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
    await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
    await page.waitForTimeout(80);
    await page.screenshot({ path: `${OUT}/${menu}-eq-default.png` });
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Settings" }).first().click();
    await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
    await page.waitForTimeout(80);
    await page.screenshot({ path: `${OUT}/${menu}-settings-default.png` });
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Library" }).first().click();
    await page.waitForTimeout(120);
    await page.screenshot({ path: `${OUT}/${menu}-library-default.png` });
    // collapsed playlist (drawer) at default — handle stays attached, no empty band.
    await page.keyboard.press("Escape");
    await page.locator(".drawer").click();
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${OUT}/${menu}-collapsed-default.png` });
  });
}
