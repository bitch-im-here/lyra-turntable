// ux-006 #1 (R47) — in the REAL exe, the File menu and the in-stage dropdowns render
// above all content and fully on screen (every item clickable). Hoai's bug lived in the
// real window (the dropdown clipped by the title bar / under the scaled stage), so this
// is the real-layer regression. Runs at several sizes; skips without the built exe.
import { test, expect, type Page } from "@playwright/test";
import { launchRealApp, setWindowSize, findAppExe, type RealApp } from "./launch";
import { overlaysOnTop } from "./layout-checks";

test.skip(!findAppExe(), "app exe not built — run `npx tauri build --no-bundle` first");

let app: RealApp;
let page: Page;

test.beforeAll(async () => {
  app = await launchRealApp({ port: 9332 });
  page = app.page;
  await page.waitForTimeout(600);
});
test.afterAll(async () => { await app?.close(); });

const SIZES = [
  { name: "min", w: 800, h: 680 },
  { name: "short", w: 1280, h: 600 },
  { name: "default", w: 1200, h: 1014 },
  { name: "wide", w: 1600, h: 1040 },
] as const;

test("File menu is on top & fully visible at every size (real exe)", async () => {
  test.setTimeout(90_000);
  for (const s of SIZES) {
    await setWindowSize(page, s.w, s.h);
    await page.waitForTimeout(150);
    await page.locator(".filebtn").click();
    await expect(page.locator(".popover [role=menuitem]").first()).toBeVisible();
    await overlaysOnTop(page, ".popover [role=menuitem]", `real File @ ${s.name}`);
    await page.keyboard.press("Escape");
  }
});

test("playlist select dropdown is on top & fully visible (real exe)", async () => {
  test.setTimeout(60_000);
  await setWindowSize(page, 1200, 1014);
  await page.waitForTimeout(150);
  const dd = page.locator(".plhead .dd .dd-btn");
  if (await dd.count()) {
    await dd.first().click();
    await expect(page.locator(".dd-list [role=option]").first()).toBeVisible();
    await overlaysOnTop(page, ".dd-list [role=option]", "real playlist dd");
  }
});
