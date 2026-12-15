// ux-006 review-1 — real-exe contact-sheet shots: every screen × M1/M2/M3 at the FIXED
// window size, so the whole matrix can be eyeballed in one image
// (`node tools/contact-sheet.mjs docs/benchmarks/img/ux-006-real`). Writes screenshots only.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchRealApp, findAppExe, type RealApp } from "./launch";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, "../../../docs/benchmarks/img/ux-006-real");
mkdirSync(OUT, { recursive: true });

test.skip(!findAppExe(), "app exe not built");

let app: RealApp;
let page: Page;
test.beforeAll(async () => {
  app = await launchRealApp({ embeddedFrontend: true, port: 9355 });
  page = app.page;
  await page.waitForSelector(".plhead .dd-btn", { timeout: 20_000 }).catch(() => {});
});
test.afterAll(async () => { await app?.close(); });

async function setMenu(style: "m1" | "m2" | "m3") {
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  const label = style === "m1" ? "Header icon bar" : style === "m2" ? "Bottom dock" : "Side rail";
  await page.getByRole("radio", { name: label }).check();
  await page.keyboard.press("Escape");
}

const PANELS: Array<[string, string]> = [
  ["settings", "Settings"], ["quality", "Quality"], ["library", "Library"],
  ["crossfeed", "Crossfeed"], ["replaygain", "ReplayGain"], ["signalpath", "Signal path"],
];

for (const menu of ["m1", "m2", "m3"] as const) {
  test(`real contact shots — ${menu}`, async () => {
    test.setTimeout(90_000);
    await setMenu(menu);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);
    await page.screenshot({ path: `${OUT}/${menu}-main.png` });
    // EQ overlay.
    await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
    await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
    await page.waitForTimeout(100);
    await page.screenshot({ path: `${OUT}/${menu}-eq.png` });
    for (const [key, name] of PANELS) {
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name, exact: true }).first().click();
      await page.waitForTimeout(120);
      await page.screenshot({ path: `${OUT}/${menu}-${key}.png` });
    }
    // collapsed.
    await page.keyboard.press("Escape");
    await page.locator(".drawer").click();
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${OUT}/${menu}-collapsed.png` });
    await page.locator(".drawer").click(); // re-open for the next menu
    await page.waitForTimeout(250);
  });
}
