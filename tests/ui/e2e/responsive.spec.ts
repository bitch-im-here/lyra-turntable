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
  noViewportOverflow, titleControlsHittable, noWideColumnGap, noPanelScroll, noBrokenWords, cardWidthAtLeast,
  noClip, noGhostUnderPanel, controlsPresent,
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
    // Play the FIRST Evening Set track so the queue loads and that row is marked current
    // (fixture consistency, Round 5): the same track shows in the list (highlighted), the
    // Now-playing card and on the deck. Row 0 is the long Vietnamese title.
    await page.locator(".list > li").first().dblclick().catch(() => {});
  }
  // Now-playing = the first Evening Set track (path "co-la" matches that row's key), so
  // the card/deck/list agree. It is the long Vietnamese title → truncation is exercised.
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

      // Fixture consistency (Round 5): the playing track is IN the list, marked current,
      // and the Now-playing card (right) + deck card (left) show that SAME track.
      const cur = page.locator(".list li[data-current=true]");
      await expect(cur, "exactly one row is marked as currently playing").toHaveCount(1);
      await expect(cur, "the current row is the playing track").toContainText("Cò Lả Remix");
      await expect(page.locator(".card .title").first(), "right card title = playing track").toContainText("Cò Lả Remix");
      await expect(page.locator(".np-card .np-title").first(), "deck card title = playing track").toContainText("Cò Lả Remix");

      // Main screen: no overflow / overlap / h-scroll; title ≤ 2 lines (no one-word-per-line).
      await checkCommon(page, `main @ ${s.name}`);
      await atMostLines(page, ".title", 2);
      await atMostLines(page, ".np-title", 2);
      // The left column (VU + deck + card) must scale to fit, never be cropped at the
      // top when the window is short (Round 2 bug #3).
      await fullyVisible(page, ".vu-panel, .deck-svg, .np-card");
      // R8 (no large empty areas): the deck column must not leave a big empty band
      // around its content at any size.
      await noLargeEmptyBands(page, ".shell > .deck");
      // R12 (app frame) + R19 (window controls in ONE fixed title bar at the top-right):
      // the frame encloses the app with visible top/bottom edges, and the controls stay
      // in the title bar (top) at every size — never pushed down with the panel.
      // R21 (scale-to-fit): above the design size the whole UI scales UP (root `zoom`) so
      // the frame FILLS the window — no small panel floating in empty desktop.
      // ux-005 #1: the visible app is the fixed `.stage`, scaled uniformly and centred in
      // the full-window `.appframe` margin. The title bar sits at the STAGE's top; the
      // window controls at the stage's top-right. The stage fills the window in at least one
      // axis (letterbox) and scales UP above the design size.
      const shell = await page.evaluate(() => {
        const stage = document.querySelector(".stage")?.getBoundingClientRect();
        const bar = document.querySelector(".titlebar")?.getBoundingClientRect();
        const btns = document.querySelector(".titlebar .winbtns")?.getBoundingClientRect();
        const close = document.querySelector(".titlebar .wb.close")?.getBoundingClientRect();
        const uiScale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
        return {
          hasStage: !!stage, stageTop: Math.round(stage?.top ?? -1), stageRight: Math.round(stage?.right ?? -1),
          stageBottom: Math.round(stage?.bottom ?? -1), stageLeft: Math.round(stage?.left ?? -1),
          stageW: Math.round(stage?.width ?? 0), stageH: Math.round(stage?.height ?? 0),
          barFromStageTop: Math.round((bar?.top ?? 0) - (stage?.top ?? 0)),
          btnsFromStageTop: Math.round((btns?.top ?? 0) - (stage?.top ?? 0)),
          closeToStageRight: Math.round((stage?.right ?? 0) - (close?.right ?? 0)),
          uiScale, W: window.innerWidth, H: window.innerHeight,
        };
      });
      expect(shell.hasStage, "stage present").toBe(true);
      expect(shell.stageTop, "stage top inside the window").toBeGreaterThanOrEqual(-1);
      expect(shell.stageBottom, "stage bottom inside the window").toBeLessThanOrEqual(shell.H + 1);
      expect(shell.stageRight, "stage right inside the window").toBeLessThanOrEqual(shell.W + 1);
      expect(shell.stageLeft, "stage left inside the window").toBeGreaterThanOrEqual(-1);
      expect(shell.barFromStageTop, "R19: title bar at the top of the stage").toBeLessThanOrEqual(2);
      expect(shell.btnsFromStageTop, "R19: window controls in the title bar (top)").toBeLessThan(48 * shell.uiScale + 2);
      expect(shell.closeToStageRight, "R19: close button at the stage's top-right").toBeLessThan(80 * shell.uiScale + 2);
      // Letterbox: the stage fills the window in at least one axis (scale = min(w/W, h/H)).
      const fillW = shell.stageW / shell.W, fillH = shell.stageH / shell.H;
      expect(Math.max(fillW, fillH), `stage fills the window (w=${(fillW * 100).toFixed(0)}% h=${(fillH * 100).toFixed(0)}%)`).toBeGreaterThanOrEqual(0.95);
      if (s.width >= 1520 && s.height >= 1080) {
        expect(shell.uiScale, "the whole UI scales up above the design size (bigger text/controls)").toBeGreaterThan(1.05);
      }
      // R21 (controller review-6): scaling must never overflow the viewport or push the
      // title bar / window controls off-screen, and the deck↔card gap stays tight.
      await noViewportOverflow(page, `main @ ${s.name}`);
      await titleControlsHittable(page, `main @ ${s.name}`);
      await noWideColumnGap(page, ".shell > .deck", ".shell > .card", 48);
      // review-4 #1: no element in either column is clipped (the deck's overflow:hidden must
      // never cut the Now-playing card's bottom; the card scrolls its list internally).
      await noClip(page, ".shell > .deck", `main deck @ ${s.name}`);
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
      // R21 (review-6) + review-3 #1: the scaled EQ view must FIT below the 40px title bar.
      // The DOCUMENT never overflows, AND — at every matrix size >= 1280×800 — the EQ panel
      // itself must NOT scroll internally (review-3: its header + Graphic/Parametric tabs
      // were scrolled out of view, scrollbar on the right, because the EQ now sits below the
      // title bar and had less height than the R21 fit assumed). The EQ's window controls
      // were removed (R19 — they live in the one title bar), so the kicker + title + tabs are
      // the chrome that must stay visible at the panel top.
      await noViewportOverflow(page, `EQ @ ${s.name}`);
      if (s.width >= 1280 && s.height >= 800) await noPanelScroll(page, ".eq-overlay > .eq-panel", `EQ @ ${s.name}`);
      // review-4 #2: the EQ is fully opaque and the main view (shell) is hidden under it —
      // no ghost of the deck/VU/transport shows or is hit-testable through the EQ.
      await noGhostUnderPanel(page, ".eq-overlay", ".shell", `EQ @ ${s.name}`);
      // review-4 #3: the Graphic/Parametric tabs are ALWAYS present at a real size (never a rule).
      await controlsPresent(page, ".eq-tabs button", 2, 18, `EQ tabs @ ${s.name}`);
      // review-4 #1: the EQ deck column never clips its content.
      await noClip(page, ".eq-overlay .eq-deck", `EQ deck @ ${s.name}`);
      await page.evaluate(() => document.querySelector(".eq-panel")?.scrollTo(0, 0));
      const eqHeadIn = await page.evaluate(() => {
        const out: string[] = [];
        for (const sel of [".eq-kicker", ".eq-h1", ".eq-tabs"]) {
          for (const el of document.querySelectorAll(sel)) {
            const r = el.getBoundingClientRect();
            if (r.width < 1 || r.height < 1) continue;
            if (r.top < -1 || r.bottom > window.innerHeight + 1 || r.left < -1 || r.right > window.innerWidth + 1)
              out.push(`${sel} outside viewport (top ${Math.round(r.top)}, right ${Math.round(r.right)}/${window.innerWidth}, bottom ${Math.round(r.bottom)}/${window.innerHeight})`);
          }
        }
        return out;
      });
      expect(eqHeadIn, `EQ header/tabs cut off ${s.name}`).toEqual([]);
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

test.describe("zoom × size matrix — no broken words / sliver card at any zoom (review-7)", () => {
  // The exact regression review-7 caught: at a high USER zoom the playlist card collapsed to
  // a sliver and track titles wrapped one character per line. The user zoom (Ctrl+/-) composes
  // with the auto-fit scale, so sweep representative sizes × zoom 0.8/1/1.25/1.5 and assert, at
  // each: no per-character word breaks, the card keeps its minimum (or goes single-column), no
  // element overflows the viewport, titles ≤ 2 lines.
  for (const size of [
    { name: "default", width: 1040, height: 764 },
    { name: "wide", width: 1520, height: 1080 },
    { name: "min", width: 440, height: 600 },
  ]) {
    test(`zoom sweep @ ${size.name} (${size.width}×${size.height})`, async ({ page }) => {
      await page.setViewportSize(size);
      await load(page);
      for (const z of [0.8, 1.0, 1.25, 1.5]) {
        await page.keyboard.press("Control+0"); // reset to 1.0, then step to z
        const steps = Math.round((z - 1) / 0.1);
        for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(steps > 0 ? "Control+=" : "Control+-");
        await page.waitForTimeout(100);
        const where = `${size.name} @ zoom ${z}`;
        await noViewportOverflow(page, where);
        await noBrokenWords(page, ".card .title, .card .artist, .list .t, .list .t em, .np-title, .np-sub, .plhead .dd-btn, .eq-np");
        await cardWidthAtLeast(page, ".shell > .card", 300);
        await atMostLines(page, ".card .title", 2);
        // review-4 #1: the left column must never clip — a high zoom shrinks the logical
        // layout, so the deck + Now-playing card must fit (deck shrinks) or scroll, not clip.
        await noClip(page, ".shell > .deck", `deck @ ${where}`);
        if (size.name === "default") await page.screenshot({ path: `${SHOTS}/zoom-${z}.png` });
      }
      await page.keyboard.press("Control+0");
    });
  }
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
