// fix-ux-001 Round 3 — proactive heuristic UI audit (docs/UI-REGRESSIONS.md "Basic UI
// rules checked proactively"): axe-core accessibility (0 serious/critical), hit-target
// sizes, and column alignment in the single-column layout. Runs on the Vite build with
// mocked IPC, on every screen × a few breakpoints.
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { hitTargets, alignedEdges, noHorizontalScroll } from "../real-app/layout-checks";

const emit = (page: Page, p: unknown) => page.evaluate((pp) => (window as unknown as { __emitEngine: (x: unknown) => void }).__emitEngine(pp), p);

async function load(page: Page) {
  await page.goto("/tests/ui/e2e/index.html", { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
  await emit(page, { kind: "track", path: "a.flac", title: "Cò Lả Remix Yanbi , Yến Lê", artist: "Yanbi", album: "Remix", durationSeconds: 254, source: "FLAC" });
  await emit(page, { kind: "state", state: "playing" });
}

async function axeSerious(page: Page, context?: string) {
  const builder = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
  const results = await (context ? builder.include(context) : builder).analyze();
  const bad = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(bad.map((v) => `${v.id} (${v.impact}): ${v.nodes.length}× ${v.nodes[0]?.target?.join(" ")}`), "serious/critical a11y violations").toEqual([]);
}

test.describe("accessibility (axe-core) — 0 serious/critical", () => {
  test("main screen", async ({ page }) => {
    await page.setViewportSize({ width: 1040, height: 724 });
    await load(page);
    await axeSerious(page);
  });
  test("Equalizer screen", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await load(page);
    await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
    await page.getByLabel(/enable eq/i).check({ force: true });
    await axeSerious(page, ".eq-overlay");
  });
  test("Settings panel", async ({ page }) => {
    await page.setViewportSize({ width: 1040, height: 724 });
    await load(page);
    // menu-001: Settings is now a right-hand panel (region), not a modal dialog.
    await page.getByRole("button", { name: "Settings" }).first().click();
    await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
    await axeSerious(page, ".set-panel");
  });
});

test.describe("hit targets + alignment", () => {
  test("primary controls meet 24px; title bar controls present", async ({ page }) => {
    await page.setViewportSize({ width: 1040, height: 724 });
    await load(page);
    // Title bar + playlist controls are real buttons with a usable hit target.
    await hitTargets(page, ".titlebar .wb, .titlebar .filebtn, .plhead .mini, .drawer", 24);
  });

  test("narrow window: the whole app scales uniformly (no single-column reflow) — ux-005 #1", async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 700 });
    await load(page);
    await noHorizontalScroll(page, "narrow");
    // The deck and card stay SIDE-BY-SIDE (no reflow to a stacked single column) and the
    // stage is centred with even left/right margins in the app's own background.
    const g = await page.evaluate(() => {
      const deck = document.querySelector(".shell > .deck")!.getBoundingClientRect();
      const card = document.querySelector("#sidebar.card")!.getBoundingClientRect();
      const stage = document.querySelector(".stage")!.getBoundingClientRect();
      return { sideBySide: card.left >= deck.right - 2, marginL: stage.left, marginR: window.innerWidth - stage.right };
    });
    expect(g.sideBySide, "deck and card stay side-by-side (no single-column reflow)").toBe(true);
    expect(Math.abs(g.marginL - g.marginR), "stage centred with even margins").toBeLessThanOrEqual(2);
  });
});
