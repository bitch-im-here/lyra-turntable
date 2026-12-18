// ux-005 #1/#2 + review-1 #1 — the MANDATORY layout & size relative-geometry gate (CLAUDE.md
// "Layout & size"). ux-008 (Hoai 2026-12-16): the app always uses the Bottom dock (M2) — the
// M1/M3 styles are gone, so this gate runs for the bottom dock only. For EVERY screen × drawer
// open/collapsed × the (fixed + small-work-area) size matrix, the normalised anchor rects
// (÷ stage scale) must be IDENTICAL (±2 logical px), margins even, no overlap, nothing clipped
// or under the dock, the drawer handle attached (≤4 px), deck+VU ≥ the design ratio. ux-008 also
// adds: every right-hand panel fills the SAME column as the playlist drawer (same right edge).
import { test, expect, type Page } from "@playwright/test";
import {
  SIZE_MATRIX, frameSnapshot, expectFramesStable, expectDeckStableAcrossScreens, deckVuDominates,
  overlaysOnTop, tightSideMargins, panelRightEdgeAligned, visibleEdges, type Frame,
} from "../real-app/layout-checks";

const URL = "/tests/ui/e2e/index.html";
// ux-006 review-1: the window is a FIXED size, so there is no zoom sweep — the ONE level
// keeps the loops iterating once at the composition's native scale.
const ZOOMS = [1.0] as const;

// Distinct screens a user reaches. The DSP panels (Crossfeed/ReplayGain/Signal path) share the
// SAME `.featpanel` composition as Settings/Quality/Library; they are in the matrix explicitly
// (dsp-ui-001 review-3 #2) so each is proven at every size, not just inferred.
const SCREENS = ["main", "collapsed", "eq", "settings", "quality", "library", "crossfeed", "replaygain", "signalpath"] as const;
type Screen = (typeof SCREENS)[number];

async function load(page: Page) {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
  await page.evaluate(() =>
    (window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine({
      kind: "track", path: "C:/music/Album/Co La.flac", title: "Cò Lả Remix Yanbi , Yến Lê", artist: "Yến Lê", album: "Remix", durationSeconds: 254, source: "FLAC",
    }),
  );
  await page.evaluate(() => (window as unknown as { __emitEngine: (p: unknown) => void }).__emitEngine({ kind: "state", state: "playing" }));
}

async function setZoom(page: Page, z: number) {
  await page.keyboard.press("Control+0");
  const steps = Math.round((z - 1) / 0.1);
  for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(steps > 0 ? "Control+=" : "Control+-");
}

const cardHidden = (page: Page) =>
  page.locator("#sidebar.card").evaluate((e) => getComputedStyle(e).visibility === "hidden").catch(() => true);

async function openScreen(page: Page, screen: Screen) {
  await page.keyboard.press("Escape"); // back to the playlist
  if (screen === "eq") {
    await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click();
    await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
    return;
  }
  const featureNames: Partial<Record<Screen, string>> = {
    settings: "Settings", quality: "Quality", library: "Library",
    crossfeed: "Crossfeed", replaygain: "ReplayGain", signalpath: "Signal path",
  };
  if (featureNames[screen]) {
    await page.getByRole("button", { name: featureNames[screen], exact: true }).first().click();
    await page.waitForTimeout(60);
    return;
  }
  // main / collapsed — drive the drawer to the required state deterministically.
  const wantHidden = screen === "collapsed";
  for (let i = 0; i < 3 && (await cardHidden(page)) !== wantHidden; i++) {
    await page.locator(".drawer").click();
    await page.waitForTimeout(250);
  }
  await page.waitForFunction((want) => { const c = document.querySelector("#sidebar.card"); const hid = !c || getComputedStyle(c).visibility === "hidden"; return hid === want; }, wantHidden, { timeout: 3000 }).catch(() => {});
}

for (const screen of SCREENS) {
  test(`relative-geometry invariant — ${screen} × bottom dock × sizes`, async ({ page }) => {
    await page.setViewportSize({ width: 948, height: 760 });
    await load(page);

    // Open the screen ONCE: the screen + drawer state persist across resize, so there's no
    // need to re-open per size (keeps the matrix fast).
    await openScreen(page, screen);
    const frames: { where: string; frame: Frame | null }[] = [];
    for (const s of SIZE_MATRIX) {
      await page.setViewportSize({ width: s.width, height: s.height });
      await page.waitForTimeout(120); // let the React resize handler re-fit the stage before measuring
      for (const z of ZOOMS) {
        await setZoom(page, z);
        await page.waitForTimeout(40);
        frames.push({ where: `m2/${screen}@${s.name}z${z}`, frame: await frameSnapshot(page) });
        // ux-007: the window wraps the composition — each side margin is 10–20 logical px
        // (collapsed is the deck-focus view: centred breathing room, L≈R only).
        await tightSideMargins(page, `m2/${screen}@${s.name}`, screen === "collapsed");
      }
    }
    await setZoom(page, 1);
    // Per-state: no overlap/clip/under-menu/detached-handle; centred. Cross-state: the anchor
    // positions (relative to the deck) are identical within ±2 logical px.
    expectFramesStable(frames, 2);
    if (screen !== "collapsed") await deckVuDominates(page, 0.72, `m2/${screen}`);
    // ux-006 #1: with THIS screen open, the File menu renders above all content and fully on
    // screen (every item inside the window + clickable).
    await page.setViewportSize({ width: 948, height: 760 });
    await page.waitForTimeout(80);
    await page.locator(".filebtn").click();
    await expect(page.locator(".popover [role=menuitem]").first()).toBeVisible();
    await overlaysOnTop(page, ".popover [role=menuitem]", `File @ m2/${screen}`);
    await page.keyboard.press("Escape");
    if (screen === "main") {
      await page.locator(".plhead .dd .dd-btn").click();
      await overlaysOnTop(page, ".dd-list [role=option]", `playlist dd @ m2`);
      await page.keyboard.press("Escape");
    }
  });
}

// review-2 #3 — the deck STAYS at the same position when switching across expanded panels
// (main + every right-hand panel); when collapsed into solo-deck mode, the upper deck column
// widens flush to match the bottom dock's left/right edges cleanly.
test("deck stays put across expanded screens and aligns flush with dock when collapsed", async ({ page }) => {
  await page.setViewportSize({ width: 948, height: 760 });
  await load(page);
  const frames: { where: string; frame: Frame | null }[] = [];
  for (const screen of SCREENS) {
    await openScreen(page, screen);
    await page.waitForTimeout(80);
    frames.push({ where: `m2/${screen}`, frame: await frameSnapshot(page) });
  }
  const expandedFrames = frames.filter((f) => !f.where.endsWith("/collapsed"));
  expectDeckStableAcrossScreens(expandedFrames, 2);

  await openScreen(page, "collapsed");
  await page.waitForTimeout(80);
  const boxes = await page.evaluate(() => {
    const rect = (sel: string) => {
      const r = document.querySelector(sel)?.getBoundingClientRect();
      return r ? { x: r.x, right: r.right, width: r.width } : null;
    };
    return {
      dock: rect(".featmenu-m2"),
      deckCol: rect(".shell.closed > .deck"),
      drawer: rect(".shell.closed > .drawer"),
    };
  });
  expect(boxes.dock).not.toBeNull();
  expect(boxes.deckCol).not.toBeNull();
  expect(boxes.drawer).not.toBeNull();
  expect(Math.abs(boxes.deckCol!.x - boxes.dock!.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(boxes.drawer!.right - boxes.dock!.right)).toBeLessThanOrEqual(2);
});

// ux-008 (Hoai 2026-12-16) — EVERY right-hand panel (Settings/EQ/Crossfeed/ReplayGain/Signal
// path/Quality/Library) fills the SAME column as the playlist drawer: same right edge (±2 px),
// same tight margin from the window edge (never the old ~190 px-short empty band). Checked at
// the fixed size AND the small-work-area fallback, with drawer open and collapsed.
for (const s of SIZE_MATRIX) {
  test(`panels fill the playlist column (same right edge) @ ${s.name}`, async ({ page }) => {
    await page.setViewportSize({ width: s.width, height: s.height });
    await load(page);

    // Reference: the playlist card's right edge (the drawer OPEN).
    await openScreen(page, "main");
    const pl = await visibleEdges(page, "#sidebar.card");
    expect(pl, "playlist card visible").not.toBeNull();
    const plRight = pl!.right;
    // The playlist itself must run to a tight margin (the baseline the panels must match).
    expect(Math.round(pl!.fromWinRight), `playlist card stops ${Math.round(pl!.fromWinRight)}px short @ ${s.name}`).toBeLessThanOrEqual(32);

    // Each feature panel lines up with it and runs to the same edge; nothing clips.
    const panels: Array<[Screen, string, string]> = [
      ["settings", "Settings", ".rightpanel .featpanel"],
      ["crossfeed", "Crossfeed", ".rightpanel .featpanel"],
      ["replaygain", "ReplayGain", ".rightpanel .featpanel"],
      ["signalpath", "Signal path", ".rightpanel .featpanel"],
      ["quality", "Quality", ".rightpanel .featpanel"],
      ["library", "Library", ".rightpanel .featpanel"],
      ["eq", "Equalizer", ".eq-overlay > .eq-panel"],
    ];
    for (const [screen, name, sel] of panels) {
      await openScreen(page, screen);
      await page.waitForTimeout(60);
      await panelRightEdgeAligned(page, sel, plRight, `${name} @ ${s.name}`);
    }
  });
}
