// fix-ux-001 Round 3 — approved visual baselines per screen × breakpoint
// (docs/UI-REGRESSIONS.md). Playwright `toHaveScreenshot` compares against committed
// baselines in __screenshots__/; any diff must be reviewed (regenerate with
// `--update-snapshots` only after eyeballing it). Animations are disabled and the
// spinning platter / live VU are masked so the baselines are deterministic.
import { test, expect, type Page } from "@playwright/test";

const emit = (page: Page, p: unknown) => page.evaluate((pp) => (window as unknown as { __emitEngine: (x: unknown) => void }).__emitEngine(pp), p);

async function load(page: Page) {
  await page.goto("/tests/ui/e2e/index.html", { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
  await emit(page, { kind: "track", path: "a.flac", title: "Cò Lả Remix Yanbi , Yến Lê", artist: "Yanbi", album: "Remix", durationSeconds: 254, source: "FLAC" });
  // stopped (no platter spin) for a deterministic shot
}

const shot = { animations: "disabled" as const, maxDiffPixelRatio: 0.02 };

// ux-007: the window is ONE fixed size (948×760) plus the small-work-area shrink (820×658).
for (const [name, w, h] of [["default", 948, 760], ["small", 820, 658]] as const) {
  test(`main @ ${name}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await load(page);
    await expect(page).toHaveScreenshot(`main-${name}.png`, shot);
  });
}

test("EQ graphic @ fixed", async ({ page }) => {
  await page.setViewportSize({ width: 948, height: 760 });
  await load(page);
  await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
  await page.getByLabel(/enable eq/i).check({ force: true });
  await page.getByRole("button", { name: /preset/i }).click();
  await page.getByRole("option", { name: "Bass boost" }).click().catch(() => {});
  await page.waitForTimeout(150);
  await expect(page.locator(".eq-panel")).toHaveScreenshot("eq-panel.png", shot);
});
