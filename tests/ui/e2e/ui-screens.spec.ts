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
const emit = (page: Page, p: unknown) => page.evaluate((pp) => (window as unknown as { __emitEngine: Emit }).__emitEngine(pp), p);

async function load(page: Page) {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
}

// Switch to the 12-track "Evening Set" so the playlist panel is full, start a
// track playing, and feed a VU level so the needles move.
async function playWithLevel(page: Page) {
  // select the full playlist via the picker
  await page.locator(".plhead .dd .dd-btn").click();
  await page.locator(".plhead .dd .dd-list li", { hasText: "Evening Set" }).click();
  await expect(page.locator(".list > li")).toHaveCount(12);
  await page.locator(".list > li").nth(0).locator("button.row").dblclick();
  const emit = await emitter(page);
  emit({ kind: "format", sourceDesc: "24/96", deviceDesc: "24/96", bitPerfect: true, badge: "FLAC 24/96 → 24/96 ✓" });
  emit({ kind: "track", path: "Blue in Green", title: "Blue in Green", artist: "Miles-style quartet", album: "Evening Set", durationSeconds: 327, source: "FLAC" });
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
    await expect(page.locator(".np-card .np-title")).toHaveText(/Blue in Green/);
    await page.screenshot({ path: `${SHOTS}/main-player-impl.png` });
  });

  test("EQ graphic — two-column with deck", async ({ page }) => {
    await load(page);
    await playWithLevel(page);
    await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
    await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
    await page.getByLabel(/enable eq/i).check({ force: true });
    await page.getByRole("button", { name: /preset/i }).click();
    await page.getByRole("option", { name: "Bass boost" }).click();
    await expect(page.locator(".eq-faders .eq-fader")).toHaveCount(10);
    await expect(page.locator(".eq-deck .vu-panel")).toBeVisible();
    // geometry guards (visual regression): header + tabs + status strip present,
    // the chart fills its card, nothing clipped above the window.
    await expect(page.locator(".eq-kicker")).toBeVisible();
    await expect(page.locator(".eq-h1")).toBeVisible();
    await expect(page.getByRole("tablist")).toBeVisible();
    await expect(page.locator(".eq-statusstrip")).toBeVisible();
    const g = await page.evaluate(() => {
      const card = document.querySelector(".eq-curve")!.getBoundingClientRect();
      const svg = document.querySelector(".eq-curve svg")!.getBoundingClientRect();
      const kicker = document.querySelector(".eq-kicker")!.getBoundingClientRect();
      const panel = document.querySelector(".eq-panel")!.getBoundingClientRect();
      return { chartRatio: svg.height / card.height, kickerTop: Math.round(kicker.top), panelRight: Math.round(panel.right), panelTop: Math.round(panel.top), W: window.innerWidth };
    });
    expect(g.chartRatio, "chart svg should fill ≥50% of its card").toBeGreaterThan(0.5);
    expect(g.kickerTop, "panel header must not be clipped above the window").toBeGreaterThanOrEqual(0);
    expect(g.panelTop).toBeGreaterThanOrEqual(0);
    expect(g.panelRight).toBeLessThanOrEqual(g.W + 1);
    await page.screenshot({ path: `${SHOTS}/eq-graphic-impl.png` });
  });

  test("EQ parametric — two-column with deck", async ({ page }) => {
    await load(page);
    await playWithLevel(page);
    await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
    await page.getByLabel(/enable eq/i).check({ force: true });
    await page.getByRole("tab", { name: "Parametric" }).dispatchEvent("click");
    await expect(page.getByRole("heading", { name: "Parametric EQ" })).toBeVisible();
    // Seed 5 filters like the design so the curve is shaped, not flat.
    const specs = [
      { type: "Low shelf", freq: 80, gain: 4.5, q: 0.7 },
      { type: "Peak", freq: 220, gain: -3, q: 1.4 },
      { type: "Peak", freq: 1200, gain: 2, q: 1 },
      { type: "Peak", freq: 3500, gain: -2.5, q: 2 },
      { type: "High shelf", freq: 9000, gain: 3.5, q: 0.7 },
    ];
    const add = page.locator(".eq-filters > button.eq-btn");
    for (let i = 0; i < specs.length; i++) await add.dispatchEvent("click");
    const rows = page.locator(".eq-filters tbody tr");
    await expect(rows).toHaveCount(5);
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      const row = rows.nth(i);
      await row.locator(".dd-btn").dispatchEvent("click");
      await page.getByRole("option", { name: s.type, exact: true }).click();
      await row.getByLabel(`Freq ${i + 1}`, { exact: true }).fill(String(s.freq));
      await row.getByLabel(`Gain ${i + 1}`, { exact: true }).fill(String(s.gain));
      await row.getByLabel(`Q ${i + 1}`, { exact: true }).fill(String(s.q));
    }
    // curve nodes present (5 coloured nodes)
    await expect(page.locator(".eq-curve circle")).toHaveCount(5);
    // geometry guard: no filters-table column clipped (every header cell's right
    // edge is within the table's right edge).
    const clip = await page.evaluate(() => {
      const table = document.querySelector(".eq-filters table")!.getBoundingClientRect();
      const ths = [...document.querySelectorAll(".eq-filters thead th")];
      return ths.filter((th) => th.getBoundingClientRect().right > table.right + 1).length;
    });
    expect(clip, "no filters-table column may be clipped").toBe(0);
    await page.screenshot({ path: `${SHOTS}/eq-parametric-impl.png` });
  });

  test("EQ badge — deck EQ key reads ON", async ({ page }) => {
    await load(page);
    await playWithLevel(page);
    await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
    await page.getByLabel(/enable eq/i).check({ force: true });
    // The real engine re-emits the processed format on EQ enable; the mock does
    // not, so emit it here to make the badge honestly amber (not stale green).
    await emit(page, { kind: "format", sourceDesc: "24/96", deviceDesc: "24/96", bitPerfect: false, badge: "Processed · EQ (64-bit float)" });
    await page.keyboard.press("Escape"); // close the EQ — window controls live in the fixed title bar (R19)
    await expect(page.locator("text=OFF")).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/eq-badge-impl.png` });
  });

  // The DoP-capable device (dev-xmos) is pre-selected in the mock, so the DSD
  // delivery section is already device-scoped on open.
  test("DSD device settings — per-device radios", async ({ page }) => {
    await load(page);
    await page.getByRole("button", { name: "Settings" }).first().click();
    const dialog = page.getByRole("region", { name: "Settings" });
    await expect(dialog.getByText(/Remembered for this device/)).toBeVisible();
    await expect(page.getByRole("radio", { name: /Convert to PCM/ })).toBeChecked();
    await expect(page.getByText(/needs test first/)).toBeVisible();
    // menu-001: Settings is a scrolling right panel now; bring the delivery badges
    // into view before the geometry guards.
    await page.locator(".dsd-badges").scrollIntoViewIfNeeded();
    // geometry guards: radios are normal-sized (not full-width 38px boxes), and the
    // delivery badges sit within the panel (not clipped past its right/bottom edge).
    const dsd = await page.evaluate(() => {
      const radios = [...document.querySelectorAll(".dsd-opt input[type=radio]")].map((r) => r.getBoundingClientRect().width);
      const chips = [...document.querySelectorAll(".dsd-chip")].map((c) => c.getBoundingClientRect());
      const panel = document.querySelector(".set-panel")!.getBoundingClientRect();
      return {
        maxRadio: Math.max(...radios),
        chipsBottom: Math.max(...chips.map((c) => c.bottom)),
        chipsRight: Math.max(...chips.map((c) => c.right)),
        panelBottom: panel.bottom,
        panelRight: panel.right,
      };
    });
    expect(dsd.maxRadio, "radios must be ≤20px, not stretched").toBeLessThanOrEqual(20);
    expect(dsd.chipsRight, "delivery badges must sit within the panel (not clipped sideways)").toBeLessThanOrEqual(dsd.panelRight + 1);
    expect(dsd.chipsBottom, "delivery badges must sit within the panel (not clipped)").toBeLessThanOrEqual(dsd.panelBottom + 1);
    await page.screenshot({ path: `${SHOTS}/dsd-settings-impl.png` });
  });

  test("DSD Test DoP flow — safe test dialog", async ({ page }) => {
    await load(page);
    await page.getByRole("button", { name: "Settings" }).first().click();
    await page.getByRole("button", { name: /Test DoP/ }).click();
    await expect(page.getByRole("dialog", { name: /Test DoP on this device/ })).toBeVisible();
    await expect(page.getByText(/Volume held low/)).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/dsd-test-impl.png` });
    // leave cleanly: keep PCM
    await page.getByRole("button", { name: /No — keep PCM/ }).click();
  });
});
