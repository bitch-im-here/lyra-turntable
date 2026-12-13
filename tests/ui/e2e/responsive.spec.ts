// fix-ux-001 — responsive matrix in the browser (Edge) against the Vite build with
// mocked IPC. This is the runnable half of the real-app suite: Playwright CAN set the
// viewport here, so it sweeps the window-size matrix and zoom levels and runs the
// automatic layout checks + screenshots that the real-app CDP suite runs on the real
// window. Together they would have caught every bug in fix-ux-001.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SIZE_MATRIX,
  noHorizontalScroll, noOverflowBeyondWindow, noOverlap, noOverlapBetween, fullyVisible, noTextClip, noLargeEmptyBands, atMostLines,
} from "../real-app/layout-checks";

const HERE = dirname(fileURLToPath(import.meta.url));
const URL = "/tests/ui/e2e/index.html";
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img");
mkdirSync(SHOTS, { recursive: true });

type Emit = (p: unknown) => void;
const emit = (page: Page, p: unknown) => page.evaluate((pp) => (window as unknown as { __emitEngine: Emit }).__emitEngine(pp), p);

// The exact string Hoai hit: a long Vietnamese title that broke one word per line.
const LONG_TITLE = "Cò Lả Remix Yanbi , Yến Lê , T Akayz , DJ DSmall 1";

async function load(page: Page) {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  // Wait for the bundled Vietnamese fonts to load before asserting/screenshotting,
  // so we don't capture the font-display:swap fallback (which lacks Vietnamese glyphs).
  await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
  // Seed a realistic (full) playlist so the panel is not dominated by the empty state
  // (Round 4): select the 12-track "Evening Set" from the mocked store.
  const pick = page.locator(".plhead .dd .dd-btn");
  if (await pick.count()) {
    await pick.click();
    await page.locator(".plhead .dd .dd-list li", { hasText: "Evening Set" }).click().catch(() => {});
    await expect(page.locator(".list > li")).toHaveCount(12).catch(() => {});
  }
  // Feed a long-title track so truncation is exercised on every size.
  await emit(page, { kind: "track", path: "co-la", title: LONG_TITLE, artist: "Yanbi · Yến Lê", album: "Remix", durationSeconds: 254, source: "FLAC" });
  await emit(page, { kind: "format", sourceDesc: "24/96", deviceDesc: "24/96", bitPerfect: true, badge: "FLAC 24/96 → 24/96 ✓" });
  await emit(page, { kind: "state", state: "playing" });
}

async function checkCommon(page: Page, where: string) {
  await noHorizontalScroll(page, where);
  await noOverflowBeyondWindow(page, ".card, .np-card, .eq-panel, .eq-faders, .eq-foot, .eq-filters, .dialog");
  await noOverlap(page, ".eq-fv");
  await noOverlap(page, ".eq-fl");
  await noOverlap(page, ".eq-foot .eq-label");
}

test.describe("window-size matrix — layout never breaks (mocked engine)", () => {
  for (const s of SIZE_MATRIX) {
    test(`main + EQ at ${s.name} (${s.width}×${s.height})`, async ({ page }) => {
      await page.setViewportSize({ width: s.width, height: s.height });
      await load(page);

      // Main screen: no overflow / overlap / h-scroll; title ≤ 2 lines (no one-word-per-line).
      await checkCommon(page, `main @ ${s.name}`);
      await atMostLines(page, ".title", 2);
      await atMostLines(page, ".np-title", 2);
      // The left column (VU + deck + card) must scale to fit, never be cropped at the
      // top when the window is short (Round 2 bug #3).
      await fullyVisible(page, ".vu-panel, .deck-svg, .np-card");
      // R8 (no large empty areas): the deck column must not leave a big empty band
      // around its content at any size (the app frame is capped + centred so large
      // windows put the empty space OUTSIDE the frame, not in the deck column).
      await noLargeEmptyBands(page, ".shell > .deck");
      // R12 (app frame) + R19 (window controls in ONE fixed title bar at the top-right):
      // the frame encloses the app with visible top/bottom edges, and the controls stay
      // in the title bar (top) at every size — never pushed down with the panel.
      const shell = await page.evaluate(() => {
        const frame = document.querySelector(".appframe")?.getBoundingClientRect();
        const bar = document.querySelector(".titlebar")?.getBoundingClientRect();
        const btns = document.querySelector(".titlebar .winbtns")?.getBoundingClientRect();
        const close = document.querySelector(".titlebar .wb.close")?.getBoundingClientRect();
        return {
          hasFrame: !!frame, frameTop: Math.round(frame?.top ?? -1), frameRight: Math.round(frame?.right ?? -1),
          frameBottom: Math.round(frame?.bottom ?? -1),
          // title bar / controls measured relative to the FRAME (the frame is capped +
          // centred on large windows, so it is not always at window-top).
          barFromFrameTop: Math.round((bar?.top ?? 0) - (frame?.top ?? 0)),
          btnsFromFrameTop: Math.round((btns?.top ?? 0) - (frame?.top ?? 0)),
          closeToFrameRight: Math.round((frame?.right ?? 0) - (close?.right ?? 0)),
          W: window.innerWidth, H: window.innerHeight,
        };
      });
      expect(shell.hasFrame, "R12: app frame present").toBe(true);
      expect(shell.frameTop, "R12: frame top edge inside the window").toBeGreaterThanOrEqual(0);
      expect(shell.frameBottom, "R12: frame bottom edge inside the window").toBeLessThanOrEqual(shell.H + 1);
      expect(shell.frameRight, "R12: frame right edge inside the window").toBeLessThanOrEqual(shell.W + 1);
      expect(shell.barFromFrameTop, "R19: title bar at the top of the frame").toBeLessThanOrEqual(2);
      expect(shell.btnsFromFrameTop, "R19: window controls in the title bar (top), not below content").toBeLessThan(48);
      expect(shell.closeToFrameRight, "R19: close button at the frame's top-right").toBeLessThan(60);
      await page.screenshot({ path: `${SHOTS}/main-${s.name}.png` });

      // EQ screen in Hoai's real state: EQ ON, a preset with boost (so the processed +
      // auto-headroom chips show), playing a long DSD title.
      await page.getByRole("button", { name: /open the equalizer/i }).click();
      await expect(page.getByRole("dialog", { name: /equalizer/i })).toBeVisible();
      await page.getByLabel(/enable eq/i).check({ force: true });
      await page.getByRole("button", { name: "Preset" }).click();
      await page.getByRole("option", { name: "Bass boost" }).click().catch(() => {});
      await emit(page, { kind: "format", sourceDesc: "DSD64", deviceDesc: "24/176.4", bitPerfect: false, badge: "Processed · EQ · DSD64 → PCM 176.4 kHz" });
      await page.waitForTimeout(150);

      await checkCommon(page, `EQ @ ${s.name}`);
      await atMostLines(page, ".eq-np", 2);
      // Round 2 #1: the Graphic/Parametric tabs must not be overlapped by the chart card.
      await noOverlapBetween(page, ".eq-tabs", ".eq-curve");
      // R8 (review-2 #4): BOTH EQ columns must fill their height — the left (deck) column
      // AND the right EQ panel; no big empty band below either.
      await noLargeEmptyBands(page, ".eq-overlay .eq-deck");
      await noLargeEmptyBands(page, ".eq-overlay > .eq-panel");
      // Round 2 #2: status-strip chips never overflow; text never clipped without ellipsis.
      await noTextClip(page, ".eq-statusstrip .chip, .eq-statusstrip .eq-status-now, .np-title, .np-sub");
      // Round 1 #2 + Round 2 #1: tabs, controls, faders, chips, preset — all reachable
      // (not clipped by a non-scrolling ancestor, top not above the viewport).
      await fullyVisible(page, ".eq-tabs, .eq-controls, .eq-track, .eq-fl, .eq-fv, .eq-statusstrip .chip, .eq-preset .dd-btn");
      // The preset box must not be clipped on the right (earlier Hoai bug).
      const presetClipped = await page.evaluate(() => {
        const dd = document.querySelector(".eq-preset .dd-btn");
        if (!dd) return false;
        return dd.getBoundingClientRect().right > window.innerWidth + 1;
      });
      expect(presetClipped, "preset box clipped on the right").toBe(false);
      await page.screenshot({ path: `${SHOTS}/eq-${s.name}.png` });
      await page.keyboard.press("Escape"); // close the EQ — window controls live in the fixed title bar (R19)
    });
  }
});

test.describe("bundled Vietnamese fonts (bug Round 1 #3)", () => {
  test("the bundled fonts load and the title renders composed (NFC) Vietnamese", async ({ page }) => {
    await page.setViewportSize({ width: 1040, height: 724 });
    await load(page);
    const info = await page.evaluate(() => {
      let loaded = 0;
      (document as unknown as { fonts: { forEach: (f: (x: { status: string }) => void) => void } }).fonts.forEach((f) => { if (f.status === "loaded") loaded++; });
      const title = document.querySelector(".np-title")?.textContent ?? "";
      return { loaded, hasComposed: title.includes("Yến"), notDecomposed: !title.normalize("NFD").includes("Yến") || title.includes("Yến") };
    });
    expect(info.loaded, "bundled woff2 fonts must load (not fall back)").toBeGreaterThan(0);
    expect(info.hasComposed, "title must show precomposed Vietnamese (U+1EBF)").toBe(true);
  });
});

test.describe("zoom matrix — type scales, no horizontal scroll", () => {
  test("Ctrl +/- zoom at the default size", async ({ page }) => {
    await page.setViewportSize({ width: 1040, height: 724 });
    await load(page);
    // The app's Ctrl zoom steps in 0.1 increments; sweep reachable levels (the
    // 125/150% Windows display-scaling levels are an OS concern, swept visually by
    // the real-app suite).
    for (const z of [0.8, 1.0, 1.3, 1.6]) {
      await page.keyboard.press("Control+0"); // reset to 1.0, then step to z
      const steps = Math.round((z - 1) / 0.1);
      for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(steps > 0 ? "Control+=" : "Control+-");
      await page.waitForTimeout(100);
      const applied = await page.evaluate(() => parseFloat(document.documentElement.style.getPropertyValue("--zoom") || "1"));
      expect(applied, `zoom ${z} applied`).toBeCloseTo(z, 2);
      await noHorizontalScroll(page, `zoom ${z}`);
      await page.screenshot({ path: `${SHOTS}/zoom-${z}.png` });
    }
  });
});

test.describe("device-missing message (bug #5) — no raw endpoint id", () => {
  test("a device-fallback notice shows a friendly, id-free toast", async ({ page }) => {
    await page.setViewportSize({ width: 1040, height: 724 });
    await load(page);
    // The engine emits this when the saved endpoint is missing at start.
    await emit(page, { kind: "deviceFallback", message: "Sony Audio isn’t connected — playing on Speakers (Senary Audio)." });
    const toast = page.locator(".toast");
    await expect(toast).toBeVisible();
    const text = (await toast.textContent()) ?? "";
    expect(text).toContain("Sony Audio");
    expect(text).toMatch(/playing on/i);
    expect(text).not.toContain("{0.0.0");
    await page.screenshot({ path: `${SHOTS}/device-missing.png` });

    // And a raw device error coming through is scrubbed to friendly text.
    await emit(page, { kind: "error", message: "device error: no Render endpoint with id {0.0.0.00000000}.{f9ac}" });
    const errText = (await page.locator(".toast").textContent()) ?? "";
    expect(errText).not.toContain("{0.0.0");
    expect(errText).toMatch(/no longer available/i);
  });

  test("saved device returning auto-switches back (engine_start) with a friendly toast", async ({ page }) => {
    await page.setViewportSize({ width: 1040, height: 724 });
    await load(page);
    await page.evaluate(() => ((window as unknown as { __ipc: { cmd: string }[] }).__ipc.length = 0));
    // The hot-plug watcher emits this when the saved device becomes active again.
    await emit(page, { kind: "deviceReturned", message: "Sony Audio is back — switching to it." });
    const toast = page.locator(".toast");
    await expect(toast).toBeVisible();
    expect((await toast.textContent()) ?? "").toMatch(/is back/i);
    // The frontend restarts the engine (switch back) — an engine_start IPC call fires.
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __ipc: { cmd: string }[] }).__ipc.some((c) => c.cmd === "engine_start")))
      .toBe(true);
  });
});
