// ux-005 #1/#2 + review-1 #1 — the MANDATORY layout & size relative-geometry gate (CLAUDE.md
// "Layout & size"). For EVERY screen × menu style M1/M2/M3 × drawer open/collapsed × the size
// matrix × zoom 0.8/1/1.25/1.5, the normalised anchor rects (÷ stage scale) must be IDENTICAL
// (±2 logical px), margins even, no overlap, nothing clipped or under the menu, the drawer
// handle attached (≤4 px), deck+VU ≥ the design ratio. One page per screen/menu; resize + zoom
// inside the test for speed. The same invariants run inside the T2 random walk (journeys.spec).
import { test, expect, type Page } from "@playwright/test";
import { SIZE_MATRIX, frameSnapshot, expectFramesStable, expectDeckStableAcrossScreens, deckVuDominates, overlaysOnTop, tightSideMargins, type Frame } from "../real-app/layout-checks";

const URL = "/tests/ui/e2e/index.html";
// ux-006 review-1: the window is a FIXED size, so there is no zoom sweep — the ONE level
// keeps the loops iterating once at the composition's native scale.
const ZOOMS = [1.0] as const;

// Distinct screens a user reaches. The DSP panels (Crossfeed/ReplayGain/Signal path) share the
// SAME `.featpanel` composition as Settings/Quality/Library; they are in the matrix explicitly
// (dsp-ui-001 review-3 #2) so each is proven at every size × zoom, not just inferred.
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

async function setMenu(page: Page, style: "m1" | "m2" | "m3") {
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  const label = style === "m1" ? "Header icon bar" : style === "m2" ? "Bottom dock" : "Side rail";
  await page.getByRole("radio", { name: label }).check();
  await page.keyboard.press("Escape");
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

for (const menu of ["m1", "m2", "m3"] as const) {
  for (const screen of SCREENS) {
    test(`relative-geometry invariant — ${screen} × ${menu} × sizes × zoom`, async ({ page }) => {
      await page.setViewportSize({ width: 948, height: 760 });
      await load(page);
      await setMenu(page, menu);

      // Open the screen ONCE: the screen + drawer state persist across resize/zoom, so there's
      // no need to re-open per size (keeps the big matrix fast).
      await openScreen(page, screen);
      const frames: { where: string; frame: Frame | null }[] = [];
      for (const s of SIZE_MATRIX) {
        await page.setViewportSize({ width: s.width, height: s.height });
        await page.waitForTimeout(120); // let the React resize handler re-fit the stage before measuring
        for (const z of ZOOMS) {
          await setZoom(page, z);
          await page.waitForTimeout(40);
          frames.push({ where: `${menu}/${screen}@${s.name}z${z}`, frame: await frameSnapshot(page) });
          // ux-007: the window wraps the composition — each side margin is 10–20 logical px
          // (collapsed is the deck-focus view: centred breathing room, L≈R only).
          await tightSideMargins(page, `${menu}/${screen}@${s.name}`, screen === "collapsed");
        }
      }
      await setZoom(page, 1);
      // Per-state: no overlap/clip/under-menu/detached-handle; centred. Cross-state: the
      // anchor positions (relative to the deck) are identical within ±2 logical px; box HEIGHT
      // (text-content driven) gets +5 px, since the SAME text can render a few sub-pixels
      // taller/shorter under a different `zoom` — that is text rendering, not the box moving.
      expectFramesStable(frames, 2);
      // #2 deck + VU dominance (not for the collapsed/eq-less states? the deck is always present).
      if (screen !== "collapsed") await deckVuDominates(page, 0.72, `${menu}/${screen}`);
      // ux-006 #1 (new mandatory gate): with THIS screen open, the File menu renders above
      // all content and fully on screen (every item inside the window + clickable).
      await page.setViewportSize({ width: 948, height: 760 });
      await page.waitForTimeout(80);
      await page.locator(".filebtn").click();
      await expect(page.locator(".popover [role=menuitem]").first()).toBeVisible();
      await overlaysOnTop(page, ".popover [role=menuitem]", `File @ ${menu}/${screen}`);
      await page.keyboard.press("Escape");
      // On the main playlist screen, the playlist dropdown must be on top too.
      if (screen === "main") {
        await page.locator(".plhead .dd .dd-btn").click();
        await overlaysOnTop(page, ".dd-list [role=option]", `playlist dd @ ${menu}`);
        await page.keyboard.press("Escape");
      }
    });
  }

  // review-2 #3 — the deck STAYS at the same position when you switch screens (main, drawer
  // collapsed, and EVERY panel) and no panel covers it; the handle stays attached where shown.
  test(`deck stays put across screens (main/collapsed + every panel) — ${menu}`, async ({ page }) => {
    await page.setViewportSize({ width: 948, height: 760 });
    await load(page);
    await setMenu(page, menu);
    const frames: { where: string; frame: Frame | null }[] = [];
    for (const screen of SCREENS) {
      await openScreen(page, screen);
      await page.waitForTimeout(80);
      frames.push({ where: `${menu}/${screen}`, frame: await frameSnapshot(page) });
    }
    expectDeckStableAcrossScreens(frames, 2);
  });
}
