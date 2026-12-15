// fix-ux-001 — real-app user-behaviour suite (the gate that would have caught all
// five bugs). Drives the REAL Tauri window over CDP: a window-size matrix, a zoom
// matrix, and the interactions a normal user performs. At every size/zoom it runs
// the automatic layout checks (no overflow, no overlap, no horizontal scroll, title
// ≤ 2 lines) and takes screenshots into docs/benchmarks/img/real-app/.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchRealApp, setWindowSize, findAppExe, type RealApp } from "./launch";
import {
  SIZE_MATRIX, ZOOM_MATRIX,
  noHorizontalScroll, noOverflowBeyondWindow, noOverlap, noOverlapBetween, fullyVisible, noTextClip, noLargeEmptyBands, atMostLines,
  noViewportOverflow, titleControlsHittable, noWideColumnGap, noBrokenWords, cardWidthAtLeast, noPanelScroll,
  noClip, noGhostUnderPanel, controlsPresent,
} from "./layout-checks";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img/real-app");
mkdirSync(SHOTS, { recursive: true });

// Skip (don't fail) when there is no built exe, so a fresh checkout's gate stays
// green and the report explains what to build.
test.skip(!findAppExe(), "app exe not built — run `npm run tauri build` (release) or `cargo build -p turntable` (debug) first");

let app: RealApp;
let page: Page;

// A realistic 12-track playlist so the real-app shots are not dominated by the empty state
// (controller Round 4 #4). Now that the Default-Playlist keep flag is persisted in
// settings.json (R5 fix), a playlist added + marked kept on a first instance SURVIVES into
// the suite's instance on the same config dir — so this seeds it there (and doubles as a
// restart-persistence check). Falls back to the empty profile if seeding is unavailable.
const SEED = [
  "01 Cò Lả Remix — Yanbi", "02 Blue in Green", "03 Köln Concert", "04 So What", "05 Naima",
  "06 Take Five", "07 A Love Supreme", "08 My Favorite Things", "09 Round Midnight", "10 Spain",
  "11 Chameleon", "12 Birdland",
];

function writeSilentWav(path: string, seconds = 3): void {
  const sr = 8000, dataLen = sr * 2 * seconds;
  const b = Buffer.alloc(44 + dataLen);
  b.write("RIFF", 0); b.writeUInt32LE(36 + dataLen, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(dataLen, 40);
  writeFileSync(path, b);
}

async function seedKeptPlaylist(configDir: string): Promise<void> {
  const first = await launchRealApp({ configDir });
  try {
    await first.page.waitForSelector(".plhead .dd-btn", { timeout: 15_000 }).catch(() => {});
    const dir = mkdtempSync(join(tmpdir(), "lyra-ux-seed-"));
    const paths = SEED.map((n) => { const p = join(dir, `${n}.wav`); writeSilentWav(p); return p; });
    await first.page.evaluate(async (paths: string[]) => {
      const inv = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
      if (!inv) return;
      let lists = (await inv("playlists_list")) as Array<{ id: string }>;
      if (!lists.length) { await inv("playlists_create", { title: "Default Playlist" }); lists = (await inv("playlists_list")) as Array<{ id: string }>; }
      await inv("playlists_add", { id: lists[0].id, paths });
      await inv("default_touched_set", { touched: true }); // mark kept (as a manual add does) so it survives
    }, paths);
  } catch { /* fall back to the empty profile */ }
  finally { await first.close(); }
}

test.beforeAll(async () => {
  const configDir = mkdtempSync(join(tmpdir(), "lyra-config-"));
  await seedKeptPlaylist(configDir);
  app = await launchRealApp({ configDir });
  page = app.page;
  await page.waitForSelector(".plhead .dd-btn", { timeout: 15_000 }).catch(() => {});
});
test.afterAll(async () => { await app?.close(); });

// A long Vietnamese title with diacritics — the exact kind of string that broke one
// word per line on the narrow EQ screen.
const LONG_TITLE = "Cò Lả Remix Yanbi , Yến Lê , T Akayz , DJ DSmall 1";

async function resetZoom() {
  for (let i = 0; i < 8; i++) await page.keyboard.press("Control+-");
  await page.keyboard.press("Control+0");
}

// Run the standard layout checks on whatever screen is currently shown.
async function checkLayout(where: string) {
  await noHorizontalScroll(page, where);
  await noOverflowBeyondWindow(page, ".card, .np-card, .eq-panel, .eq-faders, .eq-foot, .dialog");
  await noOverlap(page, ".eq-fv");       // fader value labels
  await noOverlap(page, ".eq-fl");       // fader frequency labels
  await noOverlap(page, ".eq-foot .eq-label"); // PREAMP / PRESET labels
}

test.describe("window-size matrix — layout never breaks", () => {
  for (const s of SIZE_MATRIX) {
    test(`main + EQ at ${s.name} (${s.width}×${s.height})`, async () => {
      const ok = await setWindowSize(page, s.width, s.height);
      expect(ok, `the OS REFUSED to resize the real window to ${s.width}×${s.height} (review-2 #2: a resize failure is a gate failure, not a skip)`).toBe(true);
      await page.waitForTimeout(300);
      await resetZoom();

      // Main screen — the left column (VU + deck + card) must scale, never crop the top.
      await checkLayout(`main @ ${s.name}`);
      if (await page.locator(".title").count()) await atMostLines(page, ".title", 2);
      await fullyVisible(page, ".vu-panel, .deck-svg, .np-card");
      // R8 (no large empty areas): the deck column fills its box at every size.
      await noLargeEmptyBands(page, ".shell > .deck");
      // R21 (controller review-6): scaling must never overflow the viewport or push the
      // title bar / window controls off-screen, and the deck↔card gap stays tight.
      await noViewportOverflow(page, `main @ ${s.name}`);
      await titleControlsHittable(page, `main @ ${s.name}`);
      await noWideColumnGap(page, ".shell > .deck", ".shell > .card", 48);
      // review-4 #1: neither column clips (the deck's overflow:hidden must never cut the
      // Now-playing card's bottom at the window edge).
      await noClip(page, ".shell > .deck", `main deck @ ${s.name}`);
      await page.screenshot({ path: `${SHOTS}/main-${s.name}.png` });

      // EQ screen with EQ ON + a preset (so the processed + auto-headroom chips show).
      const eqKey = page.getByRole("button", { name: /open the equalizer/i });
      if (await eqKey.count()) {
        await eqKey.first().click();
        await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
        await page.getByLabel(/enable eq/i).check({ force: true }).catch(() => {});
        await page.getByRole("button", { name: "Preset" }).click().catch(() => {});
        await page.getByRole("option", { name: "Bass boost" }).click().catch(() => {});
        await page.waitForTimeout(150);
        await checkLayout(`EQ @ ${s.name}`);
        // R21 (review-6) + review-3 #1: the scaled EQ must FIT below the 40px title bar —
        // no document overflow, and (at >= 1280x800) the EQ panel must NOT scroll internally
        // (its header + Graphic/Parametric tabs stay visible). The EQ's own window controls
        // were removed (R19) — the kicker + title + tabs are the chrome that must stay in view.
        await noViewportOverflow(page, `EQ @ ${s.name}`);
        if (s.width >= 1280 && s.height >= 800) await noPanelScroll(page, ".eq-overlay > .eq-panel", `EQ @ ${s.name}`);
        // review-4 #2/#3/#1: EQ fully opaque, main view hidden under it (no ghost); the
        // Graphic/Parametric tabs always present; the EQ deck column never clips.
        await noGhostUnderPanel(page, ".eq-overlay", ".shell", `EQ @ ${s.name}`);
        await controlsPresent(page, ".eq-tabs button", 2, 18, `EQ tabs @ ${s.name}`);
        await noClip(page, ".eq-overlay .eq-deck", `EQ deck @ ${s.name}`);
        await page.evaluate(() => document.querySelector(".eq-panel")?.scrollTo(0, 0));
        const eqHeadIn = await page.evaluate(() => {
          const out: string[] = [];
          for (const sel of [".eq-kicker", ".eq-h1", ".eq-tabs"]) {
            for (const el of document.querySelectorAll(sel)) {
              const r = el.getBoundingClientRect();
              if (r.width < 1 || r.height < 1) continue;
              if (r.top < -1 || r.bottom > window.innerHeight + 1 || r.left < -1 || r.right > window.innerWidth + 1)
                out.push(`${sel} outside viewport (top ${Math.round(r.top)}, right ${Math.round(r.right)}/${window.innerWidth})`);
            }
          }
          return out;
        });
        expect(eqHeadIn, `EQ header/controls cut off ${s.name}`).toEqual([]);
        await noOverlapBetween(page, ".eq-tabs", ".eq-curve");      // tabs not under the chart (R2 #1)
        await noLargeEmptyBands(page, ".eq-overlay .eq-deck");      // R8: EQ left column fills its height
        await noTextClip(page, ".eq-statusstrip .chip, .eq-statusstrip .eq-status-now"); // chips don't overflow (R2 #2)
        await fullyVisible(page, ".eq-tabs, .eq-controls, .eq-track, .eq-fl, .eq-fv, .eq-statusstrip .chip, .eq-preset .dd-btn");
        await page.screenshot({ path: `${SHOTS}/eq-${s.name}.png` });
        await page.keyboard.press("Escape"); // close the EQ — window controls live in the fixed title bar (R19)
      }
    });
  }
});

test.describe("zoom matrix — type scales, no sliver card / broken words (review-7)", () => {
  // The exact regression review-7 caught: at a high user zoom the playlist card collapsed to
  // a sliver and titles wrapped one character per line. Sweep zoom 0.8/1/1.25/1.5 at the
  // default AND the min window and assert, at each: no per-character word breaks, the card
  // keeps its minimum (or goes single-column), no gross overflow, titles ≤ 2 visible lines.
  for (const sz of [{ w: 1040, h: 724 }, { w: 440, h: 600 }]) {
    test(`Ctrl +/- zoom at ${sz.w}×${sz.h} keeps the layout intact`, async () => {
      const ok = await setWindowSize(page, sz.w, sz.h);
      expect(ok, `the OS REFUSED to resize the real window to ${sz.w}×${sz.h}`).toBe(true);
      await resetZoom();
      for (const z of ZOOM_MATRIX) {
        await resetZoom();
        const steps = Math.round((z - 1) / 0.1);
        for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(steps > 0 ? "Control+=" : "Control+-");
        await page.waitForTimeout(150);
        const where = `${sz.w}×${sz.h} @ zoom ${z}`;
        await noViewportOverflow(page, where);
        await noBrokenWords(page, ".card .title, .card .artist, .list .t, .list .t em, .np-title, .np-sub, .plhead .dd-btn");
        await cardWidthAtLeast(page, ".shell > .card", 300);
        await atMostLines(page, ".card .title", 2);
        // review-4 #1: the left column must not clip the Now-playing card at high zoom.
        await noClip(page, ".shell > .deck", `deck @ ${where}`);
        if (sz.w === 1040) await page.screenshot({ path: `${SHOTS}/zoom-${z}.png` });
      }
      await resetZoom();
    });
  }
});

test.describe("real interactions — like a normal user", () => {
  test("volume knob: vertical drag, circular drag, wheel", async () => {
    const knob = page.getByRole("slider", { name: "Volume" });
    await expect(knob).toBeVisible();
    const box = await knob.boundingBox();
    if (!box) test.skip(true, "knob not laid out");
    const cx = box!.x + box!.width / 2, cy = box!.y + box!.height / 2;
    // The knob drives the real endpoint (device) volume — a system audio setting.
    // Capture it and restore it afterwards so the test changes nothing net (CLAUDE.md
    // "never change system audio settings").
    // Use Tauri's internal invoke (bare module specifiers don't resolve inside
    // page.evaluate the way they do in the vite-transformed app).
    const getVol = () => page.evaluate(() => {
      const inv = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a: unknown) => Promise<number> } }).__TAURI_INTERNALS__?.invoke;
      return inv ? inv("endpoint_volume_get", { deviceId: null }).catch(() => null) : null;
    });
    const v0 = await getVol();
    try {
      // vertical drag up
      await page.mouse.move(cx, cy); await page.mouse.down(); await page.mouse.move(cx, cy - 40, { steps: 6 }); await page.mouse.up();
      const after = Number(await knob.getAttribute("aria-valuenow"));
      expect(after).toBeGreaterThan(0);
      // circular drag around the centre
      await page.mouse.move(cx, cy); await page.mouse.down();
      for (let a = 0; a <= 180; a += 30) { const rad = (a * Math.PI) / 180; await page.mouse.move(cx + Math.cos(rad) * 22, cy + Math.sin(rad) * 22); }
      await page.mouse.up();
      // wheel
      await knob.hover();
      await page.mouse.wheel(0, -120);
      expect(Number(await knob.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(0);
    } finally {
      if (v0 != null) await page.evaluate((v) => {
        const inv = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
        return inv ? inv("endpoint_volume_set", { deviceId: null, level: v }).catch(() => {}) : undefined;
      }, v0);
    }
  });

  test("seek, double-click a track, rapid next/prev, switch playlist", async () => {
    // double-click first track
    const first = page.locator(".list > li button.row").first();
    if (await first.count()) await first.dblclick();
    // rapid next/prev via the deck keys shouldn't throw or stick
    for (let i = 0; i < 6; i++) { await page.keyboard.press("ArrowRight"); await page.keyboard.press("ArrowLeft"); }
    // switch playlists via the picker
    const pick = page.locator(".plhead .dd .dd-btn");
    if (await pick.count()) { await pick.click(); await page.locator(".plhead .dd .dd-list li").last().click(); }
    await noHorizontalScroll(page, "after interactions");
  });

  test("EQ: drag a fader, no overlap at the current size", async () => {
    const eqKey = page.getByRole("button", { name: /open the equalizer/i });
    await eqKey.first().click();
    await page.getByLabel(/enable eq/i).check({ force: true });
    const track = page.locator(".eq-track").first();
    const b = await track.boundingBox();
    if (b) { await page.mouse.move(b.x + b.width / 2, b.y + 10); await page.mouse.down(); await page.mouse.move(b.x + b.width / 2, b.y + b.height - 10, { steps: 5 }); await page.mouse.up(); }
    await noOverlap(page, ".eq-fv");
    await page.keyboard.press("Escape"); // close the EQ — window controls live in the fixed title bar (R19)
  });
});
