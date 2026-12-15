// ux-006 #1 — every popover/dropdown/menu renders ABOVE all content and fully on
// screen, at every size × zoom × menu style, with a panel open (R47). Hoai's bug: the
// File menu opened behind / clipped by the title bar, so only a thin sliver showed. The
// `overlaysOnTop` invariant asserts each item is inside the window AND is the top element
// at its own centre (elementFromPoint returns it), i.e. clickable.
import { test, expect, type Page } from "@playwright/test";
import { SIZE_MATRIX, overlaysOnTop } from "../real-app/layout-checks";

const URL = "/tests/ui/e2e/index.html";
// ux-006 review-1: fixed-size window, zoom disabled — one level.
const ZOOMS = [1.0] as const;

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
  await page.keyboard.press("Escape");
}

async function setZoom(page: Page, z: number) {
  await page.keyboard.press("Control+0");
  const steps = Math.round((z - 1) / 0.1);
  for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(steps > 0 ? "Control+=" : "Control+-");
}

// The File menu is the reported bug: it lives in the window-level title bar (now a portal
// popover). It must be visible + clickable at every size × zoom × menu style.
for (const menu of ["m1", "m2", "m3"] as const) {
  test(`File menu is on top & fully visible — ${menu} × sizes × zoom`, async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 760 });
    await load(page);
    await setMenu(page, menu);
    await page.keyboard.press("Escape");
    for (const s of SIZE_MATRIX) {
      await page.setViewportSize({ width: s.width, height: s.height });
      await page.waitForTimeout(80);
      for (const z of ZOOMS) {
        await setZoom(page, z);
        await page.waitForTimeout(40);
        await page.locator(".filebtn").click();
        await expect(page.locator(".popover [role=menuitem]").first()).toBeVisible();
        await overlaysOnTop(page, ".popover [role=menuitem]", `File @ ${menu}/${s.name}/z${z}`);
        await page.keyboard.press("Escape");
      }
    }
    await setZoom(page, 1);
  });
}

// The File menu flips/shifts to stay on screen even when the window is short and narrow.
test("File menu stays on screen at the min window and flips when needed", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 680 });
  await load(page);
  await page.locator(".filebtn").click();
  await overlaysOnTop(page, ".popover [role=menuitem]", "min window");
  await page.keyboard.press("Escape");
  // A very short window forces the menu to shift up to stay inside the viewport.
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.waitForTimeout(80);
  await page.locator(".filebtn").click();
  await overlaysOnTop(page, ".popover [role=menuitem]", "short window");
});

// The in-stage dropdowns (playlist select, device picker, preset) scale with the stage;
// they too must stay visible + clickable when open.
test("playlist select dropdown is on top & fully visible across sizes", async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 760 });
  await load(page);
  for (const s of SIZE_MATRIX) {
    await page.setViewportSize({ width: s.width, height: s.height });
    await page.waitForTimeout(80);
    await page.locator(".plhead .dd .dd-btn").click();
    await expect(page.locator(".dd-list [role=option]").first()).toBeVisible();
    await overlaysOnTop(page, ".dd-list [role=option]", `playlist dd @ ${s.name}`);
    await page.keyboard.press("Escape");
  }
});

test("Settings device picker + EQ preset dropdowns are on top", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await load(page);
  // Device picker in Settings.
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  const deviceDd = page.locator(".set-body .dd .dd-btn").first();
  if (await deviceDd.count()) {
    await deviceDd.click();
    await overlaysOnTop(page, ".dd-list [role=option]", "device picker");
    await page.keyboard.press("Escape");
  }
  await page.keyboard.press("Escape");
  // Preset dropdown in the Equalizer.
  await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
  await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
  const presetDd = page.locator(".eq-panel .dd .dd-btn, .eq-overlay .dd .dd-btn").first();
  if (await presetDd.count()) {
    await presetDd.click();
    await overlaysOnTop(page, ".dd-list [role=option]", "EQ preset");
  }
});
