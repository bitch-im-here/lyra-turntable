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

// ux-006 review-1: fixed window size (1180×760) + the small-work-area fallback (1280×680).
const SIZES = [
  { name: "default", width: 1180, height: 760 },
  { name: "small", width: 1280, height: 680 },
];
// Every screen × M1/M2/M3 at the fixed size (opened via the feature buttons).
const PANELS: Array<[string, RegExp | string]> = [
  ["settings", "Settings"], ["quality", "Quality"], ["library", "Library"],
  ["crossfeed", "Crossfeed"], ["replaygain", "ReplayGain"], ["signalpath", "Signal path"],
];

for (const menu of ["m1", "m2", "m3"] as const) {
  test(`contact shots — ${menu}`, async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 760 });
    await load(page);
    await setMenu(page, menu);

    // main (playlist) at the fixed size and the small-work-area fallback.
    for (const s of SIZES) {
      await page.setViewportSize({ width: s.width, height: s.height });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(80);
      await page.screenshot({ path: `${OUT}/${menu}-main-${s.name}.png` });
    }
    await page.setViewportSize({ width: 1180, height: 760 });
    // EQ (overlay).
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
    await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
    await page.waitForTimeout(80);
    await page.screenshot({ path: `${OUT}/${menu}-eq-default.png` });
    // Every feature panel.
    for (const [key, name] of PANELS) {
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name, exact: typeof name === "string" }).first().click();
      await page.waitForTimeout(120);
      await page.screenshot({ path: `${OUT}/${menu}-${key}-default.png` });
    }
    // collapsed playlist (drawer) at default — handle stays attached, no empty band.
    await page.keyboard.press("Escape");
    await page.locator(".drawer").click();
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${OUT}/${menu}-collapsed-default.png` });
  });
}
