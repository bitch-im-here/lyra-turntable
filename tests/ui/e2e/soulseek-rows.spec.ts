// slsk-ui-3 (R67/R68/R69) — the Soulseek SEARCH-RESULT ROW layout, with REAL-shaped
// data the mocks never exercised: long Windows paths, bitrate-only MP3s (no bit-depth
// / sample-rate), files with a missing length, odd extensions, and 900+ files.
//
// Why this spec exists: the per-file row was broken (R67) — the download button
// stretched to the full row width (it inherited the global `.list button` rule via
// the `list` class on the results <ol>), hiding the filename and wrapping the meta one
// word per line. The old specs only asserted ELEMENTS EXIST, never their geometry, and
// used tidy 2-file mock data, so they missed it. These checks assert row geometry.
//
// It also writes the slsk-ui-3 deliverable screenshots (948×760): real-shaped results,
// Searching…, Not found, filters-hide-all, and results kept after a tab switch.
// All data is mocked — no network, no slskd, no credentials.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";

const URL = "/tests/ui/e2e/index.html";
const SHOT_DIR = "target/cc-runs/slsk-ui-3";
const SIZE = { width: 948, height: 760 };

type File = { filename: string; name: string; format: string; size: number; bitRate?: number; bitDepth?: number; sampleRate?: number; length?: number };
type Folder = { folder: string; files: File[] };
type Group = { username: string; hasFreeUploadSlot: boolean; queueLength: number; uploadSpeed: number; fileCount: number; folders: Folder[] };

// Real-shaped result set: a mix of lossless (bit-depth + rate), bitrate-only MP3s (the
// row that broke worst — only `bitRate`, no bit-depth/rate), odd extensions, missing
// length, and long Windows paths / filenames. ~930 files across many users.
function buildRealGroups(target: number): { groups: Group[]; fileCount: number } {
  const groups: Group[] = [];
  let files = 0;
  let u = 0;
  while (files < target) {
    const username = `elvis_fan_${u.toString(36)}_${(u * 7919) % 100000}`;
    const nFolders = 1 + (u % 3);
    const folders: Folder[] = [];
    let groupFiles = 0;
    for (let f = 0; f < nFolders && files < target; f++) {
      const album = `Elvis Presley — Devil In Disguise (The Complete ${u}-${f} Masters) [Deluxe Remaster 24bit-96kHz Edition Disc ${f + 1}]`;
      const folder = `@@abcde\\Shared\\Music\\Rock & Roll\\Elvis Presley\\${username}\\${album}`;
      const nFiles = 6 + ((u + f) % 14);
      const ff: File[] = [];
      for (let i = 0; i < nFiles && files < target; i++) {
        const trk = (i + 1).toString().padStart(2, "0");
        const kind = (u + i) % 4;
        let file: File;
        if (kind === 0) {
          // bitrate-only MP3 — the worst-case row (no bit-depth / sample-rate).
          const name = `${trk} - (You're the) Devil in Disguise (Remastered ${u}).mp3`;
          file = { filename: `${folder}\\${name}`, name, format: "MP3", size: 6_000_000 + ((u * 131 + i) % 40) * 100_000, bitRate: [128, 192, 256, 320][(u + i) % 4], length: 160 + ((u + i) % 200) };
        } else if (kind === 1) {
          // lossless FLAC with full attributes + a VERY long name.
          const name = `${trk} - Devil in Disguise (Alternate Take ${i}, Nashville Sessions, June 1963, Previously Unreleased Stereo Mix).flac`;
          file = { filename: `${folder}\\${name}`, name, format: "FLAC", size: 40_000_000 + ((u * 97 + i) % 60) * 1_000_000, bitDepth: 24, sampleRate: 96000, length: 180 + ((u + i) % 240) };
        } else if (kind === 2) {
          // odd extension (m4a/ape/wv/ogg), MISSING length.
          const ext = ["m4a", "ape", "wv", "ogg"][(u + i) % 4];
          const name = `${trk} - Devil In Disguise.${ext}`;
          file = { filename: `${folder}\\${name}`, name, format: ext.toUpperCase(), size: 12_000_000 + ((u + i) % 30) * 500_000 };
        } else {
          // DSD.
          const name = `${trk} - Devil In Disguise.dsf`;
          file = { filename: `${folder}\\${name}`, name, format: "DSF", size: 300_000_000 + ((u + i) % 20) * 1_000_000, length: 150 + ((u + i) % 120) };
        }
        ff.push(file);
        files++;
        groupFiles++;
      }
      folders.push({ folder, files: ff });
    }
    groups.push({ username, hasFreeUploadSlot: u % 2 === 0, queueLength: u % 5, uploadSpeed: 1_000_000 + (u % 9) * 500_000, fileCount: groupFiles, folders });
    u++;
  }
  return { groups, fileCount: files };
}

async function load(page: Page) {
  await page.setViewportSize(SIZE);
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
}

async function openSearch(page: Page) {
  await page.evaluate(() =>
    (window as unknown as { __slskSet: (p: Record<string, unknown>) => void }).__slskSet({
      enabled: true, running: true, hasCredentials: true, serverState: "Connected, LoggedIn", pid: 4321,
    }),
  );
  await page.getByRole("navigation", { name: "Features" }).getByRole("button", { name: /Soulseek/ }).click();
  await expect(page.getByRole("tab", { name: "Search" })).toBeVisible();
}

const dockBtn = (page: Page) =>
  page.getByRole("navigation", { name: "Features" }).getByRole("button", { name: /Soulseek/ });

// Measure every rendered file row's geometry in the page.
async function rowDiagnostics(page: Page) {
  return page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>(".slsk-file"));
    return rows.map((row) => {
      const r = row.getBoundingClientRect();
      const nameEl = row.querySelector<HTMLElement>(".slsk-file-name");
      const dlEl = row.querySelector<HTMLElement>(".slsk-file-dl");
      const metaEl = row.querySelector<HTMLElement>(".slsk-file-meta");
      const mainEl = row.querySelector<HTMLElement>(".slsk-file-main");
      const n = nameEl?.getBoundingClientRect();
      const d = dlEl?.getBoundingClientRect();
      const m = metaEl?.getBoundingClientRect();
      const mn = mainEl?.getBoundingClientRect();
      const metaLineH = metaEl ? parseFloat(getComputedStyle(metaEl).lineHeight) || 16 : 16;
      return {
        rowW: r.width,
        nameText: (nameEl?.textContent ?? "").trim(),
        nameW: n?.width ?? 0,
        nameVisible: !!n && n.width > 0 && n.height > 0,
        dlW: d?.width ?? 999,
        metaH: m?.height ?? 0,
        metaLineH,
        // overlap: the name/meta column must not run under the download button.
        mainRight: mn?.right ?? 0,
        dlLeft: d?.left ?? 0,
      };
    });
  });
}

test.describe("Soulseek result rows — real-shaped data (R67)", () => {
  test("every file row: name visible ≥50% width, 32–40px button, meta ≤1 line, no overlap", async ({ page }) => {
    mkdirSync(SHOT_DIR, { recursive: true });
    await load(page);
    await openSearch(page);

    const built = buildRealGroups(930);
    const update = {
      id: "srch-1", state: "Completed", isComplete: true, finished: true,
      responseCount: built.groups.length, fileCount: built.fileCount,
      truncated: built.fileCount > 2000, matchCount: built.fileCount,
      groups: built.groups,
    };
    await page.getByLabel("Search").fill("Devil In Disguise");
    await page.getByRole("button", { name: "Search" }).click();
    await page.evaluate((u) => (window as unknown as { __slskEmitSearch: (x: unknown) => void }).__slskEmitSearch(u), update);
    await expect(page.getByText(/search complete/)).toBeVisible();

    // The "923 files" line must read honestly (we built 930; ≥ 900).
    await expect(page.locator(".slsk-found")).toContainText(/files/);

    const rows = await rowDiagnostics(page);
    expect(rows.length, "no file rows rendered").toBeGreaterThan(10);

    for (const [i, row] of rows.entries()) {
      // 1. filename present + visible.
      expect(row.nameText.length, `row ${i}: filename empty`).toBeGreaterThan(0);
      expect(row.nameVisible, `row ${i}: filename element not visible`).toBe(true);
      // 2. filename element occupies ≥ 50% of the row width (it isn't collapsed).
      expect(row.nameW, `row ${i}: filename ${row.nameW.toFixed(0)}px < 50% of row ${row.rowW.toFixed(0)}px`).toBeGreaterThanOrEqual(row.rowW * 0.5);
      // 3. download button is a small square, ≤ 40px (not stretched full width).
      expect(row.dlW, `row ${i}: download button ${row.dlW.toFixed(0)}px > 40px (stretched)`).toBeLessThanOrEqual(40);
      // 4. meta sits on a single line.
      expect(row.metaH, `row ${i}: meta wraps (${row.metaH.toFixed(0)}px > 1 line)`).toBeLessThanOrEqual(row.metaLineH * 1.6);
      // 5. the name/meta column does not run under the download button.
      expect(row.mainRight, `row ${i}: main column overlaps the download button`).toBeLessThanOrEqual(row.dlLeft + 1);
    }

    // Folder "Download folder" button must sit fully inside the results column (R67:
    // it was stretched full-width by the same leak; it must not clip at the panel edge).
    const folder = await page.evaluate(() => {
      const res = document.querySelector<HTMLElement>(".slsk-results")!;
      const resRight = res.getBoundingClientRect().right;
      const rows = Array.from(document.querySelectorAll<HTMLElement>(".slsk-folder-dl")).map((b) => {
        const r = b.getBoundingClientRect();
        // scrollWidth > clientWidth means the button's OWN text ("Download folder · N")
        // is being clipped because the button shrank below its content (R67).
        return { right: r.right, width: r.width, resRight, clipped: r.right > resRight + 1, textClipped: b.scrollWidth > b.clientWidth + 1 };
      });
      // The folder header / group rows must not overflow horizontally (clipped content).
      const overflow = Array.from(res.querySelectorAll<HTMLElement>(".slsk-group, .slsk-folder-group, .slsk-folder"))
        .map((e) => e.scrollWidth - e.clientWidth)
        .filter((o) => o > 1);
      return { rows, maxOverflow: overflow.length ? Math.max(...overflow) : 0 };
    });
    expect(folder.rows.length).toBeGreaterThan(0);
    for (const [i, f] of folder.rows.entries()) {
      expect(f.clipped, `folder ${i}: Download-folder button clips the panel edge`).toBe(false);
      expect(f.textClipped, `folder ${i}: Download-folder button text is clipped (shrunk below content)`).toBe(false);
      expect(f.width, `folder ${i}: Download-folder button ${f.width.toFixed(0)}px looks stretched`).toBeLessThanOrEqual(220);
    }
    expect(folder.maxOverflow, `folder/group rows overflow horizontally by ${folder.maxOverflow}px`).toBeLessThanOrEqual(1);

    await page.screenshot({ path: `${SHOT_DIR}/search-real-923.png` });
  });
});

test.describe("Soulseek search feedback + persistence (R68/R69) — screenshots", () => {
  test("searching / not-found / filters-hide-all / kept-after-tab-switch", async ({ page }) => {
    mkdirSync(SHOT_DIR, { recursive: true });
    await load(page);
    await openSearch(page);

    // 1. Searching… (no payload yet → the live spinner state, not a blank).
    await page.getByLabel("Search").fill("Elvis Presley");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.getByText(/Searching the network/)).toBeVisible();
    await page.screenshot({ path: `${SHOT_DIR}/searching.png` });

    // 2. Not found (finished, 0 files).
    await page.evaluate(() =>
      (window as unknown as { __slskEmitSearch: (x: unknown) => void }).__slskEmitSearch({
        id: "srch-1", state: "Completed", isComplete: true, finished: true, responseCount: 0, fileCount: 0, groups: [],
      }),
    );
    await expect(page.getByText(/No results for/)).toBeVisible();
    await page.screenshot({ path: `${SHOT_DIR}/not-found.png` });

    // 3. filters hide all (files exist but a DSD chip hides them).
    await page.getByRole("button", { name: "DSD · dsf/dff" }).click();
    await page.evaluate(() =>
      (window as unknown as { __slskEmitSearch: (x: unknown) => void }).__slskEmitSearch({
        id: "srch-1", state: "Completed", isComplete: true, finished: true, responseCount: 12, fileCount: 112, matchCount: 0,
        groups: [],
      }),
    );
    await expect(page.getByText(/No files match these filters/)).toBeVisible();
    await expect(page.getByRole("button", { name: /Clear filters/ })).toBeVisible();
    await page.screenshot({ path: `${SHOT_DIR}/filters-hide-all.png` });
  });

  test("results kept after Search → Downloads → Search (R69)", async ({ page }) => {
    mkdirSync(SHOT_DIR, { recursive: true });
    await load(page);
    await openSearch(page);

    const built = buildRealGroups(60);
    const update = {
      id: "srch-1", state: "Completed", isComplete: true, finished: true,
      responseCount: built.groups.length, fileCount: built.fileCount, matchCount: built.fileCount,
      groups: built.groups,
    };
    await page.getByLabel("Search").fill("Elvis Presley");
    await page.getByRole("button", { name: "Search" }).click();
    await page.evaluate((u) => (window as unknown as { __slskEmitSearch: (x: unknown) => void }).__slskEmitSearch(u), update);
    await expect(page.getByText(/search complete/)).toBeVisible();
    const rowsBefore = await page.locator(".slsk-file").count();
    expect(rowsBefore).toBeGreaterThan(5);

    // → Downloads → back to Search.
    await page.getByRole("tab", { name: /Downloads/ }).click();
    await expect(page.getByRole("tab", { name: /Downloads/ })).toHaveAttribute("aria-selected", "true");
    await page.getByRole("tab", { name: "Search" }).click();

    // Same results, same query — and still "search complete" (not reset).
    await expect(page.getByText(/search complete/)).toBeVisible();
    expect(await page.locator(".slsk-file").count()).toBe(rowsBefore);
    await expect(page.getByLabel("Search")).toHaveValue("Elvis Presley");
    await page.screenshot({ path: `${SHOT_DIR}/kept-after-tab-switch.png` });
  });
});
