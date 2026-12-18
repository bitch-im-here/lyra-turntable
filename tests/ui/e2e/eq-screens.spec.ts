// ADR-018 — capture the Equalizer screens next to the approved design (design-002)
// for the handoff. Runs against the Vite build with mocked IPC, like the other e2e
// specs. Screenshots land in docs/benchmarks/img/ for the report.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const URL = "/tests/ui/e2e/index.html";
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img");
mkdirSync(SHOTS, { recursive: true });

async function openEq(page: Page) {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
  await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
}

test.describe("Equalizer screens (design-002)", () => {
  test("graphic mode with a preset curve", async ({ page }) => {
    await openEq(page);
    // enable + apply the Bass boost preset so the curve/faders are not flat
    await page.getByLabel(/enable eq/i).check({ force: true });
    await page.getByRole("button", { name: /preset/i }).click();
    await page.getByRole("option", { name: "Bass boost" }).click();
    await expect(page.locator(".eq-faders .eq-fader")).toHaveCount(10);
    await page.locator(".eq-panel").screenshot({ path: `${SHOTS}/eq-graphic-impl.png` });
  });

  test("parametric mode with filters", async ({ page }) => {
    const errs: string[] = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    await openEq(page);
    await page.getByLabel(/enable eq/i).check({ force: true });
    // dispatchEvent targets the exact React node (no hit-testing against the overlay).
    await page.getByRole("tab", { name: "Parametric" }).dispatchEvent("click");
    await expect(page.getByRole("heading", { name: "Parametric EQ" })).toBeVisible({ timeout: 10_000 });
    const add = page.locator(".eq-filters > button.eq-btn");
    await add.dispatchEvent("click");
    await add.dispatchEvent("click");
    await expect(page.locator(".eq-filters tbody tr")).toHaveCount(2, { timeout: 5000 });
    await page.locator(".eq-panel").screenshot({ path: `${SHOTS}/eq-parametric-impl.png` });
    expect(errs, errs.join("\n")).toEqual([]);
  });

  test("badge states page: deck badge turns amber with EQ on", async ({ page }) => {
    await openEq(page);
    await page.getByLabel(/enable eq/i).check({ force: true });
    await page.keyboard.press("Escape"); // close the EQ — no close button; window controls live in the fixed title bar (R19)
    // the deck EQ key now reads ON
    await expect(page.locator("text=OFF")).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/eq-deck-on-impl.png` });
  });
});
