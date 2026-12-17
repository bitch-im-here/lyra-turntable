// feat-ui-002 — robustness / stress tests (CLAUDE.md "Definition of done").
// Each test drives one control hard and asserts no crash + the expected outcome.
// Runs against the Vite build with mocked IPC; window.__ipc records every command.
import { test, expect, type Page } from "@playwright/test";

const URL = "/tests/ui/e2e/index.html";
type Call = { cmd: string; args: Record<string, unknown> };
const ipc = (page: Page) => page.evaluate(() => (window as unknown as { __ipc: Call[] }).__ipc);
type Emit = (p: unknown) => void;
const emit = (page: Page, p: unknown) => page.evaluate((pp) => (window as unknown as { __emitEngine: Emit }).__emitEngine(pp), p);

test.use({ viewport: { width: 1040, height: 724 } });

// Fail any test that throws an uncaught page error during the storm.
let errors: string[] = [];
test.beforeEach(({ page }) => {
  errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
});
test.afterEach(() => {
  expect(errors, errors.join("\n")).toEqual([]);
});

async function load(page: Page) {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
}
async function startPlaying(page: Page) {
  await emit(page, { kind: "track", path: "Alpha Track", title: "Alpha Track", artist: "T", album: "A", durationSeconds: 200 });
  await emit(page, { kind: "state", state: "playing" });
  await emit(page, { kind: "position", frame: 0, seconds: 20 });
}

test.describe("feat-ui-002 stress", () => {
  test("rapid volume up/down — no stuck value, device volume follows", async ({ page }) => {
    await load(page);
    const knob = page.getByRole("slider", { name: "Volume" });
    await knob.hover();
    for (let i = 0; i < 40; i++) await page.mouse.wheel(0, i % 2 ? -120 : 120);
    await expect.poll(async () => (await ipc(page)).filter((c) => c.cmd === "endpoint_volume_set").length).toBeGreaterThan(20);
    const sets = (await ipc(page)).filter((c) => c.cmd === "endpoint_volume_set");
    for (const s of sets) {
      const v = s.args.level as number;
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });

  test("rapid next/prev/play-at — engine driven, no wrong state", async ({ page }) => {
    await load(page);
    await startPlaying(page);
    const next = page.getByRole("button", { name: "Next" });
    const prev = page.getByRole("button", { name: "Previous" });
    for (let i = 0; i < 25; i++) await (i % 2 ? prev : next).click();
    for (let i = 0; i < 3; i++) await page.locator(".list > li").nth(i).locator("button.row").dblclick();
    await expect.poll(async () => (await ipc(page)).filter((c) => c.cmd === "engine_send").length).toBeGreaterThan(20);
  });

  test("rapid playlist switching", async ({ page }) => {
    await load(page);
    const picker = page.locator(".plhead .dd .dd-btn");
    const list = page.locator(".plhead .dd .dd-list");
    for (let i = 0; i < 12; i++) {
      await picker.click();
      await expect(list).toBeVisible();
      await list.locator("li").nth(i % 2).click();
      await expect(list).toBeHidden();
    }
    // the picker still works and the app did not crash
    await expect(picker).toBeVisible();
  });

  test("add a duplicate track is de-duplicated (no duplicate rows)", async ({ page }) => {
    await load(page);
    const rows = page.locator(".list > li");
    await expect(rows).toHaveCount(3);
    // Add a brand-new location → one new row.
    const addLoc = async (url: string) => {
      await page.getByRole("button", { name: /File/ }).click();
      await page.getByRole("menuitem", { name: /Add location/ }).click();
      const input = page.locator(".dialog input#askv");
      await input.fill(url);
      await page.getByRole("button", { name: "Add", exact: true }).click();
    };
    await addLoc("http://stream/one.flac");
    await expect(rows).toHaveCount(4, { timeout: 8000 });
    // Add the exact same location again → still 4 (de-duplicated).
    await addLoc("http://stream/one.flac");
    await page.waitForTimeout(1200);
    await expect(rows).toHaveCount(4);
  });

  test("remove + reorder while playing", async ({ page }) => {
    await load(page);
    await startPlaying(page);
    const rows = page.locator(".list > li");
    // reorder: drag row 2 to the top
    const b2 = (await rows.nth(2).boundingBox())!;
    const b0 = (await rows.nth(0).boundingBox())!;
    await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2);
    await page.mouse.down();
    await page.mouse.move(b0.x + b0.width / 2, b0.y + 4, { steps: 10 });
    await page.mouse.up();
    await expect.poll(async () => (await ipc(page)).some((c) => c.cmd === "playlists_reorder")).toBe(true);
    // remove the first row
    await rows.nth(0).locator("button.row").click();
    await page.locator(".list").press("Delete");
    await expect(rows).toHaveCount(2);
  });

  test("repeated seek via the Now playing bar and the sidebar", async ({ page }) => {
    await load(page);
    await startPlaying(page);
    const bar = page.locator(".np-card .np-bar");
    const box = (await bar.boundingBox())!;
    for (let i = 0; i < 15; i++) {
      await page.mouse.click(box.x + (box.width * (i % 10)) / 10, box.y + box.height / 2);
    }
    await expect.poll(async () => (await ipc(page)).filter((c) => c.cmd === "engine_send" && (c.args.cmd as { type?: string })?.type === "seek").length).toBeGreaterThan(5);
  });

  test("pause/resume storm", async ({ page }) => {
    await load(page);
    for (let i = 0; i < 30; i++) {
      await emit(page, { kind: "state", state: i % 2 ? "playing" : "paused" });
      await page.getByRole("button", { name: i % 2 ? "Pause" : "Play", exact: true }).click();
    }
    await expect.poll(async () => (await ipc(page)).filter((c) => c.cmd === "engine_send").length).toBeGreaterThan(15);
  });

  test("backend switch Lyra <-> foobar2000 repeatedly", async ({ page }) => {
    await load(page);
    await page.getByRole("button", { name: "Settings" }).first().click();
    const dialog = page.getByRole("region", { name: "Settings" });
    const apply = dialog.getByRole("button", { name: "Apply" });
    const summary = page.locator("summary", { hasText: "Advanced / Legacy" });
    const fb = page.getByRole("radio", { name: /foobar2000 \(requires foobar2000\)/ });
    const lyra = page.getByRole("radio", { name: /Lyra \(bit-perfect\)/ });
    for (let i = 0; i < 8; i++) {
      if (i % 2 === 0) {
        // Switching to native collapses the Advanced/Legacy <details>, hiding the
        // foobar radio — re-expand it before selecting foobar again.
        if (await fb.isHidden()) await summary.click();
        await fb.check();
      } else {
        await lyra.check();
      }
      await apply.click(); // menu-001 (R14): persist each switch via Apply
    }
    await expect.poll(async () => (await ipc(page)).filter((c) => c.cmd === "settings_set").length).toBeGreaterThan(6);
  });

  test("change device / mode / EQ while playing", async ({ page }) => {
    await load(page);
    await startPlaying(page);
    await page.getByRole("button", { name: "Settings" }).first().click();
    const dialog = page.getByRole("region", { name: "Settings" });
    const apply = dialog.getByRole("button", { name: "Apply" });
    // flip mode a few times (pending until Apply — persist each, R14)
    const modeField = dialog.locator("fieldset", { hasText: "Mode" });
    for (let i = 0; i < 6; i++) {
      await modeField.getByRole("button").click();
      // Start on 'shared' (the mock saves 'exclusive') so every pick is a real change
      // and Apply is enabled each iteration.
      await page.getByRole("option", { name: i % 2 ? "WASAPI exclusive (bit-perfect)" : "WASAPI shared (not bit-perfect)" }).click();
      await apply.click();
    }
    // toggle the VU meters a few times
    const vu = dialog.getByRole("checkbox");
    for (let i = 0; i < 6; i++) { await vu.first().click(); await apply.click(); }
    await expect.poll(async () => (await ipc(page)).filter((c) => c.cmd === "settings_set").length).toBeGreaterThan(8);
  });

  test("fast EQ fader drags and preset switching", async ({ page }) => {
    await load(page);
    await page.getByRole("toolbar", { name: "Features" }).getByRole("button", { name: "Equalizer", exact: true }).click();
    await page.getByLabel(/enable eq/i).check({ force: true });
    const tracks = page.locator(".eq-faders .eq-track");
    for (let i = 0; i < 10; i++) {
      const t = tracks.nth(i);
      const b = (await t.boundingBox())!;
      await page.mouse.move(b.x + b.width / 2, b.y + 4);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height - 4, { steps: 4 });
      await page.mouse.up();
    }
    // switch presets rapidly
    for (const name of ["Vocal", "Classical", "Flat", "Bass boost"]) {
      await page.getByRole("button", { name: /preset/i }).click();
      await page.getByRole("option", { name, exact: true }).click();
    }
    await expect(page.locator(".eq-faders .eq-fader")).toHaveCount(10);
  });

  test("Test DoP cancel leaves PCM and restores volume", async ({ page }) => {
    await load(page);
    await page.getByRole("button", { name: "Settings" }).first().click();
    // dev-xmos (DoP-capable) is pre-selected in the mock.
    await page.getByRole("button", { name: /Test DoP/ }).click();
    await expect(page.getByRole("dialog", { name: /Test DoP on this device/ })).toBeVisible();
    await page.getByRole("button", { name: /No — keep PCM/ }).click();
    // test engine stopped, volume restored to the pre-test value
    await expect.poll(async () => (await ipc(page)).some((c) => c.cmd === "dsd_test_stop")).toBe(true);
    const vols = (await ipc(page)).filter((c) => c.cmd === "endpoint_volume_set");
    expect(vols.at(-1)!.args.level).toBe(0.5);
  });
});
