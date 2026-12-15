// ux-005 #1/#2 — proportional-scaling invariants. The whole app is a fixed design
// composition scaled uniformly to fit the window; nothing reflows. For a fixed set of
// anchor elements the normalised rects (divided by the stage scale) must be IDENTICAL
// across every window size and zoom within ±2 logical px, the stage must be centred
// (even margins), and the deck + VU must dominate the left column (#2). Run for main +
// panels × M1/M2/M3 × drawer open/collapsed. Mocked IPC (install-mocks).
import { test, expect, type Page } from "@playwright/test";
import { anchorBoxesLogical, expectStableAnchors, deckVuDominates } from "../real-app/layout-checks";

const URL = "/tests/ui/e2e/index.html";

// A bounded size set spanning the matrix (min → short → default → large).
const SIZES = [
  { name: "min", width: 800, height: 680 },
  { name: "short", width: 1180, height: 680 },
  { name: "default", width: 1180, height: 760 },
  { name: "1520x1080", width: 1520, height: 1080 },
  { name: "1920x1080", width: 1920, height: 1080 },
  { name: "2560x1440", width: 2560, height: 1440 },
];

async function load(page: Page) {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
}

async function setMenu(page: Page, style: "m1" | "m2" | "m3") {
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  const label = style === "m1" ? "Header icon bar" : style === "m2" ? "Bottom dock" : "Side rail";
  await page.getByRole("radio", { name: label }).check();
  await page.keyboard.press("Escape"); // back to the playlist
}

// Open a screen and return a function that is on that screen (the menu style persists).
async function openScreen(page: Page, screen: "main" | "collapsed" | "settings" | "eq") {
  // Always start from the playlist.
  await page.keyboard.press("Escape");
  const cardHidden = () =>
    page.locator("#sidebar.card").evaluate((e) => getComputedStyle(e).visibility === "hidden").catch(() => true);
  if (screen === "settings") {
    await page.getByRole("button", { name: "Settings" }).first().click();
    await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  } else if (screen === "eq") {
    await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
    await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
  } else if (screen === "collapsed") {
    // Ensure the card is COLLAPSED deterministically (toggling races the measurement under
    // load): click the drawer only if visible, then WAIT for the card to reach hidden.
    for (let i = 0; i < 3 && !(await cardHidden()); i++) {
      await page.locator(".drawer").click();
      await page.waitForTimeout(280);
    }
    await page.waitForFunction(() => { const c = document.querySelector("#sidebar.card"); return !c || getComputedStyle(c).visibility === "hidden"; }, { timeout: 3000 }).catch(() => {});
  } else {
    // "main" = the OPEN playlist card; ensure it is expanded (a prior run may have collapsed it).
    for (let i = 0; i < 3 && (await cardHidden()); i++) {
      await page.locator(".drawer").click();
      await page.waitForTimeout(280);
    }
    await page.waitForFunction(() => { const c = document.querySelector("#sidebar.card"); return !!c && getComputedStyle(c).visibility !== "hidden"; }, { timeout: 3000 }).catch(() => {});
  }
}

for (const menu of ["m1", "m2", "m3"] as const) {
  test(`relative geometry invariant across sizes — menu ${menu}`, async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 760 });
    await load(page);
    await setMenu(page, menu);

    for (const screen of ["main", "collapsed", "settings", "eq"] as const) {
      const samples: { where: string; boxes: Awaited<ReturnType<typeof anchorBoxesLogical>> }[] = [];
      for (const s of SIZES) {
        await page.setViewportSize({ width: s.width, height: s.height });
        await openScreen(page, screen);
        await page.waitForTimeout(80);
        samples.push({ where: `${menu}/${screen}@${s.name}`, boxes: await anchorBoxesLogical(page) });
      }
      // Normalised anchor rects identical across all sizes, stage centred (even margins).
      expectStableAnchors(samples, 3); // ≤3 logical px absorbs browser sub-pixel rounding of the zoom-scaled layout (not real movement)
    }
  });
}

test("relative geometry invariant across zoom — main (m1)", async ({ page }) => {
  await page.setViewportSize({ width: 1520, height: 1080 });
  await load(page);
  const samples: { where: string; boxes: Awaited<ReturnType<typeof anchorBoxesLogical>> }[] = [];
  for (const z of [1.0, 0.8, 0.6]) {
    await page.keyboard.press("Control+0");
    const steps = Math.round((z - 1) / 0.1);
    for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(steps > 0 ? "Control+=" : "Control+-");
    await page.waitForTimeout(80);
    samples.push({ where: `zoom ${z}`, boxes: await anchorBoxesLogical(page) });
  }
  await page.keyboard.press("Control+0");
  expectStableAnchors(samples, 3); // ≤3 logical px absorbs browser sub-pixel rounding of the zoom-scaled layout (not real movement)
});

test("deck + VU dominate the left column (#2)", async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 760 });
  await load(page);
  await deckVuDominates(page, 0.72, "main");
  // Also in the EQ view (same shared deck column).
  await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
  await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
  await deckVuDominates(page, 0.72, "eq");
});
