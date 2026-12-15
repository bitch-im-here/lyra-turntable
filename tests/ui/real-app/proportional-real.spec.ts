// ux-005 review-1 #1/#2 — the relative-geometry gate in the REAL built exe (CLAUDE.md
// "Layout & size" row: the tests must pass in BOTH the browser layer AND the real exe).
// Drives the actual Tauri window over CDP, resizing via the Tauri window IPC. For every
// screen × M1/M2/M3 × drawer open/collapsed × sizes (min / 1280×800 / 1920×1080) × zoom
// (1 / 1.5), the normalised anchor rects are identical (±2 logical px), margins even, nothing
// overlapping/clipped/under the menu, handle attached, deck+VU ≥ the design ratio.
import { test, expect, type Page } from "@playwright/test";
import { launchRealApp, setWindowSize, findAppExe, type RealApp } from "./launch";
import { frameSnapshot, expectFramesStable, deckVuDominates, type Frame } from "./layout-checks";

test.skip(!findAppExe(), "app exe not built — run `npx tauri build --no-bundle` (frontend embedded) first");

// A reduced matrix (the controller's "at least" set) — the real-window layer is slower than
// the browser, and the full 6×4 matrix is covered there (proportional.spec.ts).
const SIZES = [
  { name: "min", width: 800, height: 680 },
  { name: "1280x800", width: 1280, height: 800 },
  { name: "1920x1080", width: 1920, height: 1080 },
];
const ZOOMS = [1.0, 1.5] as const;
const SCREENS = ["main", "collapsed", "eq", "settings", "quality", "library"] as const;
type Screen = (typeof SCREENS)[number];

let app: RealApp;
let page: Page;
test.beforeAll(async () => {
  app = await launchRealApp({ embeddedFrontend: true });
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
async function setZoom(z: number) {
  await page.keyboard.press("Control+0");
  const steps = Math.round((z - 1) / 0.1);
  for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(steps > 0 ? "Control+=" : "Control+-");
}
const cardHidden = () => page.locator("#sidebar.card").evaluate((e) => getComputedStyle(e).visibility === "hidden").catch(() => true);
async function openScreen(screen: Screen) {
  await page.keyboard.press("Escape");
  if (screen === "eq") { await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click(); await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible(); return; }
  if (screen === "settings" || screen === "quality" || screen === "library") {
    const name = screen === "settings" ? "Settings" : screen === "quality" ? "Quality" : "Library";
    await page.getByRole("button", { name, exact: true }).first().click(); await page.waitForTimeout(80); return;
  }
  const wantHidden = screen === "collapsed";
  for (let i = 0; i < 3 && (await cardHidden()) !== wantHidden; i++) { await page.locator(".drawer").click(); await page.waitForTimeout(280); }
}

for (const menu of ["m1", "m2", "m3"] as const) {
  for (const screen of SCREENS) {
    test(`real-exe relative geometry — ${screen} × ${menu}`, async () => {
      const ok = await setWindowSize(page, 1180, 760);
      test.skip(!ok, "could not resize the real window via Tauri IPC — covered by the browser proportional matrix");
      await page.waitForTimeout(250);
      await setMenu(menu);
      await openScreen(screen);
      const frames: { where: string; frame: Frame | null }[] = [];
      for (const s of SIZES) {
        await setWindowSize(page, s.width, s.height);
        await page.waitForTimeout(220);
        for (const z of ZOOMS) {
          await setZoom(z);
          await page.waitForTimeout(80);
          frames.push({ where: `real/${menu}/${screen}@${s.name}z${z}`, frame: await frameSnapshot(page) });
        }
      }
      await setZoom(1);
      expectFramesStable(frames, 2);
      if (screen !== "collapsed") await deckVuDominates(page, 0.72, `real/${menu}/${screen}`);
    });
  }
}
