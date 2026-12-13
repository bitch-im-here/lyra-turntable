// menu-001 — the new feature-menu screens under the size matrix (the catalog rule:
// every R-check runs on every new screen). Opens the Settings / Quality / Library
// right panels and the three menu styles (M1/M2/M3) at several window sizes and
// runs the automatic layout checks + R19 (window controls in the one fixed title
// bar, top-right, never inside the panel/scroll area). Mocked IPC (install-mocks).
import { test, expect, type Page } from "@playwright/test";
import {
  SIZE_MATRIX,
  noHorizontalScroll, noOverflowBeyondWindow, fullyVisible, atMostLines,
} from "../real-app/layout-checks";

const URL = "/tests/ui/e2e/index.html";
// A representative subset of the matrix (min → large) to keep the run bounded.
const SIZES = SIZE_MATRIX.filter((s) => ["min", "default", "1440x900", "1920x1080"].includes(s.name));

async function load(page: Page) {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
  // A playing file with a real path so the Quality panel has something to analyze.
  await page.evaluate(() =>
    (window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine({
      kind: "track", path: "C:/music/Album/Co La.flac", title: "Cò Lả Remix", artist: "Yến Lê", album: "Remix", durationSeconds: 254, source: "FLAC",
    }),
  );
  await page.evaluate(() => (window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine({ kind: "state", state: "playing" }));
}

// R19: every window control sits inside the one fixed title bar, at the top-right.
async function windowControlsInTitleBar(page: Page) {
  const r = await page.evaluate(() => {
    const frame = document.querySelector(".appframe");
    const bar = document.querySelector(".titlebar");
    const btns = [...document.querySelectorAll(".winbtns .wb")];
    const close = document.querySelector(".winbtns .wb.close");
    const fr = frame?.getBoundingClientRect();
    const cr = close?.getBoundingClientRect();
    return {
      hasBar: !!bar,
      allInBar: !!bar && btns.length >= 4 && btns.every((b) => bar.contains(b)),
      // The app frame (R12) is capped + centred on large windows, so the title bar is
      // not always at window-top; measure the close button RELATIVE TO THE FRAME.
      closeFromFrameTop: (cr?.top ?? 999) - (fr?.top ?? 0),
      closeToFrameRight: (fr?.right ?? 0) - (cr?.right ?? 0),
    };
  });
  expect(r.hasBar, "one fixed title bar exists").toBe(true);
  expect(r.allInBar, "all window controls live in the title bar").toBe(true);
  expect(r.closeFromFrameTop, "close button is within the top title bar").toBeLessThan(44);
  expect(r.closeToFrameRight, "close button is near the frame's right edge").toBeLessThan(44);
}

// R8 (per-column empty-area): in feature mode the horizontal band between the deck
// column's content and the right panel must not be a big empty gap.
async function noWideDeckGap(page: Page, where: string) {
  const gap = await page.evaluate(() => {
    const panel = document.querySelector(".rightpanel")?.getBoundingClientRect();
    const rights = [".vu-panel", ".deck-svg", ".np-card"]
      .map((s) => document.querySelector(s)?.getBoundingClientRect()?.right)
      .filter((x): x is number => typeof x === "number");
    if (!panel || !rights.length) return 0;
    return panel.left - Math.max(...rights); // empty band between deck content and panel
  });
  expect(gap, `empty band between the deck and the ${where} panel is too wide`).toBeLessThan(120);
}

test.describe("menu-001 feature panels — layout matrix", () => {
  for (const s of SIZES) {
    test(`Settings / Quality / Library panels at ${s.name} (${s.width}×${s.height})`, async ({ page }) => {
      await page.setViewportSize({ width: s.width, height: s.height });
      await load(page);

      // --- Settings panel (Apply bar must be present, R14) ---
      await page.getByRole("button", { name: "Settings" }).first().click();
      await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
      await windowControlsInTitleBar(page);
      await noHorizontalScroll(page, `settings @ ${s.name}`);
      await noOverflowBeyondWindow(page, ".featpanel, .set-applybar, .set-appearance, .dsd-badges, .dsd-opt");
      // Apply / Reset live in a fixed footer, not a scroll area.
      await expect(page.getByRole("button", { name: "Apply" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Reset" })).toBeVisible();
      // The left column (VU) must never crop when the panel scrolls (R11).
      await fullyVisible(page, ".vu-panel, .deck-svg, .np-card");
      if (s.width >= 1180) await noWideDeckGap(page, "settings");

      // --- Quality panel (real charts from the mocked analysis) ---
      await page.getByRole("button", { name: /Quality/ }).click();
      await expect(page.getByRole("region", { name: "Audio quality" })).toBeVisible();
      await expect(page.locator(".q-ruler")).toBeVisible();
      await expect(page.locator(".q-verdict-pill")).toBeVisible();
      await expect(page.locator(".q-decldet")).toBeVisible();
      await windowControlsInTitleBar(page);
      await noHorizontalScroll(page, `quality @ ${s.name}`);
      await noOverflowBeyondWindow(page, ".featpanel, .q-ruler, .q-metrics, .q-decldet, .q-reason, .q-hero");
      await fullyVisible(page, ".q-ruler, .vu-panel, .np-card");
      await atMostLines(page, ".featpanel-title", 2);
      if (s.width >= 1180) await noWideDeckGap(page, "quality");

      // --- Library panel (empty-state layout) ---
      await page.getByRole("button", { name: /Library/ }).click();
      await expect(page.getByRole("region", { name: "Library quality" })).toBeVisible();
      await windowControlsInTitleBar(page);
      await noHorizontalScroll(page, `library @ ${s.name}`);
      await noOverflowBeyondWindow(page, ".featpanel, .q-scanbar, .q-empty");
      if (s.width >= 1180) await noWideDeckGap(page, "library");
    });
  }

  test("menu styles M1 / M2 / M3 render without horizontal scroll", async ({ page }) => {
    await page.setViewportSize({ width: 1040, height: 724 });
    await load(page);
    // Open Settings → Appearance and switch the menu style; each must render.
    await page.getByRole("button", { name: "Settings" }).first().click();
    await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();

    // M1 (default): the menu is in the title bar.
    await expect(page.locator(".titlebar .featmenu-m1")).toBeVisible();
    await noHorizontalScroll(page, "menu M1");

    // M2 bottom dock.
    await page.getByRole("radio", { name: "Bottom dock" }).check();
    await expect(page.locator(".featmenu-m2")).toBeVisible();
    await noHorizontalScroll(page, "menu M2");
    await noOverflowBeyondWindow(page, ".featmenu-m2 .featmenu-inner");

    // M3 side rail.
    await page.getByRole("radio", { name: "Side rail" }).check();
    await expect(page.locator(".featmenu-m3")).toBeVisible();
    await noHorizontalScroll(page, "menu M3");

    // back to M1 for a clean end state.
    await page.getByRole("radio", { name: "Header icon bar" }).check();
    await expect(page.locator(".titlebar .featmenu-m1")).toBeVisible();
  });
});
