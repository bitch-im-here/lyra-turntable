// ui-007 (design-006) — targeted fixed-size layout checks for the new player skin:
// Transport-in-card, the deck WITHOUT the EQ key, the Cassette player style and the
// segmented LED meter. NOT the whole proportional matrix (CLAUDE.md test scope): the
// main screen + EQ, for Turntable and Cassette, × M1/M2/M3 at the fixed window size,
// plus `tightSideMargins` + the File-menu overlay check. Also writes the run's shots.
import { test, expect, type Page } from "@playwright/test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { frameSnapshot, expectFramesStable, tightSideMargins, overlaysOnTop, type Frame } from "../real-app/layout-checks";

const URL = "/tests/ui/e2e/index.html";
const SHOTS = resolve(dirname(fileURLToPath(import.meta.url)), "../../../target/cc-runs/ui-007");

async function load(page: Page) {
  await page.setViewportSize({ width: 948, height: 760 });
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
  await page.evaluate(() =>
    (window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine({
      kind: "track", path: "C:/music/Album/Blue in Green.flac", title: "Blue in Green", artist: "Kind of Jazz Trio", album: "Night Sessions", durationSeconds: 337, source: "FLAC",
    }),
  );
  await page.evaluate(() => (window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine({ kind: "state", state: "playing" }));
  // A level so the meters are lit in the shots.
  await page.evaluate(() => (window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine({ kind: "level", peakL: 0.6, peakR: 0.45 }));
}

async function setMenu(page: Page, style: "m1" | "m2" | "m3") {
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  const label = style === "m1" ? "Header icon bar" : style === "m2" ? "Bottom dock" : "Side rail";
  await page.getByRole("radio", { name: label }).check();
  await page.keyboard.press("Escape");
}

async function setPlayer(page: Page, opts: { style: "turntable" | "cassette"; colour?: "orange" | "black"; meters?: "vu" | "led" }) {
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  await page.getByRole("radio", { name: opts.style === "cassette" ? "Cassette" : "Turntable", exact: true }).check();
  if (opts.style === "cassette" && opts.colour) {
    await page.getByRole("radio", { name: opts.colour === "orange" ? "Orange" : "Black + red", exact: true }).check();
  }
  if (opts.meters) {
    await page.getByRole("radio", { name: opts.meters === "led" ? "Segmented LED" : "Needle VU", exact: true }).check();
  }
  // Apply is disabled when the draft already equals the saved settings (e.g. the
  // turntable default on a fresh load): only click it when there is a change to apply.
  const apply = page.getByRole("button", { name: "Apply" });
  if (await apply.isEnabled()) await apply.click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(80);
}

async function openEq(page: Page) {
  await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
  await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
}

// Transport moved to the Now-playing card; the deck has NO EQ key.
test("transport lives in the Now-playing card, not on the deck", async ({ page }) => {
  await load(page);
  const transport = page.locator(".np-transport");
  await expect(transport).toBeVisible();
  await expect(transport.getByRole("button", { name: "Previous" })).toBeVisible();
  await expect(transport.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(transport.getByRole("button", { name: "Next" })).toBeVisible();
  // the deck SVG no longer contains an "Open the equalizer" key
  await expect(page.locator(".deck-svg").getByLabel(/equalizer/i)).toHaveCount(0);
  // the card play/pause drives the engine
  await page.locator(".np-transport").getByRole("button", { name: "Pause" }).click();
  await expect.poll(async () =>
    (await page.evaluate(() => (window as unknown as { __ipc: { cmd: string; args: Record<string, unknown> }[] }).__ipc))
      .some((c) => c.cmd === "engine_send" && (c.args.cmd as { type?: string })?.type === "pause"),
  ).toBe(true);
});

for (const menu of ["m1", "m2", "m3"] as const) {
  test(`fixed-size layout holds — ${menu} × turntable & cassette (main + eq)`, async ({ page }) => {
    await load(page);
    await setMenu(page, menu);

    const frames: { where: string; frame: Frame | null }[] = [];
    for (const style of ["turntable", "cassette"] as const) {
      await setPlayer(page, { style, colour: "orange", meters: style === "cassette" ? "led" : "vu" });
      // the right player is on screen
      await expect(page.locator(".stage .deck-svg")).toHaveAttribute("aria-label", style === "cassette" ? "Cassette deck" : "Turntable");
      for (const screen of ["main", "eq"] as const) {
        if (screen === "eq") await openEq(page);
        await tightSideMargins(page, `${menu}/${style}/${screen}`);
        frames.push({ where: `${menu}/${style}/${screen}`, frame: await frameSnapshot(page) });
        // File menu renders above all content, fully on screen
        await page.locator(".filebtn").click();
        await expect(page.locator(".popover [role=menuitem]").first()).toBeVisible();
        await overlaysOnTop(page, ".popover [role=menuitem]", `File @ ${menu}/${style}/${screen}`);
        await page.keyboard.press("Escape");
        if (screen === "eq") await page.keyboard.press("Escape"); // close EQ
      }
    }
    // The deck/VU/now-playing anchors are identical whether the player is the turntable
    // or the cassette (same .deck-svg/.vu-panel geometry), so nothing shifts on switch.
    expectFramesStable(frames, 2);
  });
}

// The segmented LED meter replaces the needle VU for the cassette default.
test("cassette default uses the segmented LED meter", async ({ page }) => {
  await load(page);
  await setPlayer(page, { style: "cassette", colour: "orange", meters: "led" });
  await expect(page.locator(".stage .vu-panel")).toHaveAttribute("aria-label", "Stereo LED meters");
  // switching back to the turntable restores the needle VU
  await setPlayer(page, { style: "turntable", meters: "vu" });
  await expect(page.locator(".stage .vu-panel")).toHaveAttribute("aria-label", "Stereo VU meters");
});

// ---- the run's screenshots (browser at 948×760) -------------------------------------
test("shots: main turntable / cassette orange / cassette black+LED / settings", async ({ page }) => {
  await load(page);

  // main M3 Turntable
  await setMenu(page, "m3");
  await setPlayer(page, { style: "turntable", meters: "vu" });
  await page.waitForTimeout(120);
  await page.screenshot({ path: `${SHOTS}/shot-main-m3-turntable.png` });

  // main M3 Cassette, orange + LED
  await setPlayer(page, { style: "cassette", colour: "orange", meters: "led" });
  await page.waitForTimeout(120);
  await page.screenshot({ path: `${SHOTS}/shot-main-m3-cassette-orange.png` });
  // close crop of the cassette deck
  const box = await page.locator(".stage .deck-svg").boundingBox();
  if (box) await page.screenshot({ path: `${SHOTS}/shot-cassette-crop.png`, clip: box });

  // main M2 Cassette, black + red + LED
  await setMenu(page, "m2");
  await setPlayer(page, { style: "cassette", colour: "black", meters: "led" });
  await page.waitForTimeout(120);
  await page.screenshot({ path: `${SHOTS}/shot-main-m2-cassette-black.png` });

  // Settings → Player section (open Settings, cassette selected so the Colour row shows)
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  await page.waitForTimeout(120);
  await page.screenshot({ path: `${SHOTS}/shot-settings-player.png` });
});
