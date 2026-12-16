// slsk-ui — the Soulseek screen in the browser layer (Vite build + mocked IPC).
// The MANDATORY layout checks for a new screen (CLAUDE.md): at the fixed 948×760
// window AND the small-work-area fallback, the Soulseek panel fills the SAME column
// as the playlist (right edge aligned, ux-008), the stage stays centred with tight
// margins, nothing clips / overflows / overlaps, and the bottom dock (now 9 buttons
// incl. Soulseek) still fits without clipping. It also writes the four required
// screenshots (setup, search w/ results, downloads w/ all 4 states, settings) to
// target/cc-runs/slsk-ui/. All data is mocked — no network, slskd or credentials.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import {
  SIZE_MATRIX, tightSideMargins, noHorizontalScroll, noClip, noOverflowBeyondWindow,
  noOverlap, panelRightEdgeAligned, visibleEdges,
} from "../real-app/layout-checks";

const URL = "/tests/ui/e2e/index.html";
const SHOT_DIR = "target/cc-runs/slsk-ui";

// 4 transfer rows — one of each state (active / queued / succeeded / failed).
const TRANSFERS = [
  { id: "t1", username: "flac_collector", filename: "C:\\x\\01 Blue in Green.flac", size: 58_000_000, bytesTransferred: 37_000_000, bytesRemaining: 21_000_000, percentComplete: 64, averageSpeed: 4_800_000, state: "InProgress", direction: "Download" },
  { id: "t2", username: "flac_collector", filename: "C:\\x\\02 Autumn Leaves.flac", size: 61_000_000, bytesTransferred: 0, bytesRemaining: 61_000_000, percentComplete: 0, averageSpeed: 0, state: "Queued, Remotely", direction: "Download", placeInQueue: 2 },
  { id: "t3", username: "hires_archive", filename: "C:\\x\\Blue in Green.dsf", size: 312_000_000, bytesTransferred: 312_000_000, bytesRemaining: 0, percentComplete: 100, averageSpeed: 0, state: "Completed, Succeeded", direction: "Download" },
  { id: "t4", username: "vinyl_rips_24", filename: "C:\\x\\Round Midnight.flac", size: 40_000_000, bytesTransferred: 8_000_000, bytesRemaining: 32_000_000, percentComplete: 20, averageSpeed: 0, state: "Completed, Errored", direction: "Download", exception: "user went offline" },
];

const SEARCH = {
  id: "srch-1", state: "Completed", isComplete: true, finished: true, responseCount: 31, fileCount: 112,
  groups: [
    { username: "flac_collector", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 5_200_000, fileCount: 2,
      folders: [{ folder: "C:\\x\\Bill Evans\\Portrait in Jazz [FLAC 24-96]", files: [
        { filename: "C:\\x\\01 Blue in Green.flac", name: "01 Blue in Green.flac", format: "FLAC", size: 58_200_000, bitDepth: 24, sampleRate: 96000, length: 327 },
        { filename: "C:\\x\\02 Autumn Leaves.flac", name: "02 Autumn Leaves.flac", format: "FLAC", size: 61_000_000, bitDepth: 24, sampleRate: 96000, length: 358 },
      ] }] },
    { username: "hires_archive", hasFreeUploadSlot: false, queueLength: 3, uploadSpeed: 1_100_000, fileCount: 1,
      folders: [{ folder: "C:\\x\\Bill Evans\\Blue in Green [DSD64]", files: [
        { filename: "C:\\x\\Blue in Green.dsf", name: "Blue in Green.dsf", format: "DSF", size: 312_000_000, length: 331 },
      ] }] },
  ],
};

async function load(page: Page, size: { width: number; height: number }) {
  await page.setViewportSize({ width: size.width, height: size.height });
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
  await page.evaluate(() =>
    (window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine({
      kind: "track", path: "C:/music/Album/Blue in Green.flac", title: "Blue in Green", artist: "Kind of Jazz Trio", album: "Night Sessions", durationSeconds: 337, source: "FLAC",
    }),
  );
  await page.evaluate(() => (window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine({ kind: "state", state: "playing" }));
}

const dockBtn = (page: Page) =>
  page.getByRole("navigation", { name: "Features" }).getByRole("button", { name: /Soulseek/ });

async function cardRight(page: Page): Promise<number> {
  const e = await visibleEdges(page, "#sidebar.card");
  expect(e, "playlist card not visible").not.toBeNull();
  return e!.right;
}

async function setEnabled(page: Page) {
  await page.evaluate(() =>
    (window as unknown as { __slskSet: (p: Record<string, unknown>) => void }).__slskSet({
      enabled: true, running: true, hasCredentials: true, serverState: "Connected, LoggedIn", pid: 4321,
    }),
  );
}

// The dock fits the window: its inner row does not overflow (no horizontal scroll).
async function dockFits(page: Page, where: string) {
  const over = await page.evaluate(() => {
    const inner = document.querySelector(".featmenu-inner") as HTMLElement | null;
    if (!inner) return 0;
    return inner.scrollWidth - inner.clientWidth;
  });
  expect(over, `dock overflows (scroll ${over}px) ${where}`).toBeLessThanOrEqual(2);
}

async function checkPanel(page: Page, where: string, playlistRight: number) {
  await expect(page.locator(".slsk-panel")).toBeVisible();
  await panelRightEdgeAligned(page, ".slsk-panel", playlistRight, where);
  await tightSideMargins(page, where);
  await noHorizontalScroll(page, where);
  await noClip(page, ".slsk-panel", where);
  await noOverflowBeyondWindow(page, ".slsk-panel");
  await noOverlap(page, ".slsk-panel .slsk-head, .slsk-panel .slsk-tabs, .slsk-panel .slsk-applybar");
  await dockFits(page, where);
}

test.describe("Soulseek screen — layout (fixed + small work area)", () => {
  for (const size of SIZE_MATRIX) {
    test(`panel fills the playlist column, dock fits, nothing clips @ ${size.name}`, async ({ page }) => {
      await load(page, size);
      const playlistRight = await cardRight(page);

      // Setup (off): first-run view in place of the tabs.
      await dockBtn(page).click();
      await expect(page.getByRole("button", { name: "Enable Soulseek" })).toBeVisible();
      await checkPanel(page, `setup@${size.name}`, playlistRight);

      // Enable → the three tabs. Re-open so the panel re-reads status immediately.
      await setEnabled(page);
      await page.keyboard.press("Escape");
      await dockBtn(page).click();
      await expect(page.getByRole("tab", { name: "Search" })).toBeVisible();
      await checkPanel(page, `search@${size.name}`, playlistRight);

      // Search with results.
      await page.getByLabel("Search").fill("Bill Evans");
      await page.getByRole("button", { name: "Search" }).click();
      await page.evaluate((u) => (window as unknown as { __slskEmitSearch: (x: unknown) => void }).__slskEmitSearch(u), SEARCH);
      await expect(page.getByText(/search complete/)).toBeVisible();
      await checkPanel(page, `results@${size.name}`, playlistRight);

      // Downloads with all four states.
      await page.evaluate((t) => (window as unknown as { __slskEmitTransfers: (x: unknown[]) => void }).__slskEmitTransfers(t), TRANSFERS);
      await page.getByRole("tab", { name: /Downloads/ }).click();
      await expect(page.getByText(/Added to library/)).toBeVisible();
      await checkPanel(page, `downloads@${size.name}`, playlistRight);

      // Settings tab.
      await page.getByRole("tab", { name: "Settings" }).click();
      await expect(page.getByText("Soulseek plugin")).toBeVisible();
      await checkPanel(page, `settings@${size.name}`, playlistRight);
    });
  }
});

test.describe("Soulseek screenshots (948×760, mocked data)", () => {
  test("captures setup / search / downloads / settings", async ({ page }) => {
    mkdirSync(SHOT_DIR, { recursive: true });
    await load(page, { width: 948, height: 760 });

    // 1. Setup (off by default)
    await dockBtn(page).click();
    await expect(page.getByRole("button", { name: "Enable Soulseek" })).toBeVisible();
    await page.screenshot({ path: `${SHOT_DIR}/slsk-setup.png` });

    // 2. Search with results
    await setEnabled(page);
    await page.keyboard.press("Escape");
    await dockBtn(page).click();
    await expect(page.getByRole("tab", { name: "Search" })).toBeVisible();
    await page.getByLabel("Search").fill("Bill Evans — Blue in Green");
    await page.getByRole("button", { name: "Search" }).click();
    await page.evaluate((u) => (window as unknown as { __slskEmitSearch: (x: unknown) => void }).__slskEmitSearch(u), SEARCH);
    await expect(page.getByText(/search complete/)).toBeVisible();
    await page.screenshot({ path: `${SHOT_DIR}/slsk-search.png` });

    // 3. Downloads — all four states
    await page.evaluate((t) => (window as unknown as { __slskEmitTransfers: (x: unknown[]) => void }).__slskEmitTransfers(t), TRANSFERS);
    await page.getByRole("tab", { name: /Downloads/ }).click();
    await expect(page.getByText(/Added to library/)).toBeVisible();
    await expect(page.getByText(/Failed · user went offline/)).toBeVisible();
    await page.screenshot({ path: `${SHOT_DIR}/slsk-downloads.png` });

    // 4. Settings
    await page.getByRole("tab", { name: "Settings" }).click();
    await expect(page.getByText("Soulseek plugin")).toBeVisible();
    await page.screenshot({ path: `${SHOT_DIR}/slsk-settings.png` });
  });
});
