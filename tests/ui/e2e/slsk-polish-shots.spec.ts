// slsk-polish deliverable screenshots (948×760, fully mocked — no network, no slskd,
// no credentials). Captures the three states the run must hand to Hoai:
//   1. Settings → Shared folders listing the library roots (unchecked, read-only).
//   2. Downloads with a finished row (normal Play) + an "Importing…" row (task 4).
//   3. "Show in Library" revealing the downloaded file selected in the Default Playlist
//      (task 2).
// Also asserts the key behaviours so these are real tests, not just screenshots.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";

const URL = "/tests/ui/e2e/index.html";
const SHOT_DIR = "target/cc-runs/slsk-polish";
const SIZE = { width: 948, height: 760 };

async function load(page: Page) {
  await page.setViewportSize(SIZE);
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
}

async function openSoulseek(page: Page) {
  await page.evaluate(() =>
    (window as unknown as { __slskSet: (p: Record<string, unknown>) => void }).__slskSet({
      enabled: true, running: true, hasCredentials: true, username: "hoai_listens",
      serverState: "Connected, LoggedIn", pid: 4321,
      downloadsDir: "C:\\Users\\You\\Music\\Lyra Soulseek",
    }),
  );
  await page.getByRole("navigation", { name: "Features" }).getByRole("button", { name: /Soulseek/ }).click();
  await expect(page.getByRole("tab", { name: "Search" })).toBeVisible();
}

const ROOTS = ["C:\\Users\\You\\Music", "D:\\Hi-Res Library", "E:\\Vinyl Rips"];

// A succeeded transfer whose import HAS landed (Play is a normal button).
const DONE_WITH_PATH = {
  id: "t-done", username: "flac_collector", filename: "C:\\x\\Bill Evans\\01 Blue in Green.flac",
  size: 58_000_000, bytesTransferred: 58_000_000, bytesRemaining: 0, percentComplete: 100,
  averageSpeed: 0, state: "Completed, Succeeded", direction: "Download",
};
// A succeeded transfer whose import has NOT landed yet (shows "Importing…").
const DONE_IMPORTING = {
  id: "t-importing", username: "hires_archive", filename: "C:\\x\\Keith Jarrett\\Köln Concert.flac",
  size: 92_000_000, bytesTransferred: 92_000_000, bytesRemaining: 0, percentComplete: 100,
  averageSpeed: 0, state: "Completed, Succeeded", direction: "Download",
};
const LOCAL_PATH = "C:\\Users\\You\\Music\\Lyra Soulseek\\Bill Evans - Blue in Green.flac";

test.describe("slsk-polish deliverables", () => {
  test("Settings → Shared folders lists the library roots (unchecked, read-only)", async ({ page }) => {
    mkdirSync(SHOT_DIR, { recursive: true });
    await load(page);
    await page.evaluate((roots) =>
      (window as unknown as { __slskSetRoots: (r: string[]) => void }).__slskSetRoots(roots), ROOTS);
    await openSoulseek(page);
    await page.getByRole("tab", { name: "Settings" }).click();

    // Each root shows as an unchecked checkbox tagged read-only (default: nothing shared).
    for (const root of ROOTS) {
      const row = page.locator("label.slsk-share-row", { hasText: root });
      await expect(row).toBeVisible();
      await expect(row.getByRole("checkbox")).not.toBeChecked();
      await expect(row.getByText("read-only")).toBeVisible();
    }
    await page.screenshot({ path: `${SHOT_DIR}/settings-library-roots.png` });
  });

  test("Downloads shows a finished row (normal Play) + an Importing… row (task 4)", async ({ page }) => {
    mkdirSync(SHOT_DIR, { recursive: true });
    await load(page);
    await openSoulseek(page);
    await page.evaluate((ts) =>
      (window as unknown as { __slskEmitTransfers: (t: unknown[]) => void }).__slskEmitTransfers(ts),
      [DONE_WITH_PATH, DONE_IMPORTING]);
    // Import for the first row only → it gets a real Play button.
    await page.evaluate((p) =>
      (window as unknown as { __slskEmitImport: (i: Record<string, unknown>) => void }).__slskEmitImport({
        path: p, username: "flac_collector", filename: "C:\\x\\Bill Evans\\01 Blue in Green.flac",
      }), LOCAL_PATH);

    await page.getByRole("tab", { name: /Downloads/ }).click();
    // Row 1: exactly one normal (enabled) Play button in the download list, not faded.
    const play = page.locator(".slsk-dl-play");
    await expect(play).toHaveCount(1);
    await expect(play).toBeEnabled();
    await expect(play).toHaveText(/Play/);
    // Row 2: the "Importing…" chip (no Play button on that row).
    await expect(page.locator(".slsk-dl-importing")).toHaveText(/Importing/);
    await page.screenshot({ path: `${SHOT_DIR}/downloads-play-vs-importing.png` });
  });

  test("Show in Library reveals the downloaded file selected in the Default Playlist (task 2)", async ({ page }) => {
    mkdirSync(SHOT_DIR, { recursive: true });
    await load(page);
    await openSoulseek(page);
    // The download completes AND its import lands → it is added to the Default Playlist.
    await page.evaluate((ts) =>
      (window as unknown as { __slskEmitTransfers: (t: unknown[]) => void }).__slskEmitTransfers(ts),
      [DONE_WITH_PATH]);
    await page.evaluate((p) =>
      (window as unknown as { __slskEmitImport: (i: Record<string, unknown>) => void }).__slskEmitImport({
        path: p, username: "flac_collector", filename: "C:\\x\\Bill Evans\\01 Blue in Green.flac",
      }), LOCAL_PATH);

    await page.getByRole("tab", { name: /Downloads/ }).click();
    await page.getByRole("button", { name: "Show in Library" }).click();

    // We land on the playlist panel with the imported row selected (highlighted).
    const selected = page.locator("#sidebar .list > li[data-sel='true']");
    await expect(selected).toHaveCount(1);
    await expect(selected).toContainText("Bill Evans - Blue in Green.flac");
    await page.screenshot({ path: `${SHOT_DIR}/show-in-library.png` });
  });
});
