// mem-001 — JS-heap memory profile of the Soulseek screen in the browser layer
// (Vite build + mocked IPC, Edge/Chromium — same src/ code and same event path as
// the real app, so a JS-heap leak shows here). Measures JSHeapUsedSize (after a
// forced GC) at each scenario and asserts no runaway growth across repeated searches
// and panel switches. NO network / slskd / credentials — all data is synthetic.
//
// This is the deterministic guard for mem-001 scenario (e)/(f). Run:
//   npx playwright test -c tests/ui/e2e/playwright.config.ts mem-heap
import { test, expect, type Page, type CDPSession } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";

const URL = "/tests/ui/e2e/index.html";
const OUT = "target/cc-runs/mem-001";

// ---- synthetic slskd result stream -----------------------------------------
// Build a realistic grouped result set of ~`target` files, mirroring exactly the
// shape the Rust backend emits (group_results): users → folders → files, with full
// remote (backslash) paths. slskd replaces the WHOLE set each poll, so each tick we
// emit a growing prefix of the same big set (what the real poll stream does).
type File = { filename: string; name: string; format: string; size: number; bitDepth?: number; sampleRate?: number; length?: number };
type Folder = { folder: string; files: File[] };
type Group = { username: string; hasFreeUploadSlot: boolean; queueLength: number; uploadSpeed: number; fileCount: number; folders: Folder[] };

function buildGroups(target: number): { groups: Group[]; fileCount: number } {
  const groups: Group[] = [];
  let files = 0;
  let u = 0;
  while (files < target) {
    const username = `soulseek_user_${u.toString(36)}_${(u * 7919) % 100000}`;
    const nFolders = 1 + (u % 3);
    const folders: Folder[] = [];
    let groupFiles = 0;
    for (let f = 0; f < nFolders && files < target; f++) {
      const album = `Artist Name ${u}-${f} — Some Fairly Long Album Title [FLAC 24-96]`;
      const folder = `@@user\\Music\\Lossless\\${username}\\${album}`;
      const nFiles = 6 + ((u + f) % 18);
      const ff: File[] = [];
      for (let i = 0; i < nFiles && files < target; i++) {
        const trk = (i + 1).toString().padStart(2, "0");
        const name = `${trk} - A Reasonably Long Track Title That People Use ${u}.${i}.flac`;
        ff.push({
          filename: `${folder}\\${name}`,
          name,
          format: "FLAC",
          size: 40_000_000 + ((u * 131 + i) % 60) * 1_000_000,
          bitDepth: 24,
          sampleRate: 96000,
          length: 180 + ((u + i) % 240),
        });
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

async function gcHeap(client: CDPSession): Promise<number> {
  // Force GC twice so detached/garbage is collected before we read the heap.
  await client.send("HeapProfiler.collectGarbage");
  await client.send("HeapProfiler.collectGarbage");
  const { metrics } = await client.send("Performance.getMetrics");
  return metrics.find((m) => m.name === "JSHeapUsedSize")?.value ?? 0;
}

async function counters(client: CDPSession): Promise<{ nodes: number; listeners: number; docs: number }> {
  const { metrics } = await client.send("Performance.getMetrics");
  const g = (n: string) => metrics.find((m) => m.name === n)?.value ?? 0;
  return { nodes: g("Nodes"), listeners: g("JSEventListeners"), docs: g("Documents") };
}

const mb = (b: number) => +(b / 1024 / 1024).toFixed(1);

async function openSoulseek(page: Page) {
  await page.evaluate(() =>
    (window as unknown as { __slskSet: (p: Record<string, unknown>) => void }).__slskSet({
      enabled: true, running: true, hasCredentials: true, serverState: "Connected, LoggedIn", pid: 4321,
    }),
  );
  await page.getByRole("navigation", { name: "Features" }).getByRole("button", { name: /Soulseek/ }).click();
  await expect(page.getByRole("tab", { name: "Search" })).toBeVisible();
}

// Emit one search: runSearch (Enter) then stream `ticks` growing updates ending with
// finished=true at the full set — exactly what the backend poller does (1 emit/poll).
async function runSearch(page: Page, groups: Group[], fileCount: number, ticks = 12) {
  await page.getByLabel("Search").fill("hi-res jazz");
  await page.getByRole("button", { name: "Search" }).click();
  for (let t = 1; t <= ticks; t++) {
    const frac = t / ticks;
    const n = Math.max(1, Math.round(groups.length * frac));
    const slice = groups.slice(0, n);
    const fc = Math.round(fileCount * frac);
    const finished = t === ticks;
    await page.evaluate(
      ({ slice, fc, finished }) =>
        (window as unknown as { __slskEmitSearch: (x: unknown) => void }).__slskEmitSearch({
          id: "srch-1", state: finished ? "Completed" : "InProgress", isComplete: finished,
          responseCount: slice.length, fileCount: fc, finished, groups: slice,
        }),
      { slice, fc, finished },
    );
    await page.waitForTimeout(30);
  }
  await expect(page.getByText(/search complete/)).toBeVisible({ timeout: 10_000 });
}

test("mem-001: Soulseek search heap profile (15.6k files, repeated)", async ({ page }) => {
  test.setTimeout(180_000);
  mkdirSync(OUT, { recursive: true });
  const { groups, fileCount } = buildGroups(15600);
  // Approx wire size of one full emit (what slskd/Rust pushes per poll).
  const wireBytes = Buffer.byteLength(JSON.stringify({ id: "srch-1", groups, fileCount }), "utf8");

  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  const client = await page.context().newCDPSession(page);
  await client.send("HeapProfiler.enable");
  await client.send("Performance.enable");

  const rows: { stage: string; heapMB: number; nodes: number; listeners: number }[] = [];
  const sample = async (stage: string) => {
    const heap = await gcHeap(client);
    const c = await counters(client);
    rows.push({ stage, heapMB: mb(heap), nodes: c.nodes, listeners: c.listeners });
  };

  await sample("a. idle (app loaded)");

  await openSoulseek(page);
  await sample("b. soulseek open (empty search)");

  // (e) one big search
  await runSearch(page, groups, fileCount);
  await sample("e. after 1 search (15.6k files rendered)");

  // (f) 10 repeated searches to detect growth
  for (let i = 0; i < 10; i++) await runSearch(page, groups, fileCount, 8);
  await sample("f1. after 10 more searches");

  // switch panels 50× (open/close Soulseek + Playlists)
  for (let i = 0; i < 50; i++) {
    await page.keyboard.press("Escape");
    await page.getByRole("navigation", { name: "Features" }).getByRole("button", { name: /Soulseek/ }).click();
  }
  await sample("f2. after 50 panel switches");

  // settle: leave the panel, one more GC
  await page.keyboard.press("Escape");
  await sample("f3. settled (panel closed)");

  const one = rows.find((r) => r.stage.startsWith("e."))!.heapMB; // after 1 search
  const ten = rows.find((r) => r.stage.startsWith("f1."))!.heapMB; // after 10 searches
  const settled = rows.find((r) => r.stage.startsWith("f2."))!.heapMB; // panel closed
  // Core leak guard: 10 repeated searches must not accumulate heap over a single one
  // (slskd replaces the whole set each time — nothing should pile up).
  const accumPct = +(((ten - one) / one) * 100).toFixed(1);
  // Release guard: closing the panel must drop most of the held result set.
  const releasedPct = +(((one - settled) / one) * 100).toFixed(1);

  const report = {
    date: new Date().toISOString(),
    fileCount,
    groups: groups.length,
    oneEmitWireBytesMB: mb(wireBytes),
    rows,
    accumPct10Searches: accumPct,
    releasedPctOnClose: releasedPct,
    budgets: "accum (f1 vs e) < 20%; released (e→f2) > 40%; settled < 12 MB",
  };
  writeFileSync(`${OUT}/heap-profile.json`, JSON.stringify(report, null, 2));
  const table = ["stage | heapMB | nodes | listeners", "---|---|---|---",
    ...rows.map((r) => `${r.stage} | ${r.heapMB} | ${r.nodes} | ${r.listeners}`),
    "", `one full emit wire size: ${mb(wireBytes)} MB`,
    `accum over 10 searches (f1 vs e): ${accumPct}%`,
    `released on close (e→f2): ${releasedPct}%`].join("\n");
  writeFileSync(`${OUT}/heap-profile.md`, table);
  console.log("\n" + table + "\n");

  // Guards (the real leak signals):
  expect(accumPct, "JS heap accumulation across 10 repeated searches").toBeLessThan(20);
  expect(releasedPct, "JS heap released after the panel closes").toBeGreaterThan(40);
  expect(settled, "settled JS heap after the panel closes (MB)").toBeLessThan(12);
});

// R69: the Search tab now stays MOUNTED while Downloads/Settings show (so results +
// live updates survive a tab switch). Guard that keeping it mounted holds only the
// LATEST capped snapshot — flipping Search ↔ Downloads many times must not accumulate
// heap. Synthetic data, no network.
test("mem R69: Search ↔ Downloads tab switches keep only the latest snapshot", async ({ page }) => {
  test.setTimeout(120_000);
  mkdirSync(OUT, { recursive: true });
  const { groups, fileCount } = buildGroups(15600);

  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  const client = await page.context().newCDPSession(page);
  await client.send("HeapProfiler.enable");
  await client.send("Performance.enable");

  await openSoulseek(page);
  await runSearch(page, groups, fileCount);
  await expect(page.getByText(/search complete/)).toBeVisible();
  const before = mb(await gcHeap(client));

  // 30 Search ↔ Downloads round-trips.
  for (let i = 0; i < 30; i++) {
    await page.getByRole("tab", { name: /Downloads/ }).click();
    await page.getByRole("tab", { name: "Search" }).click();
  }
  // The kept results are still there (not cleared by a tab switch).
  await expect(page.getByText(/search complete/)).toBeVisible();
  const after = mb(await gcHeap(client));
  const growthPct = +(((after - before) / before) * 100).toFixed(1);
  console.log(`R69 tab-switch heap: before=${before}MB after=${after}MB growth=${growthPct}%`);
  // One snapshot, not 30 — heap must not climb across the switches.
  expect(growthPct, "JS heap growth across 30 Search↔Downloads switches").toBeLessThan(15);
});
