// ux-004 A2/A3/A4 — every PANEL × every MENU STYLE × size × zoom must have no content
// under the fixed rail/dock (A2 / R30), the Settings footer always fully visible (A3 /
// R31), and the active menu item matching what is shown (A4 / R32). This is the browser
// (deterministic) half; the real-app journey walk opens panels with M2/M3 too.
import { test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { notCoveredByMenu, footerFullyVisible, menuActiveMatchesShown } from "../real-app/layout-checks";

const URL = "/tests/ui/e2e/index.html";
// Evidence shots: one per (menu style × panel) at the default size, so the controller can
// open every M1/M2/M3 panel and confirm no content under the rail/dock (ux-004 A2).
const SHOTS = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs/benchmarks/img/panels");
mkdirSync(SHOTS, { recursive: true });
const MENUS = ["m1", "m2", "m3"] as const;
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

async function load(page: Page, menu: string, zoom: number) {
  await page.addInitScript(([m, z]) => {
    localStorage.setItem("tt.menuStyle", m as string);
    localStorage.setItem("tt.zoom", z as string);
  }, [menu, String(zoom)] as const);
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(350);
}

async function openPanel(page: Page, label: string) {
  await page.locator(`.featmenu-btn[title^="${label}"]`).first().click({ force: true });
  await page.waitForTimeout(220);
}

for (const menu of MENUS) {
  for (const s of SIZES) {
    for (const z of ZOOMS) {
      test(`${menu} @ ${s.name} z${z} — panels clear the menu + footer visible`, async ({ page }) => {
        await page.setViewportSize({ width: s.w, height: s.h });
        await load(page, menu, z);
        for (const panel of PANELS) {
          await openPanel(page, panel);
          const where = `[${menu}/${s.name}/z${z}/${panel}]`;
          await notCoveredByMenu(page, where);               // A2 / R30
          if (panel === "Settings") await footerFullyVisible(page, where); // A3 / R31
          // One evidence shot per (menu × panel) at the default size.
          if (s.name === "default" && z === 1) {
            await page.screenshot({ path: `${SHOTS}/${menu}-${panel.toLowerCase().replace(/\s+/g, "-")}.png` });
          }
        }
        // A4 / R32: collapse the playlist card → Playlists deactivates; reopen → active.
        await openPanel(page, "Playlists");
        await menuActiveMatchesShown(page, `[${menu}/${s.name}/z${z}/pl-open]`);
        // The drawer handle only exists in the two-column layout; the narrow single
        // column (small width / high zoom) always shows the card and hides the handle.
        const drawer = page.locator(".drawer");
        if (await drawer.isVisible().catch(() => false)) {
          await drawer.click({ force: true });
          await page.waitForTimeout(320);
          await menuActiveMatchesShown(page, `[${menu}/${s.name}/z${z}/pl-collapsed]`);
        }
      });
    }
  }
}
