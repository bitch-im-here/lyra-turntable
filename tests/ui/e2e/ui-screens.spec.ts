// feat-ui-002 — capture the updated screens at the real app window size (1040x724)
// for the strict UI gate: main player (VU + deck + Now playing), the two-column EQ
// screens, and the per-device DSD settings incl. the Test DoP flow. Runs against
// the Vite build with mocked IPC like the other e2e specs. Impl screenshots land
// in docs/design/impl/ for the actual-vs-design composites.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const URL = "/tests/ui/e2e/index.html";
const SHOTS = resolve(HERE, "../../../docs/design/impl");
mkdirSync(SHOTS, { recursive: true });

test.use({ viewport: { width: 1040, height: 724 } });

type Emit = (p: unknown) => void;
const emitter = (page: Page): Promise<Emit> =>
  Promise.resolve((p: unknown) => page.evaluate((pp) => (window as unknown as { __emitEngine: Emit }).__emitEngine(pp), p));

async function load(page: Page) {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
}

// Start a track playing from the Mixtape and feed a VU level so the needles move.
async function playWithLevel(page: Page) {
  await page.locator(".list > li").nth(0).locator("button.row").dblclick();
  const emit = await emitter(page);
  emit({ kind: "format", sourceDesc: "24/96", deviceDesc: "24/96", bitPerfect: true, badge: "FLAC 24/96 → 24/96 ✓" });
  emit({ kind: "track", path: "Alpha Track", title: "Alpha Track", artist: "The Testers", album: "Reference LP", durationSeconds: 243, source: "FLAC" });
  emit({ kind: "state", state: "playing" });
  emit({ kind: "position", frame: 0, seconds: 61 });
  // a couple of meter frames so the ballistics settle at a visible reading
  emit({ kind: "meter", peakL: 0.62, peakR: 0.80, rmsL: 0.4, rmsR: 0.55 });
  await page.waitForTimeout(250);
  emit({ kind: "meter", peakL: 0.62, peakR: 0.80, rmsL: 0.4, rmsR: 0.55 });
  await page.waitForTimeout(450);
}

test.describe("feat-ui-002 screens", () => {
  test("main player — VU meters + deck + Now playing", async ({ page }) => {
    await load(page);
    await playWithLevel(page);
    await expect(page.locator(".vu-panel")).toBeVisible();
    await expect(page.locator(".np-card .np-title")).toHaveText(/Alpha Track/);
    await page.screenshot({ path: `${SHOTS}/main-player-impl.png` });
  });

  test("EQ graphic — two-column with deck", async ({ page }) => {
    await load(page);
    await playWithLevel(page);
    await page.getByRole("button", { name: /open the equalizer/i }).click();
    await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
    await page.getByLabel(/enable eq/i).check({ force: true });
    await page.getByRole("button", { name: /preset/i }).click();
    await page.getByRole("option", { name: "Bass boost" }).click();
    await expect(page.locator(".eq-faders .eq-fader")).toHaveCount(10);
    await expect(page.locator(".eq-deck .vu-panel")).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/eq-graphic-impl.png` });
  });

  test("EQ parametric — two-column with deck", async ({ page }) => {
    await load(page);
    await playWithLevel(page);
    await page.getByRole("button", { name: /open the equalizer/i }).click();
    await page.getByLabel(/enable eq/i).check({ force: true });
    await page.getByRole("tab", { name: "Parametric" }).dispatchEvent("click");
    await expect(page.getByRole("heading", { name: "Parametric EQ" })).toBeVisible();
    const add = page.locator(".eq-filters > button.eq-btn");
    await add.dispatchEvent("click");
    await add.dispatchEvent("click");
    await expect(page.locator(".eq-filters tbody tr")).toHaveCount(2);
    await page.screenshot({ path: `${SHOTS}/eq-parametric-impl.png` });
  });

  test("EQ badge — deck EQ key reads ON", async ({ page }) => {
    await load(page);
    await playWithLevel(page);
    await page.getByRole("button", { name: /open the equalizer/i }).click();
    await page.getByLabel(/enable eq/i).check({ force: true });
    await page.getByRole("dialog", { name: /equalizer/i }).getByRole("button", { name: "Close" }).click({ force: true });
    await expect(page.locator("text=OFF")).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/eq-badge-impl.png` });
  });

  // The DoP-capable device (dev-xmos) is pre-selected in the mock, so the DSD
  // delivery section is already device-scoped on open.
  test("DSD device settings — per-device radios", async ({ page }) => {
    await load(page);
    await page.getByRole("button", { name: "Settings" }).click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await expect(dialog.getByText(/Remembered for this device/)).toBeVisible();
    await expect(page.getByRole("radio", { name: /Convert to PCM/ })).toBeChecked();
    await expect(page.getByText(/needs test first/)).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/dsd-settings-impl.png` });
  });

  test("DSD Test DoP flow — safe test dialog", async ({ page }) => {
    await load(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("button", { name: /Test DoP/ }).click();
    await expect(page.getByRole("dialog", { name: /Test DoP on this device/ })).toBeVisible();
    await expect(page.getByText(/Volume held low/)).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/dsd-test-impl.png` });
    // leave cleanly: keep PCM
    await page.getByRole("button", { name: /No — keep PCM/ }).click();
  });
});
