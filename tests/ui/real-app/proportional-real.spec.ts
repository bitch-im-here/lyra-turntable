// ux-005 review-1/2 — the relative-geometry gate in the REAL built exe (CLAUDE.md "Layout &
// size": the tests must pass in BOTH the browser layer AND the real exe, the SAME matrix).
// Drives the actual Tauri window over CDP, resizing via the Tauri window IPC. For every screen
// × M1/M2/M3 × drawer open/collapsed × the FULL size matrix × zoom 0.8/1/1.25/1.5, the
// normalised anchor rects are identical (±2 logical px), margins even, nothing overlapping/
// clipped/under the menu, handle attached, deck+VU ≥ the design ratio; and the deck stays put
// across screens. A resize REJECTED by the OS FAILS (review-2 #2 — no silent skip); a size
// larger than the monitor is still requested (the OS may clamp — we snapshot the actual size).
import { test, expect, type Page } from "@playwright/test";
import { launchRealApp, setWindowSize, findAppExe, type RealApp } from "./launch";
import { SIZE_MATRIX, frameSnapshot, expectFramesStable, expectDeckStableAcrossScreens, deckVuDominates, type Frame } from "./layout-checks";

// In a gate run (LYRA_GATE=1) a missing exe is a FAILURE (launchRealApp throws → suite fails),
// never a skip. Outside a gate run, skip so a fresh checkout stays green.
const GATE = process.env.LYRA_GATE === "1";
test.skip(!GATE && !findAppExe(), "app exe not built — run `npx tauri build --no-bundle` first (gate run: set LYRA_GATE=1 to make this a failure)");

const ZOOMS = [1.0, 0.8, 1.25, 1.5] as const;
// DSP panels (Crossfeed/ReplayGain/Signal path) are in the matrix explicitly (dsp-ui-001
// review-3 #2) — same full matrix in the real exe as the browser layer.
const SCREENS = ["main", "collapsed", "eq", "settings", "quality", "library", "crossfeed", "replaygain", "signalpath"] as const;
type Screen = (typeof SCREENS)[number];

let app: RealApp;
let page: Page;
test.beforeAll(async () => {
  app = await launchRealApp({ embeddedFrontend: true });
  page = app.page;
  await page.waitForSelector(".plhead .dd-btn", { timeout: 20_000 }).catch(() => {});
});
test.afterAll(async () => { await app?.close(); });

// Resize the real window and verify the IPC was accepted; return the ACTUAL inner size the app
// ended up at (the OS clamps a window larger than the monitor — that is not a refusal).
async function resize(w: number, h: number): Promise<{ ok: boolean; aw: number; ah: number }> {
  const ok = await setWindowSize(page, w, h);
  await page.waitForTimeout(220);
  const { aw, ah } = await page.evaluate(() => ({ aw: window.innerWidth, ah: window.innerHeight }));
  return { ok, aw, ah };
}

async function setMenu(style: "m1" | "m2" | "m3") {
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  const label = style === "m1" ? "Header icon bar" : style === "m2" ? "Bottom dock" : "Side rail";
  await page.getByRole("radio", { name: label }).check();
  await page.keyboard.press("Escape");
}
async function setZoom(z: number) {
  await page.keyboard.press("Control+0");
  const steps = Math.round((z - 1) / 0.1);
  for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(steps > 0 ? "Control+=" : "Control+-");
}
const cardHidden = () => page.locator("#sidebar.card").evaluate((e) => getComputedStyle(e).visibility === "hidden").catch(() => true);
async function openScreen(screen: Screen) {
  await page.keyboard.press("Escape");
  if (screen === "eq") { await page.getByRole("button", { name: /open the equalizer|Equalizer/i }).first().click(); await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible(); return; }
  const featureNames: Partial<Record<Screen, string>> = {
    settings: "Settings", quality: "Quality", library: "Library",
    crossfeed: "Crossfeed", replaygain: "ReplayGain", signalpath: "Signal path",
  };
  if (featureNames[screen]) {
    await page.getByRole("button", { name: featureNames[screen], exact: true }).first().click(); await page.waitForTimeout(80); return;
  }
  const wantHidden = screen === "collapsed";
  for (let i = 0; i < 3 && (await cardHidden()) !== wantHidden; i++) { await page.locator(".drawer").click(); await page.waitForTimeout(280); }
}

for (const menu of ["m1", "m2", "m3"] as const) {
  for (const screen of SCREENS) {
    test(`real-exe relative geometry — ${screen} × ${menu} × sizes × zoom`, async () => {
      test.setTimeout(180_000);
      await resize(1180, 760);
      await setMenu(menu);
      await openScreen(screen);
      const frames: { where: string; frame: Frame | null }[] = [];
      const clamped: string[] = [];
      for (const s of SIZE_MATRIX) {
        const { ok, aw, ah } = await resize(s.width, s.height);
        expect(ok, `the OS REFUSED to resize the window to ${s.width}×${s.height}`).toBe(true);
        if (Math.abs(aw - s.width) > 4 || Math.abs(ah - s.height) > 4) clamped.push(`${s.name} → actual ${aw}×${ah}`);
        for (const z of ZOOMS) {
          await setZoom(z);
          await page.waitForTimeout(60);
          frames.push({ where: `real/${menu}/${screen}@${s.name}z${z}(${aw}×${ah})`, frame: await frameSnapshot(page) });
        }
      }
      await setZoom(1);
      if (clamped.length) console.log(`[real-exe ${menu}/${screen}] OS clamped (monitor < requested): ${clamped.join("; ")} — invariants still asserted at the actual size`);
      expectFramesStable(frames, 2);
      if (screen !== "collapsed") await deckVuDominates(page, 0.72, `real/${menu}/${screen}`);
    });
  }

  // review-2 #3 — the deck stays put across screens (main/collapsed + every panel) in the real exe.
  test(`real-exe deck stays put across screens — ${menu}`, async () => {
    test.setTimeout(120_000);
    await resize(1280, 800);
    await setMenu(menu);
    const frames: { where: string; frame: Frame | null }[] = [];
    for (const screen of SCREENS) {
      await openScreen(screen);
      await page.waitForTimeout(80);
      frames.push({ where: `real/${menu}/${screen}`, frame: await frameSnapshot(page) });
    }
    expectDeckStableAcrossScreens(frames, 2);
  });
}
