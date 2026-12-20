// P8.3b — browser e2e against the Vite build with mocked Tauri IPC. Verifies the
// controls a user touches and the 0.4.1 fixes in a real browser engine with real
// layout. Each spec records the IPC commands the app issued (window.__ipc) and
// asserts them, and drops a screenshot into target/ui/e2e-screens/.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const URL = "/tests/ui/e2e/index.html";
const SHOTS = resolve(HERE, "../../../target/ui/e2e-screens");
mkdirSync(SHOTS, { recursive: true });

type Call = { cmd: string; args: Record<string, unknown> };
const ipc = (page: Page) => page.evaluate(() => (window as unknown as { __ipc: Call[] }).__ipc);
const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}.png` });

async function load(page: Page) {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  // native backend connects and the Mixtape loads its three tracks. A cold Vite
  // dev server pre-bundles deps on first hit (and may hard-reload once), so allow
  // generous time for the first render.
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
}

const VIET = /[À-ÖØ-öø-ɏḀ-ỿ]/;

test.describe("Lyra Turntable UI — browser e2e (mocked IPC)", () => {
  test("loads the app, connects to the native backend, shows the playlist", async ({ page }) => {
    await load(page);
    await expect(page.locator(".status")).toHaveText("Lyra");
    await expect(page.locator(".list > li .t").first()).toHaveText(/Alpha Track/);
    await shot(page, "01-loaded");
  });

  test("no Vietnamese text anywhere (fix #1)", async ({ page }) => {
    await load(page);
    await page.getByRole("button", { name: /File/ }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    const menuText = (await page.getByRole("menu").textContent()) ?? "";
    await page.keyboard.press("Escape");
    // menu-001: Settings is a right panel; the title-bar ⚙ and the menu entry share
    // the "Settings" name, so open via the first.
    await page.getByRole("button", { name: "Settings" }).first().click();
    await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
    const bodyText = (await page.locator("body").textContent()) ?? "";
    const offenders = [...(menuText + bodyText)].filter((ch) => VIET.test(ch));
    expect(offenders, `Vietnamese chars: ${JSON.stringify(offenders)}`).toEqual([]);
    await shot(page, "02-settings-english");
  });

  test("Settings dropdowns open and persist (fix #2)", async ({ page }) => {
    await load(page);
    await page.getByRole("button", { name: "Settings" }).first().click();
    const dialog = page.getByRole("region", { name: "Settings" });
    // Mode dropdown: open, list, pick 'shared'
    const modeField = dialog.locator("fieldset", { hasText: "Mode" });
    await modeField.getByRole("button").click();
    await expect(page.getByRole("listbox")).toBeVisible();
    await expect(page.getByRole("option")).toHaveCount(2);
    await expect(page.getByRole("option", { name: "ASIO" })).toHaveCount(0);
    await shot(page, "03-mode-dropdown-open");
    await page.getByRole("option", { name: "WASAPI shared (not bit-perfect)" }).click();
    // menu-001 (R14): changes are pending until Apply; persist then assert.
    await dialog.getByRole("button", { name: "Apply" }).click();
    await expect.poll(async () => {
      const calls = await ipc(page);
      return calls.filter((c) => c.cmd === "settings_set").at(-1)?.args.settings;
    }).toMatchObject({ mode: "shared" });
    // DSD delivery is now per-device radios (feat-ui-002): Convert to PCM is the
    // safe default, and DoP needs a test first.
    await expect(dialog.getByText("DSD delivery")).toBeVisible();
    await expect(page.getByRole("radio", { name: /Convert to PCM/ })).toBeChecked();
    await expect(dialog.getByText(/needs test first/)).toBeVisible();
  });

  test("backend radio switches and persists", async ({ page }) => {
    await load(page);
    await page.getByRole("button", { name: "Settings" }).first().click();
    const dialog = page.getByRole("region", { name: "Settings" });
    // The legacy foobar2000 radio lives inside a collapsed <details> (Advanced /
    // Legacy). Expand it first — a real browser hides collapsed <details> content.
    await page.locator("summary", { hasText: "Advanced / Legacy" }).click();
    await page.getByRole("radio", { name: /foobar2000 \(requires foobar2000\)/ }).check();
    // menu-001 (R14): persist via Apply, then assert.
    await dialog.getByRole("button", { name: "Apply" }).click();
    await expect.poll(async () => (await ipc(page)).filter((c) => c.cmd === "settings_set").at(-1)?.args.settings)
      .toMatchObject({ backend: "foobar" });
  });

  test("volume knob drives endpoint volume (fix #3)", async ({ page }) => {
    await load(page);
    const knob = page.getByRole("slider", { name: "Volume" });
    await knob.hover();
    await page.mouse.wheel(0, -120); // wheel up
    await expect.poll(async () => (await ipc(page)).some((c) => c.cmd === "endpoint_volume_set")).toBe(true);
    const sets = (await ipc(page)).filter((c) => c.cmd === "endpoint_volume_set");
    expect(sets.at(-1)!.args.level as number).toBeGreaterThan(0.5);
    await shot(page, "04-volume");
  });

  test("playlist select / Ctrl-click / Shift-click (fix #4)", async ({ page }) => {
    await load(page);
    const rows = page.locator(".list > li");
    await rows.nth(0).locator("button.row").click();
    await expect(rows.nth(0)).toHaveAttribute("data-sel", "true");
    await rows.nth(2).locator("button.row").click({ modifiers: ["Control"] });
    await expect(rows.nth(2)).toHaveAttribute("data-sel", "true");
    await expect(rows.nth(0)).toHaveAttribute("data-sel", "true");
    await rows.nth(0).locator("button.row").click({ modifiers: ["Shift"] });
    for (let i = 0; i < 3; i++) await expect(rows.nth(i)).toHaveAttribute("data-sel", "true");
    await shot(page, "05-selection");
  });

  test("double-click plays a track (engine_send playAt)", async ({ page }) => {
    await load(page);
    await page.locator(".list > li").nth(1).locator("button.row").dblclick();
    await expect.poll(async () =>
      (await ipc(page)).some((c) => c.cmd === "engine_send" && (c.args.cmd as { type?: string })?.type === "playAt"),
    ).toBe(true);
  });

  test("Delete removes the selected track (playlists_remove)", async ({ page }) => {
    await load(page);
    const rows = page.locator(".list > li");
    await rows.nth(1).locator("button.row").click();
    await page.locator(".list").press("Delete");
    await expect(rows).toHaveCount(2);
    expect((await ipc(page)).some((c) => c.cmd === "playlists_remove")).toBe(true);
  });

  test("drag reorders a track (playlists_reorder) — fix #4, real layout", async ({ page }) => {
    await load(page);
    const rows = page.locator(".list > li");
    const b2 = (await rows.nth(2).boundingBox())!;
    const b0 = (await rows.nth(0).boundingBox())!;
    await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2);
    await page.mouse.down();
    // move up past each row's midpoint in steps so the reorder preview updates
    await page.mouse.move(b0.x + b0.width / 2, b0.y + 4, { steps: 12 });
    await shot(page, "06-dragging");
    await page.mouse.up();
    // Rows are named by their stable id: "Charlie Tune" lands in front of "Alpha Track".
    await expect.poll(async () => {
      const args = (await ipc(page)).find((c) => c.cmd === "playlists_reorder")?.args;
      return !!args && typeof args.rowId === "number" && typeof args.beforeRowId === "number";
    }).toBe(true);
    await expect(page.locator(".list > li .t").first()).toContainText("Charlie Tune");
    await expect(page.locator(".list > li .t").nth(1)).toContainText("Alpha Track");
  });

  test("transport play button drives the engine", async ({ page }) => {
    await load(page);
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(async () =>
      (await ipc(page)).some((c) => c.cmd === "engine_send" && (c.args.cmd as { type?: string })?.type === "play"),
    ).toBe(true);
  });

  test("sidebar drawer toggles", async ({ page }) => {
    await load(page);
    const drawer = page.locator("button.drawer");
    await expect(drawer).toHaveAttribute("aria-expanded", "true");
    await drawer.click();
    await expect(drawer).toHaveAttribute("aria-expanded", "false");
    await shot(page, "07-sidebar-collapsed");
  });

  test("per-track loop count updates playlist and sends setQueueLoops", async ({ page }) => {
    await load(page);
    const input = page.getByLabel("Loop count for Bravo Song");
    await input.fill("3");
    await input.press("Enter");
    await expect.poll(async () =>
      (await ipc(page)).some((c) => c.cmd === "playlists_set_loop" && typeof c.args.rowId === "number" && c.args.loopCount === 3),
    ).toBe(true);
    await expect(page.locator(".list > li").nth(1).locator(".row-loop.on")).toBeVisible();
    await page.locator(".list > li").nth(1).locator("button.row").dblclick();
    await expect.poll(async () =>
      (await ipc(page)).some(
        (c) =>
          c.cmd === "engine_send" &&
          (c.args.cmd as { type?: string; loops?: number[] })?.type === "setQueueLoops" &&
          (c.args.cmd as { loops?: number[] })?.loops?.[1] === 3,
      ),
    ).toBe(true);
  });

  test("playlist search filters case/space-insensitively and sort reorders persisted list", async ({ page }) => {
    await load(page);
    const search = page.getByLabel("Search tracks");
    await search.fill("bravo  song");
    await expect(page.locator(".list > li")).toHaveCount(1);
    await expect(page.locator(".list > li .t").first()).toContainText("Bravo Song");
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(page.locator(".list > li")).toHaveCount(3);

    await page.getByRole("button", { name: /^Sort playlist/ }).click();
    await page.getByRole("option", { name: "Title · Z–A" }).click();
    await expect.poll(async () =>
      (await ipc(page)).some((c) => c.cmd === "playlists_reorder_list"),
    ).toBe(true);
    await expect(page.locator(".list > li .t").first()).toContainText("Charlie Tune");
  });

  test("dynamic resize scales the stage cleanly across small and large windows with Maximize control", async ({ page }) => {
    await load(page);
    await expect(page.getByRole("button", { name: "Maximize" })).toBeVisible();
    for (const [w, h] of [[680, 520], [1280, 900]] as const) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(80);
      const metrics = await page.evaluate(() => {
        const frame = document.querySelector(".appframe")?.getBoundingClientRect();
        const stage = document.querySelector(".stage")?.getBoundingClientRect();
        return {
          fitW: !!frame && !!stage && stage.width <= frame.width + 1,
          fitH: !!frame && !!stage && stage.height <= frame.height + 1,
          scale: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 0,
        };
      });
      expect(metrics.fitW).toBe(true);
      expect(metrics.fitH).toBe(true);
      expect(metrics.scale).toBeGreaterThan(0.3);
    }
  });

  test("collapse toggle works on Settings and Equalizer screens as well as Playlists", async ({ page }) => {
    await load(page);
    await page.getByRole("button", { name: "Settings" }).first().click();
    await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
    await page.locator(".shell .drawer").click();
    await expect(page.locator(".shell.closed")).toBeVisible();
    await page.locator(".shell .drawer").click();
    await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();

    await page.getByRole("button", { name: "Equalizer" }).first().click();
    await expect(page.getByRole("dialog", { name: "Equalizer" })).toBeVisible();
    await page.locator(".eq-overlay .drawer").click();
    await expect(page.getByRole("dialog", { name: "Equalizer" })).toBeHidden();
    await page.locator(".shell .drawer").click();
    await expect(page.getByRole("dialog", { name: "Equalizer" })).toBeVisible();
  });
});
