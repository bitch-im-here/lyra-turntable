// ux-004 A2/A3/A4 — every PANEL × size × zoom must have no content
// under the fixed dock (A2 / R30), the Settings footer always fully visible (A3 /
// R31), and the active menu item matching what is shown (A4 / R32). This is the browser
// (deterministic) half; the app always uses the bottom dock.
import { test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { notCoveredByMenu, footerFullyVisible, menuActiveMatchesShown } from "../real-app/layout-checks";

const URL = "/tests/ui/e2e/index.html";
// Evidence shots: one per panel at the default size, so the controller can
// open every bottom-dock panel and confirm no content under the dock (ux-004 A2).
const SHOTS = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs/benchmarks/img/panels");
mkdirSync(SHOTS, { recursive: true });
const SIZES = [
  { name: "default", w: 1040, h: 764 },
  { name: "short", w: 1040, h: 620 },
  { name: "tall", w: 1520, h: 1080 },
  { name: "min", w: 460, h: 600 },
] as const;
const ZOOMS = [1, 1.5] as const;
// Every panel reachable from the menu (EQ overlay, the three DSP panels Crossfeed /
// ReplayGain / Signal path, Quality, Library, Settings, Playlists) — the full panel set.
const PANELS = [
  "Equalizer", "Crossfeed", "ReplayGain", "Signal path", "Quality", "Library", "Settings", "Playlists",
] as const;

async function load(page: Page, zoom: number) {
  await page.addInitScript((z) => {
    localStorage.setItem("tt.zoom", z as string);
  }, String(zoom));
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(350);
}

async function openPanel(page: Page, label: string) {
  await page.locator(`.featmenu-btn[title^="${label}"]`).first().click({ force: true });
  await page.waitForTimeout(220);
}

for (const s of SIZES) {
  for (const z of ZOOMS) {
    test(`m2 @ ${s.name} z${z} — panels clear the menu + footer visible`, async ({ page }) => {
      await page.setViewportSize({ width: s.w, height: s.h });
      await load(page, z);
      for (const panel of PANELS) {
        await openPanel(page, panel);
        const where = `[m2/${s.name}/z${z}/${panel}]`;
        await notCoveredByMenu(page, where);               // A2 / R30
        if (panel === "Settings") await footerFullyVisible(page, where); // A3 / R31
        // One evidence shot per panel at the default size.
        if (s.name === "default" && z === 1) {
          await page.screenshot({ path: `${SHOTS}/m2-${panel.toLowerCase().replace(/\s+/g, "-")}.png` });
        }
      }
      // A4 / R32: collapse the playlist card → Playlists deactivates; reopen → active.
      await openPanel(page, "Playlists");
      await menuActiveMatchesShown(page, `[m2/${s.name}/z${z}/pl-open]`);
      // The drawer handle only exists in the two-column layout; the narrow single
      // column (small width / high zoom) always shows the card and hides the handle.
      const drawer = page.locator(".drawer");
      if (await drawer.isVisible().catch(() => false)) {
        await drawer.click({ force: true });
        await page.waitForTimeout(320);
        await menuActiveMatchesShown(page, `[m2/${s.name}/z${z}/pl-collapsed]`);
      }
    });
  }
}
