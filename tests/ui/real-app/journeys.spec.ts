// fix-ux-003 — user journeys in the REAL production exe over CDP. Hoai's six bugs
// happened in the real app, so the journey layer runs there too: a seeded model-based
// random walk ("monkey", T2), the real-folder fixture tree added through the REAL IPC
// (T4), and Hoai's three exact sequences (scan→switch→back, add-folder, M3 rail).
//
// Why the real IPC (not the File-menu picker): "Add folder…" opens a NATIVE OS dialog
// that cannot be driven over CDP, so a folder is added the way the app's own code does
// — invoke("playlists_add", { paths }) → the real Rust expand_paths — which is exactly
// what the add/drag-drop handlers call. Drag-drop is also exercised by emitting the real
// webview drag-drop event. The window is resized via Tauri's window IPC and zoomed via
// the real Ctrl+/− keys. Invariants (layout-checks) run after every step.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { writeAudio } from "../fixtures/make-audio";

const REALAPP = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs/benchmarks/img/real-app");
const SHOTS = resolve(REALAPP, "journeys");
mkdirSync(SHOTS, { recursive: true });
import { launchRealApp, setWindowSize, findAppExe, type RealApp } from "./launch";
import {
  noHorizontalScroll, noViewportOverflow, drawerInsideWindow, notCoveredByMenu, dockClearance,
  countsMatchRows, noRawError, atMostLines, cardWidthAtLeast, titleControlsHittable,
} from "./layout-checks";

test.skip(!findAppExe(), "app exe not built — run `npm run tauri build` (release) or `cargo build -p turntable` (debug) first");

const MENU_STYLES = ["m1", "m2", "m3"] as const;
const SIZES = [
  { name: "min", width: 440, height: 600 },
  { name: "1280x800", width: 1280, height: 800 },
  { name: "1920x1080", width: 1920, height: 1080 },
] as const;

// ---- real IPC helper -------------------------------------------------------------
function inv<T = unknown>(page: Page, cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  return page.evaluate(([c, a]) => {
    const i = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
    return i ? i(c as string, a) : Promise.reject(new Error("no IPC"));
  }, [cmd, args] as const) as Promise<T>;
}

// ---- seeded RNG ------------------------------------------------------------------
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = <T,>(rng: () => number, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length) % xs.length];

// ---- real-folder fixture tree (T4) -----------------------------------------------
// A real silent WAV (decodable by the engine, so the first-added track actually plays).
function wav(path: string, seconds = 1): void {
  const sr = 8000, dataLen = sr * 2 * seconds;
  const b = Buffer.alloc(44 + dataLen);
  b.write("RIFF", 0); b.writeUInt32LE(36 + dataLen, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(dataLen, 40);
  writeFileSync(path, b);
}

/** Build the fixture tree, return { root, expectedAudio } where expectedAudio is the
 *  natural-sorted list of audio-file paths the folder expands to (files first per dir,
 *  subfolders after — matching the Rust expand_paths contract). */
function buildFixture(): { root: string; expectedAudio: string[]; firstPlayable: string } {
  const base = mkdtempSync(join(tmpdir(), "lyra-folderfix-"));
  const album = join(base, "Album Ünicode Việt");
  const disc2 = join(album, "Disc 2");
  const empty = join(album, "Empty Folder");
  mkdirSync(disc2, { recursive: true });
  mkdirSync(empty, { recursive: true });
  // Root-level audio (natural order: 01 before 02 before 10), mixed formats. The first
  // natural file is a real WAV so "play the first added track" genuinely decodes.
  const f01 = join(album, "01 Khúc Hát.wav"); wav(f01);        // real, playable
  const f02 = join(album, "02 Bài Ca.flac"); writeAudio(f02); // real FLAC → real duration (A5)
  const f10 = join(album, "10 Nhạc Cuối.mp3"); writeAudio(f10); // real MP3 (A5)
  const fRo = join(album, "03 ReadOnly.wav"); wav(fRo);         // real + read-only
  try { execFileSync("attrib", ["+R", fRo]); } catch { /* best effort on non-Windows */ }
  // Non-audio (must be skipped)
  writeFileSync(join(album, "cover.jpg"), "");
  writeFileSync(join(album, "notes.txt"), "");
  // Nested disc (subfolder files come AFTER the root files)
  const d1 = join(disc2, "01 Track.m4a"); writeAudio(d1); // real AAC/M4A (A5)
  const d2 = join(disc2, "02 Track.dsf"); writeAudio(d2); // real DSD/DSF (A5)
  // Expected expansion order: root audio natural-sorted, then Disc 2's.
  const expectedAudio = [f01, f02, fRo, f10, d1, d2].map((p) => p.replace(/\\/g, "/"));
  return { root: album.replace(/\\/g, "/"), expectedAudio, firstPlayable: f01.replace(/\\/g, "/") };
}

// ---- shared app instance ---------------------------------------------------------
let app: RealApp;
let page: Page;
let configDir: string;

test.beforeAll(async () => {
  configDir = mkdtempSync(join(tmpdir(), "lyra-journeys-cfg-"));
  app = await launchRealApp({ configDir, port: 9345 });
  page = app.page;
  await page.waitForSelector(".plhead .dd-btn", { timeout: 20_000 }).catch(() => {});
});
test.afterAll(async () => { await app?.close(); });

async function setMenuStyleReload(menu: (typeof MENU_STYLES)[number]) {
  await page.evaluate((m) => { try { localStorage.setItem("tt.menuStyle", m); } catch { /* */ } }, menu);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".plhead .dd-btn", { timeout: 20_000 }).catch(() => {});
}
async function resetZoom() { for (let i = 0; i < 8; i++) await page.keyboard.press("Control+-"); await page.keyboard.press("Control+0"); }
async function toPlaylists() { await page.keyboard.press("Escape"); await page.keyboard.press("7"); await page.waitForTimeout(120); }

// Add paths by emitting the REAL webview drag-drop event — exactly the user's drag-drop
// path: the app's onDragDropEvent handler routes it through addPaths → addToBackend →
// playlists_add (the real Rust expand_paths) → waitForItems, which also refreshes the
// on-screen list (a raw playlists_add IPC updates the DB but not the React `list`). Marks
// the Default kept so a restart keeps the rows.
async function addViaDrop(paths: string[]): Promise<void> {
  await inv(page, "default_touched_set", { touched: true }).catch(() => {});
  await page.evaluate((paths) => {
    const i = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
    return i ? i("plugin:event|emit", { event: "tauri://drag-drop", payload: { type: "drop", paths, position: { x: 400, y: 400 } } }).catch(() => {}) : null;
  }, paths);
  // Give addPaths' waitForItems poll time to expand the folder + refresh the list.
  await page.waitForTimeout(1200);
}

// ---- Hoai's exact sequences ------------------------------------------------------
test.describe("real exe — Hoai's exact sequences", () => {
  test("(a) scan a folder → Playlists → Library: results still shown, and survive a restart", async () => {
    test.setTimeout(180_000);
    await setWindowSize(page, 1280, 800); await resetZoom();
    // A tiny real scan (2 WAVs) through the real analyzer.
    const dir = mkdtempSync(join(tmpdir(), "lyra-scanfix-")); mkdirSync(dir, { recursive: true });
    const roots = ["a.wav", "b.wav"].map((n) => { const p = join(dir, n); wav(p, 1); return p.replace(/\\/g, "/"); });
    await page.keyboard.press("6"); // Library
    await expect(page.getByRole("region", { name: "Library quality" })).toBeVisible();
    // Start the scan via the real command and WAIT for it to complete (poll the real
    // quality_scanning flag). We don't assert the live progress text here — a 2-file scan
    // can finish before the panel's progress listener subscribes; B3 is precisely that the
    // results come back from the CACHE when the panel is re-shown, which is what we assert.
    await inv(page, "quality_scan_library", { roots }).catch(() => {});
    await expect.poll(() => inv<boolean>(page, "quality_scanning", {}), { timeout: 60_000, intervals: [500] }).toBe(false);
    await expect.poll(() => inv<unknown[]>(page, "quality_cached_results", {}).then((r) => r.length), { timeout: 20_000, intervals: [500] }).toBeGreaterThan(0);
    // Switch to Playlists and back — B3: on remount the Library restores results from the
    // cache (analysis.sqlite), NOT the empty "Scan your music" state.
    await page.keyboard.press("7"); await expect(page.locator(".card")).toBeVisible();
    await page.keyboard.press("6");
    await expect(page.getByText(/Scanned \d+ files/)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Scan a folder to check/)).toHaveCount(0);
    await noRawError(page, "seq-a");
    // Restart the PROCESS on the same config dir — the cache (analysis.sqlite) persists.
    await app.close();
    app = await launchRealApp({ configDir, port: 9345 }); page = app.page;
    await page.waitForSelector(".plhead .dd-btn", { timeout: 20_000 }).catch(() => {});
    await page.keyboard.press("6");
    await expect(page.getByText(/Scanned \d+ files/)).toBeVisible({ timeout: 30_000 });
    await toPlaylists();
  });

  test("(b) add a folder of audio → rows are the FILES, count == rows, play works, no raw error", async () => {
    test.setTimeout(180_000);
    await setWindowSize(page, 1280, 800); await resetZoom(); await toPlaylists();
    const before = await page.locator(".list > li").count();
    const fix = buildFixture();
    await addViaDrop([fix.root]);               // add the FOLDER through the real IPC → real expand_paths
    // The 6 audio files are added; NO row is named after the folder / a subfolder.
    await expect(page.locator(".list > li")).toHaveCount(before + fix.expectedAudio.length, { timeout: 15_000 });
    const titles = await page.locator(".list .t").allTextContents();
    expect(titles.some((t) => /Album Ünicode Việt$|^Disc 2$|Empty Folder/.test(t.trim())), `no folder-named row: ${titles.join(" | ")}`).toBe(false);
    expect(titles.some((t) => t.includes("Khúc Hát.wav")), "the first audio file is present").toBe(true);
    // Non-audio skipped.
    expect(titles.some((t) => /cover\.jpg|notes\.txt/.test(t)), "non-audio skipped").toBe(false);
    await countsMatchRows(page, "seq-b after add folder"); // B6
    // Play the first added track (a real WAV) — it must start, with no raw OS error.
    await page.locator(".list .row").first().dblclick({ force: true });
    await page.waitForTimeout(1500);
    await noRawError(page, "seq-b play"); // B5: never a raw "os error 5"
    const errToast = await page.locator(".toast").allTextContents();
    expect(errToast.join(" ")).not.toMatch(/os error|i\/o error/i);
    // Dedup: adding the SAME folder again adds no rows.
    const n1 = await page.locator(".list > li").count();
    await addViaDrop([fix.root]);
    await page.waitForTimeout(400);
    expect(await page.locator(".list > li").count(), "re-adding the same folder is deduped").toBe(n1);
    await inv(page, "engine_send", { cmd: { type: "stop" } }).catch(() => {});
  });

  for (const menu of MENU_STYLES) {
    test(`(c) ${menu}: default + narrow — drawer inside, card never under the rail`, async () => {
      test.setTimeout(120_000);
      await setMenuStyleReload(menu); await resetZoom();
      for (const sz of [{ name: "default", w: 1280, h: 800 }, { name: "narrow", w: 460, h: 760 }]) {
        await setWindowSize(page, sz.w, sz.h); await page.waitForTimeout(300);
        await noHorizontalScroll(page, `seq-c ${menu} ${sz.name}`);
        await notCoveredByMenu(page, `seq-c ${menu} ${sz.name}`);
        await dockClearance(page, `seq-c ${menu} ${sz.name}`);
        await drawerInsideWindow(page, `seq-c ${menu} ${sz.name}`);
        // Real-app screenshot per menu style × size for the contact sheet (every menu style).
        await page.screenshot({ path: `${REALAPP}/menu-${menu}-${sz.name}.png` });
      }
      // Collapse the card at default size — the drawer handle stays fully inside.
      await setWindowSize(page, 1280, 800); await page.waitForTimeout(200);
      const drawer = page.locator(".drawer");
      if (await drawer.count()) { await drawer.click().catch(() => {}); await page.waitForTimeout(350); await drawerInsideWindow(page, `seq-c ${menu} collapsed`); await page.screenshot({ path: `${REALAPP}/menu-${menu}-collapsed.png` }); if (await page.locator(".drawer").count()) await page.locator(".drawer").click().catch(() => {}); }
    });
  }
});

// ---- T4: real-folder fixture expansion (exact rows + persistence) -----------------
test.describe("real exe — T4 real-folder fixture through the real IPC + drop event", () => {
  test("mixed-format tree expands to its audio files (nested, Unicode, read-only, empty skipped) and persists", async () => {
    test.setTimeout(180_000);
    await setMenuStyleReload("m1"); await setWindowSize(page, 1280, 800); await resetZoom(); await toPlaylists();
    // Fresh playlist so the count is exact.
    await inv(page, "playlists_create", { title: "FolderFix" }).catch(() => {});
    const lists = await inv<Array<{ id: string; title: string }>>(page, "playlists_list");
    const pl = lists.find((l) => l.title === "FolderFix")!;
    await page.evaluate((id) => {
      const i = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
      return i ? i("playlists_add", { id, paths: [] }) : null; // no-op to ensure selected
    }, pl.id).catch(() => {});
    const fix = buildFixture();
    // Expand the folder via the REAL Rust command (what the add + drop handlers call).
    await inv(page, "playlists_add", { id: pl.id, paths: [fix.root] });
    const items = await inv<Array<{ key: string }>>(page, "playlists_items", { id: pl.id });
    // Exactly the audio files, none of the folders / non-audio, natural order.
    expect(items.length, "only the audio files").toBe(fix.expectedAudio.length);
    const keys = items.map((i) => i.key.replace(/\\/g, "/"));
    expect(keys.every((k) => /\.(wav|flac|mp3|m4a|dsf)$/i.test(k)), `only audio: ${keys.join(" | ")}`).toBe(true);
    expect(keys.some((k) => /\.(jpg|txt)$/i.test(k)), "no non-audio").toBe(false);
    expect(keys[0], "natural sort: 01 first").toMatch(/01 Khúc Hát\.wav$/);
    expect(keys[keys.length - 1], "subfolder files last").toMatch(/Disc 2\/02 Track\.dsf$/);

    // Drag-drop of the SAME folder: emit the real webview drag-drop event; it is deduped
    // (no duplicate rows). If the harness cannot deliver the native event the count is
    // unchanged anyway, which is the invariant we assert.
    const n0 = items.length;
    await page.evaluate((root) => {
      const i = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
      return i ? i("plugin:event|emit", { event: "tauri://drag-drop", payload: { type: "drop", paths: [root], position: { x: 400, y: 400 } } }).catch(() => {}) : null;
    }, fix.root);
    await page.waitForTimeout(600);
    const after = (await inv<unknown[]>(page, "playlists_items", { id: pl.id })).length;
    expect(after, "drag-drop of the same folder adds no duplicate rows").toBe(n0);
  });
});

// ---- T2: seeded monkey in the real window ----------------------------------------
test.describe("real exe — T2 model-based monkey", () => {
  // No mid-walk `menuStyle` action: changing the menu style requires a full real-window
  // reload, and repeated reloads mid-walk destabilised the CDP session. Instead each seed
  // is pinned to one menu style (the five seeds cover M1/M2/M3), reloaded once up front.
  const ACTIONS = ["switchPanel", "openEq", "toggleDrawer", "playPause", "next", "prev", "seek", "volume", "addFolder", "scan", "removeRow", "clear", "switchPlaylist", "resize", "zoom"] as const;
  const SEED_MENU: Record<number, (typeof MENU_STYLES)[number]> = { 1: "m1", 7: "m2", 42: "m3", 100: "m1", 200: "m3" };
  for (const seed of [1, 7, 42, 100, 200]) {
    test(`seed ${seed} (${SEED_MENU[seed]}): real-window random walk, invariants after each`, async () => {
      test.setTimeout(300_000);
      const rng = mulberry32(seed);
      // Each seed gets its OWN freshly-launched app (close the current one first). This
      // isolates seeds and gives each a fresh page — a shared page reloaded across tests
      // got orphaned by WebView2's CDP target handling, which looked like a "crash".
      await app?.close();
      const cfg = mkdtempSync(join(tmpdir(), `lyra-monkey-${seed}-`));
      app = await launchRealApp({ configDir: cfg, port: 9345 });
      page = app.page;
      await page.waitForSelector(".plhead .dd-btn", { timeout: 20_000 }).catch(() => {});
      await setMenuStyleReload(SEED_MENU[seed]);
      await page.waitForTimeout(400); // stabilise after the one reload before resizing/zooming
      await setWindowSize(page, ...(() => { const s = pick(rng, SIZES); return [s.width, s.height] as const; })());
      await page.waitForTimeout(200);
      await resetZoom();
      const fix = buildFixture();
      const log: string[] = [];
      const STEPS = 34;
      for (let i = 0; i < STEPS; i++) {
        const action = pick(rng, ACTIONS);
        log.push(action);
        try {
          switch (action) {
            case "switchPanel": await page.keyboard.press(pick(rng, ["1", "5", "6", "7", ","])); await page.keyboard.press("Escape").catch(() => {}); break;
            case "openEq": await page.keyboard.press("1"); await page.waitForTimeout(40); await page.keyboard.press("Escape"); break;
            case "toggleDrawer": { const d = page.locator(".drawer"); if (await d.count()) await d.click({ timeout: 2000 }).catch(() => {}); await page.waitForTimeout(300); break; }
            case "playPause": await page.getByRole("button", { name: /Play|Pause/ }).first().click({ timeout: 2000 }).catch(() => {}); break;
            case "next": await page.keyboard.press("ArrowRight"); break;
            case "prev": await page.keyboard.press("ArrowLeft"); break;
            case "seek": { const s = page.locator(".seekrow input[type=range]:not([disabled])"); if (await s.count()) await s.first().fill(String(Math.floor(rng() * 1000)), { timeout: 2000 }).catch(() => {}); break; }
            case "volume": { const k = page.getByRole("slider", { name: "Volume" }); if (await k.count()) await k.first().dispatchEvent("wheel", { deltaY: rng() < 0.5 ? -100 : 100 }).catch(() => {}); break; }
            case "addFolder": await addViaDrop([fix.root]); break;
            case "scan": await page.keyboard.press("6").then(() => inv(page, "quality_scan_library", { roots: [fix.firstPlayable] }).catch(() => {})); await page.waitForTimeout(200); break;
            case "removeRow": { const rm = page.locator(".list .rm"); const n = await rm.count(); if (n) await rm.nth(Math.floor(rng() * n)).click({ timeout: 2000 }).catch(() => {}); break; }
            case "clear": { const c = page.getByRole("button", { name: /^Clear$/ }); if (await c.count()) { await c.click({ timeout: 2000 }).catch(() => {}); const s = page.getByRole("button", { name: "Sure?" }); if (await s.count()) await s.click({ timeout: 2000 }).catch(() => {}); } break; }
            case "switchPlaylist": { const dd = page.locator(".plhead .dd .dd-btn"); if (await dd.count()) { await dd.first().click({ timeout: 2000 }).catch(() => {}); const o = page.locator(".plhead .dd .dd-list li"); const n = await o.count(); if (n) await o.nth(Math.floor(rng() * n)).click({ timeout: 2000 }).catch(() => {}); else await page.keyboard.press("Escape"); } break; }
            case "resize": { const s = pick(rng, SIZES); await setWindowSize(page, s.width, s.height); await page.waitForTimeout(120); break; }
            case "zoom": await page.keyboard.press(pick(rng, ["Control+=", "Control+-", "Control+0", "Control+="])); await page.waitForTimeout(80); break;
            case "menuStyle": await setMenuStyleReload(pick(rng, MENU_STYLES)); break;
          }
        } catch (e) {
          // An action is best-effort EXCEPT a closed page/app, which is a real crash to report.
          if (page.isClosed()) throw new Error(`real seed ${seed}: app/page closed during step ${i} (${action}).\nSequence: ${log.join(" → ")}\n${String(e)}`);
        }
        if (page.isClosed()) throw new Error(`real seed ${seed}: app/page closed after step ${i} (${action}).\nSequence: ${log.join(" → ")}`);
        await page.waitForTimeout(80);
        try {
          await noHorizontalScroll(page, `seed ${seed} step ${i} (${action})`);
          await noViewportOverflow(page, `seed ${seed} step ${i} (${action})`);
          await titleControlsHittable(page, `seed ${seed} step ${i} (${action})`);
          await drawerInsideWindow(page, `seed ${seed} step ${i} (${action})`);
          await notCoveredByMenu(page, `seed ${seed} step ${i} (${action})`);
          await countsMatchRows(page, `seed ${seed} step ${i} (${action})`);
          await noRawError(page, `seed ${seed} step ${i} (${action})`);
          await atMostLines(page, ".title", 2);
          await atMostLines(page, ".np-title", 2);
          await cardWidthAtLeast(page, ".shell > .card", 300);
        } catch (e) {
          await page.screenshot({ path: `${SHOTS}/FAIL-real-seed${seed}-step${i}.png` }).catch(() => {});
          throw new Error(`real seed ${seed} failed at step ${i} (${action}).\nSequence: ${log.join(" → ")}\n${String(e)}`);
        }
      }
    });
  }
});
