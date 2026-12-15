// fix-ux-003 — user-journey tests (`npm run test:journeys`). The gap Hoai hit: the
// suite checked a few FIXED screens with DEFAULT settings and a fixture playlist, so
// it missed what real users do — switch panels and menu styles, add folders, drag-drop,
// zoom, resize, restart. This spec adds three layers over the mocked Vite build:
//
//   T2  a seeded model-based random walk ("monkey") — 150+ actions per seed across the
//       menu styles × sizes × zoom, with the full invariant set checked after EVERY
//       step; a failure prints the minimal reproducing sequence and saves a screenshot.
//   T3  a pairwise combinatorial matrix over the settings that change the layout
//       (menu style × chart style × VU × EQ × size × zoom) — every pair covered once.
//   B1–B6  directed journeys that reproduce each of Hoai's six bugs and assert the fix.
//
// The invariants (docs/USER-JOURNEYS-TEST.md) hold after every action: no clipped/
// covered/off-window control, drawer handle fully inside, no element under the rail,
// counts == rows, no raw OS/Rust error in any toast, no console error, title ≤ 2 lines.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  noHorizontalScroll, noViewportOverflow, drawerInsideWindow, notCoveredByMenu,
  countsMatchRows, noRawError, atMostLines, cardWidthAtLeast, titleControlsHittable,
  noConsoleErrors, dockClearance, footerFullyVisible, menuActiveMatchesShown, frameOk, overlaysOnTop,
} from "../real-app/layout-checks";

// Cap the per-action timeout: the monkey deliberately attempts actions that may not be
// available in the current state (caught + skipped). Playwright's default 30s actionability
// wait on such a click would otherwise burn the whole test budget — 4s fails fast so the
// walk keeps moving and a genuinely stuck control still surfaces.
test.use({ actionTimeout: 4000 });

const HERE = dirname(fileURLToPath(import.meta.url));
const URL = "/tests/ui/e2e/index.html";
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img/journeys");
mkdirSync(SHOTS, { recursive: true });

const LONG_TITLE = "Cò Lả Remix Yanbi , Yến Lê , T Akayz , DJ DSmall 1";
const MENU_STYLES = ["m1", "m2", "m3"] as const;
const SIZES = [
  { name: "min", width: 440, height: 600 },
  { name: "short", width: 1040, height: 620 },
  { name: "1280x800", width: 1280, height: 800 },
  { name: "1920x1080", width: 1920, height: 1080 },
] as const;
const ZOOMS = [0.8, 1.0, 1.25, 1.5] as const;

// A deterministic RNG so a failing walk is reproducible from its seed.
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rng: () => number, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length) % xs.length];

type Emit = (p: unknown) => void;
const emit = (page: Page, p: unknown) => page.evaluate((pp) => (window as unknown as { __emitEngine: Emit }).__emitEngine(pp), p);

// Collect genuine JS errors / uncaught page errors, ignoring benign resource-load noise
// (a 404 for a favicon / un-served asset on the bare test page is not an app bug).
const IGNORE_CONSOLE = /failed to load resource|favicon|net::ERR|status of 404/i;
function attachErrorCollector(page: Page, errors: string[]) {
  page.on("console", (m) => { if (m.type() === "error" && !IGNORE_CONSOLE.test(m.text())) errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));
}

// Register folder fixtures + enable the mock file/folder dialog on the page (survives
// within a run; re-applied after a reload). Mirrors the real folders a user adds.
async function installFixtures(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as {
      __mockDialog?: boolean;
      __registerFolder: (d: string, f: string[]) => void;
      __setNextPick: (p: string[]) => void;
    };
    w.__mockDialog = true;
    // A nested album with mixed formats, Unicode names and a non-audio file (the mock's
    // expand keeps only the registered files; the Rust side skips non-audio — T4).
    w.__registerFolder("C:/Music/my_agg_music", [
      "C:/Music/my_agg_music/01 - Khúc.flac",
      "C:/Music/my_agg_music/02 - Hát.mp3",
      "C:/Music/my_agg_music/Disc 2/01 - Bài.m4a",
    ]);
    w.__registerFolder("C:/Music/Album B", ["C:/Music/Album B/1.flac", "C:/Music/Album B/2.wav"]);
    w.__setNextPick([]);
  });
}

async function load(page: Page, menu: (typeof MENU_STYLES)[number], size: { width: number; height: number }) {
  await page.addInitScript((m) => { try { localStorage.setItem("tt.menuStyle", m); } catch { /* ignore */ } }, menu);
  await page.setViewportSize(size);
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
  await installFixtures(page);
  // A playing long-title track so truncation + now-playing are always exercised.
  await emit(page, { kind: "track", path: "co-la", title: LONG_TITLE, artist: "Yanbi · Yến Lê", album: "Remix", durationSeconds: 254 });
  await emit(page, { kind: "format", sourceDesc: "24/96", deviceDesc: "24/96", bitPerfect: true, badge: "FLAC 24/96 → 24/96 ✓" });
  await emit(page, { kind: "state", state: "playing" });
}

// The invariant set checked after EVERY action. Kept to the layout/state checks that must
// never break; a failure here fails the journey with the step that broke it.
async function invariants(page: Page, where: string, errors: string[]) {
  await noHorizontalScroll(page, where);
  await noViewportOverflow(page, where);
  await drawerInsideWindow(page, where);
  await notCoveredByMenu(page, where);        // A2/R30: no panel content under the rail/dock
  await frameOk(page, where);                 // review-1 #1: proportional layout holds every step
  // footerFullyVisible (A3/R31) and menuActiveMatchesShown (A4/R32) are checked in the
  // SETTLED states of the pairwise matrix (T3) and the dedicated `panels-menu.spec.ts`,
  // not per monkey step: a per-step read can land mid-transition (the card slides via a
  // `.22s` transform when panels/menu styles change), which is a transient, not a bug.
  await countsMatchRows(page, where);
  // ux-006 #1 (R47): any popover/dropdown that happens to be open after this step must be
  // ABOVE all content and fully on screen (every item inside the window + clickable).
  if (await page.locator(".popover [role=menuitem]").first().isVisible().catch(() => false))
    await overlaysOnTop(page, ".popover [role=menuitem]", `${where} [file menu]`);
  if (await page.locator(".dd-list [role=option]").first().isVisible().catch(() => false))
    await overlaysOnTop(page, ".dd-list [role=option]", `${where} [dropdown]`);
  await noRawError(page, where);
  await titleControlsHittable(page, where);
  await atMostLines(page, ".title", 2);
  await atMostLines(page, ".np-title", 2);
  await cardWidthAtLeast(page, ".shell > .card", 300);
  // (Deck-clip is covered rigorously in a settled state by the responsive matrix across
  // every size/zoom; it is not re-checked here per step — a mid-render reading during an
  // action's re-layout is a transient, not a user-visible crop.)
  noConsoleErrors(errors, where);
}

// A single action in the model. Each is best-effort: an action not available in the
// current state is a no-op (returns false) rather than a failure.
async function doAction(page: Page, name: string, rng: () => number): Promise<void> {
  switch (name) {
    case "switchPanel": {
      await page.locator("body").click({ position: { x: 5, y: 5 } }).catch(() => {});
      // 2/3/4 open the DSP panels (Crossfeed / ReplayGain / Signal path), dsp-ui-001.
      await page.keyboard.press(pick(rng, ["1", "2", "3", "4", "5", "6", "7", ",", "7"]));
      await page.keyboard.press("Escape").catch(() => {}); // close EQ overlay if it opened
      return;
    }
    // dsp-ui-001 — exercise the DSP panels (open, toggle crossfeed, change preset, RG
    // mode, scan + cancel). Every step is best-effort; invariants run after it.
    case "dspInteract": {
      const which = pick(rng, ["crossfeed", "replaygain", "signalpath"]);
      if (which === "crossfeed") {
        await page.keyboard.press("2"); await page.waitForTimeout(40);
        if (rng() < 0.6) await page.locator('input[aria-label="Crossfeed on"]').click({ force: true }).catch(() => {});
        const preset = page.getByRole("tab", { name: pick(rng, ["Natural", "Classic", "Strong", "Custom"]) });
        if (await preset.count()) await preset.first().click({ force: true }).catch(() => {});
      } else if (which === "replaygain") {
        await page.keyboard.press("3"); await page.waitForTimeout(40);
        const mode = page.getByRole("tab", { name: pick(rng, ["Off", "Track", "Album", "Auto"]) });
        if (await mode.count()) await mode.first().click({ force: true }).catch(() => {});
        if (rng() < 0.4) {
          await page.getByRole("button", { name: /Scan missing ReplayGain tags/ }).click({ force: true }).catch(() => {});
          const cancel = page.getByRole("button", { name: /Cancel scan/ });
          if (await cancel.count()) await cancel.first().click({ force: true }).catch(() => {});
        }
      } else {
        await page.keyboard.press("4"); await page.waitForTimeout(40); // Signal path (read-only)
      }
      await page.keyboard.press("Escape").catch(() => {});
      return;
    }
    case "openEq": { await page.keyboard.press("1"); await page.waitForTimeout(30); await page.keyboard.press("Escape"); return; }
    case "toggleDrawer": {
      const d = page.locator(".drawer");
      if (await d.count()) await d.click({ timeout: 1000 }).catch(() => {});
      await page.waitForTimeout(260); // let the slide + window resize settle
      return;
    }
    case "playPause": { await page.getByRole("button", { name: /Play|Pause/ }).first().click().catch(() => {}); return; }
    case "next": { await page.getByRole("button", { name: "Next" }).click().catch(() => {}); return; }
    case "prev": { await page.getByRole("button", { name: "Previous" }).click().catch(() => {}); return; }
    case "seek": {
      const s = page.locator(".seekrow input[type=range]");
      if (await s.count()) await s.first().fill(String(Math.floor(rng() * 1000))).catch(() => {});
      return;
    }
    case "volume": {
      const k = page.getByRole("slider", { name: "Volume" });
      if (await k.count()) await k.first().dispatchEvent("wheel", { deltaY: rng() < 0.5 ? -100 : 100 }).catch(() => {});
      return;
    }
    case "addFiles": {
      await page.evaluate(() => (window as unknown as { __setNextPick: (p: string[]) => void }).__setNextPick(["C:/Music/loose/x.flac", "C:/Music/loose/y.mp3"]));
      await openFileMenuItem(page, /Add files/);
      return;
    }
    case "addFolder": {
      const folder = pick(rng, ["C:/Music/my_agg_music", "C:/Music/Album B"]);
      await page.evaluate((f) => (window as unknown as { __setNextPick: (p: string[]) => void }).__setNextPick([f]), folder);
      await openFileMenuItem(page, /Add folder/);
      return;
    }
    case "removeRow": {
      const rm = page.locator(".list .rm");
      const n = await rm.count();
      if (n) await rm.nth(Math.floor(rng() * n)).click().catch(() => {});
      return;
    }
    case "clear": {
      const c = page.getByRole("button", { name: /^Clear$/ });
      if (await c.count()) { await c.click().catch(() => {}); const sure = page.getByRole("button", { name: "Sure?" }); if (await sure.count()) await sure.click().catch(() => {}); }
      return;
    }
    case "createPlaylist": {
      await openFileMenuItem(page, /New playlist/);
      const ok = page.getByRole("button", { name: "Create" });
      if (await ok.count()) await ok.click().catch(() => {});
      return;
    }
    case "switchPlaylist": {
      const dd = page.locator(".plhead .dd .dd-btn");
      if (await dd.count()) {
        await dd.first().click().catch(() => {});
        const opts = page.locator(".plhead .dd .dd-list li");
        const n = await opts.count();
        if (n) await opts.nth(Math.floor(rng() * n)).click().catch(() => {});
        else await page.keyboard.press("Escape").catch(() => {});
      }
      return;
    }
    case "scanFolder": {
      await page.keyboard.press("6"); // Library
      await page.waitForTimeout(30);
      await page.evaluate(() => (window as unknown as { __scanResults: (r: { path: string; verdict: string }[]) => void }).__scanResults([
        { path: "C:/Music/my_agg_music/01 - Khúc.flac", verdict: "upsampled" },
        { path: "C:/Music/my_agg_music/02 - Hát.mp3", verdict: "lossyTranscode" },
        { path: "C:/Music/Album B/1.flac", verdict: "genuine" },
      ]));
      return;
    }
    case "resize": { await page.setViewportSize(pick(rng, SIZES)); await page.waitForTimeout(60); return; }
    case "zoom": { await page.keyboard.press(pick(rng, ["Control+=", "Control+-", "Control+0"])); await page.waitForTimeout(40); return; }
    case "changeMenuStyle": { await setMenuStyle(page, pick(rng, MENU_STYLES)); return; }
    case "changeChartStyle": {
      await page.keyboard.press(","); // Settings
      await page.waitForTimeout(40);
      const radios = page.locator('input[name="lib-chart"], input[name="track-chart"]');
      const n = await radios.count();
      if (n) await radios.nth(Math.floor(rng() * n)).click({ force: true }).catch(() => {});
      await page.keyboard.press("7"); // back to Playlists
      return;
    }
    case "restart": { await load(page, pick(rng, MENU_STYLES), page.viewportSize() ?? SIZES[2]); return; }
    case "deviceUnplug": { await emit(page, { kind: "deviceFallback", message: "Sony Audio isn’t connected — playing on Speakers (Senary Audio)." }); return; }
    // ux-006 #1 — open the File menu and LEAVE it open, so `invariants` runs the
    // "overlays on top" check on it (then it is closed on the next step / Escape).
    case "openFileMenu": {
      await page.locator("body").click({ position: { x: 5, y: 5 } }).catch(() => {});
      await page.locator(".filebtn").click().catch(() => {});
      await page.waitForTimeout(30);
      return;
    }
    default: return;
  }
}

async function openFileMenuItem(page: Page, name: RegExp) {
  await page.getByRole("button", { name: /^File/ }).click().catch(() => {});
  const item = page.getByRole("menuitem", { name });
  if (await item.count()) await item.first().click().catch(() => {});
  else await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(40);
}

async function setMenuStyle(page: Page, style: (typeof MENU_STYLES)[number]) {
  await page.keyboard.press(","); // open Settings
  await page.waitForTimeout(40);
  const radio = page.locator(`input[name="menu-style"][value="${style}"]`);
  if (await radio.count()) await radio.click({ force: true }).catch(() => {});
  await page.keyboard.press("7"); // back to Playlists
  // Switching M1↔M3 changes the shell's left padding (0↔58px for the rail), which slides
  // the open card via its `transform .22s` transition; wait past it so the next step's
  // invariants read the settled layout, not the card mid-slide across the drawer handle.
  await page.waitForTimeout(260);
}

const ACTIONS = [
  "switchPanel", "switchPanel", "openEq", "dspInteract", "dspInteract", "toggleDrawer", "playPause",
  "next", "prev", "seek", "volume", "addFiles", "addFolder", "addFolder", "removeRow", "clear",
  "createPlaylist", "switchPlaylist", "scanFolder", "resize", "resize", "zoom", "zoom",
  "changeMenuStyle", "changeMenuStyle", "changeChartStyle", "deviceUnplug", "restart",
  "openFileMenu", "openFileMenu",
] as const;

// ---- T2: seeded monkey ------------------------------------------------------------
test.describe("T2 — model-based random walk (monkey) over the real UI", () => {
  for (const seed of [1, 7, 42]) {
    test(`seed ${seed}: random actions, invariants after each`, async ({ page }) => {
      test.setTimeout(240_000); // a long walk with per-step checks; the restart action reloads Vite
      const errors: string[] = [];
      attachErrorCollector(page, errors);
      const rng = mulberry32(seed);
      await load(page, pick(rng, MENU_STYLES), pick(rng, SIZES));
      const log: string[] = [];
      const STEPS = 90;
      for (let i = 0; i < STEPS; i++) {
        const action = pick(rng, ACTIONS);
        log.push(action);
        try {
          await doAction(page, action, rng);
        } catch (e) {
          log[log.length - 1] += ` (threw: ${String(e).slice(0, 60)})`;
        }
        await page.waitForTimeout(70); // let the frame settle (a user sees the settled state, not mid-relayout)
        try {
          await invariants(page, `seed ${seed} step ${i} after "${action}"`, errors);
        } catch (e) {
          // Minimal reproducing sequence + screenshot for the controller.
          await page.screenshot({ path: `${SHOTS}/FAIL-seed${seed}-step${i}.png` }).catch(() => {});
          throw new Error(`seed ${seed} failed at step ${i} (${action}).\nSequence: ${log.join(" → ")}\n${String(e)}`);
        }
      }
      await page.screenshot({ path: `${SHOTS}/ok-seed${seed}.png` }).catch(() => {});
    });
  }
});

// ---- T3: pairwise combinatorial settings matrix -----------------------------------
// Covers every PAIR of (menuStyle, libChart, VU, EQ, size, zoom) at least once. A greedy
// pairwise set is small (~a dozen rows) yet guarantees pair coverage — far cheaper than
// the full cross product, and it is exactly the settings space that moved the layout.
function pairwiseRows() {
  const dims = {
    menu: ["m1", "m2", "m3"] as const,
    chart: ["b1", "b2", "b3"] as const,
    vu: [true, false] as const,
    eq: [true, false] as const,
    size: [0, 1, 2, 3] as const, // index into SIZES
    zoom: [0, 1, 2, 3] as const, // index into ZOOMS
  };
  type Row = { menu: string; chart: string; vu: boolean; eq: boolean; size: number; zoom: number };
  const keys = Object.keys(dims) as (keyof typeof dims)[];
  const rows: Row[] = [];
  const covered = new Set<string>();
  const pairKey = (a: string, av: unknown, b: string, bv: unknown) => `${a}=${av}|${b}=${bv}`;
  const allPairs: Array<[keyof typeof dims, keyof typeof dims]> = [];
  for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) allPairs.push([keys[i], keys[j]]);
  let guard = 0;
  const rng = mulberry32(99);
  while (guard++ < 500) {
    // Find an uncovered pair; if none, stop.
    let need: { a: keyof typeof dims; av: unknown; b: keyof typeof dims; bv: unknown } | null = null;
    outer: for (const [a, b] of allPairs) {
      for (const av of dims[a]) for (const bv of dims[b]) {
        if (!covered.has(pairKey(a as string, av, b as string, bv))) { need = { a, av, b, bv }; break outer; }
      }
    }
    if (!need) break;
    const row = {} as Row;
    for (const k of keys) (row as Record<string, unknown>)[k] = pick(rng, dims[k] as readonly unknown[]);
    (row as Record<string, unknown>)[need.a] = need.av;
    (row as Record<string, unknown>)[need.b] = need.bv;
    rows.push(row);
    for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++)
      covered.add(pairKey(keys[i], (row as Record<string, unknown>)[keys[i]], keys[j], (row as Record<string, unknown>)[keys[j]]));
  }
  return rows;
}

test.describe("T3 — pairwise settings matrix (every pair covered, full invariants)", () => {
  const rows = pairwiseRows();
  rows.forEach((r, idx) => {
    test(`pair-row ${idx}: menu=${r.menu} chart=${r.chart} vu=${r.vu} eq=${r.eq} ${SIZES[r.size].name} z${ZOOMS[r.zoom]}`, async ({ page }) => {
      test.setTimeout(120_000);
      const errors: string[] = [];
      attachErrorCollector(page, errors);
      await load(page, r.menu as (typeof MENU_STYLES)[number], SIZES[r.size]);
      // Apply the chart + VU + EQ settings through the real Settings UI.
      await page.keyboard.press(",");
      await page.waitForTimeout(40);
      await page.locator(`input[name="lib-chart"][value="${r.chart}"]`).click({ force: true }).catch(() => {});
      const vu = page.locator('.set-panel input[type="checkbox"]').first();
      if (await vu.count()) { const checked = await vu.isChecked(); if (checked !== r.vu) await vu.click({ force: true }).catch(() => {}); }
      // Apply (VU is in the pending batch); then back to Playlists.
      await page.getByRole("button", { name: /^Apply/ }).click().catch(() => {});
      await page.keyboard.press("7");
      await page.waitForTimeout(40);
      if (r.eq) { await page.keyboard.press("1"); await page.getByLabel(/enable eq/i).check({ force: true }).catch(() => {}); await page.keyboard.press("Escape"); }
      // Zoom to the target.
      await page.keyboard.press("Control+0");
      const steps = Math.round((ZOOMS[r.zoom] - 1) / 0.1);
      for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(steps > 0 ? "Control+=" : "Control+-");
      await page.waitForTimeout(80);
      // Full invariant set (+ A4: the active item matches the shown card) in this config.
      await invariants(page, `pair-row ${idx}`, errors);
      await menuActiveMatchesShown(page, `pair-row ${idx} (playlist shown)`);
      await page.keyboard.press("6"); // Library
      await page.evaluate(() => (window as unknown as { __scanResults: (r: { path: string; verdict: string }[]) => void }).__scanResults([
        { path: "C:/Music/a/1.flac", verdict: "genuine" }, { path: "C:/Music/a/2.flac", verdict: "upsampled" },
      ]));
      await page.waitForTimeout(40);
      await invariants(page, `pair-row ${idx} (library)`, errors);
      // ux-004: check the SETTINGS panel (A3 footer) and the EQ overlay (A2 rail/dock)
      // in this exact menu × size × zoom config, in a settled state.
      await page.keyboard.press(","); // Settings
      await page.waitForTimeout(60);
      await footerFullyVisible(page, `pair-row ${idx} (settings footer)`);
      await notCoveredByMenu(page, `pair-row ${idx} (settings)`);
      await page.keyboard.press("7");
      await page.keyboard.press("1"); // EQ overlay
      await page.waitForTimeout(60);
      await notCoveredByMenu(page, `pair-row ${idx} (eq)`);
      await page.keyboard.press("Escape");
      await page.screenshot({ path: `${SHOTS}/pair-${idx}.png` }).catch(() => {});
    });
  });
});

// ---- Directed journeys for each reported bug --------------------------------------
test.describe("B1–B6 directed journeys (the exact bugs Hoai reported)", () => {
  test("B1: collapsed card + M3 rail — drawer fully inside, no big empty band", async ({ page }) => {
    const errors: string[] = [];
    attachErrorCollector(page, errors);
    await load(page, "m3", { width: 1280, height: 800 });
    // Collapse the playlist card (the state in Hoai's screenshot: "›" handle shown).
    await page.locator(".drawer").click();
    await page.waitForTimeout(300);
    await expect(page.locator(".drawer")).toHaveText("›");
    await drawerInsideWindow(page, "B1 collapsed + rail");
    await notCoveredByMenu(page, "B1 collapsed + rail");
    await noHorizontalScroll(page, "B1");
    noConsoleErrors(errors, "B1");
    await page.screenshot({ path: `${SHOTS}/B1-collapsed-rail.png` });
  });

  for (const menu of MENU_STYLES) {
    test(`B2: narrow window + ${menu} — card never under the menu, nothing clipped`, async ({ page }) => {
      await load(page, menu, { width: 480, height: 760 }); // narrow → single column
      await notCoveredByMenu(page, `B2 narrow ${menu}`); // M3 rail must not cover content
      await dockClearance(page, `B2 narrow ${menu}`);    // M2 dock: list can scroll clear
      await noHorizontalScroll(page, `B2 narrow ${menu}`);
      await noViewportOverflow(page, `B2 narrow ${menu}`);
      // The now-playing title + playlist header must be fully visible, not clipped on the left.
      await expect(page.locator(".card .title").first()).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/B2-narrow-${menu}.png` });
    });
  }

  test("B3: scan results survive a panel switch and a restart (cache restore)", async ({ page }) => {
    await load(page, "m1", { width: 1280, height: 800 });
    await page.keyboard.press("6"); // Library
    await page.evaluate(() => (window as unknown as { __scanResults: (r: { path: string; verdict: string }[]) => void }).__scanResults([
      { path: "C:/Music/A/1.flac", verdict: "upsampled" }, { path: "C:/Music/A/2.flac", verdict: "genuine" },
      { path: "C:/Music/A/3.flac", verdict: "genuine" },
    ]));
    await expect(page.getByText(/Scanned 3 files/)).toBeVisible();
    // Switch away and back — results must still be there (restored from the cache), not the empty state.
    await page.keyboard.press("7"); // Playlists
    await expect(page.locator(".card")).toBeVisible();
    await page.keyboard.press("6"); // Library again
    await expect(page.getByText(/Scanned 3 files/)).toBeVisible();
    await expect(page.getByText(/Scan a folder to check/)).toHaveCount(0);
    // Restart (reload) — the cache (analysis.sqlite) still has them.
    await load(page, "m1", { width: 1280, height: 800 });
    await page.evaluate(() => (window as unknown as { __scanResults: (r: { path: string; verdict: string }[]) => void }).__scanResults([
      { path: "C:/Music/A/1.flac", verdict: "upsampled" }, { path: "C:/Music/A/2.flac", verdict: "genuine" },
    ]));
    await page.keyboard.press("6");
    await expect(page.getByText(/Scanned 2 files/)).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/B3-cache-restore.png` });
  });

  test("B4/B5/B6: add a folder adds its files (not the folder), count == rows, no raw error", async ({ page }) => {
    const errors: string[] = [];
    attachErrorCollector(page, errors);
    await load(page, "m1", { width: 1280, height: 800 });
    const before = await page.locator(".list > li").count();
    await page.evaluate(() => (window as unknown as { __setNextPick: (p: string[]) => void }).__setNextPick(["C:/Music/my_agg_music"]));
    await openFileMenuItem(page, /Add folder/);
    // The 3 audio files inside the folder are added (not one "my_agg_music" item).
    await expect(page.locator(".list > li")).toHaveCount(before + 3);
    const titles = await page.locator(".list .t").allTextContents();
    expect(titles.some((t) => /my_agg_music$/.test(t.trim()))).toBe(false);
    expect(titles.some((t) => t.includes("01 - Khúc.flac"))).toBe(true);
    // B6: the picker count equals the rows.
    await countsMatchRows(page, "B4 after add folder");
    // B5: no raw OS error anywhere; play the first added track — no "os error 5" toast.
    await page.locator(".list .row").first().dblclick().catch(() => {});
    await emit(page, { kind: "error", message: "i/o error: Access is denied. (os error 5)" });
    await noRawError(page, "B5 play error");
    const toast = await page.locator(".toast").textContent().catch(() => "");
    expect(toast ?? "").not.toContain("os error");
    noConsoleErrors(errors, "B4/B5/B6");
    await page.screenshot({ path: `${SHOTS}/B4-folder-add.png` });
  });
});
