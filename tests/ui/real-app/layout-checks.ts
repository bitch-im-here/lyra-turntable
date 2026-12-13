// fix-ux-001 — automatic layout checks shared by the real-app CDP suite and the
// browser e2e matrix. They encode the exact breakages Hoai hit on a resized window:
//   * a horizontal scrollbar appearing,
//   * text boxes overlapping ("+3.0+2.5+1.5" fader values running together,
//     PREAMP/PRESET labels on top of each other),
//   * controls clipped past the window edge (the preset box cut off on the right),
//   * a long title breaking one word per line instead of truncating to 2 lines,
//   * fonts shrinking below a readable floor.
//
// Every check takes a Playwright Page, so it works unchanged whether the page is the
// real Tauri window (over CDP) or the Vite build in Edge.
import { expect, type Page } from "@playwright/test";

/** No horizontal scrollbar anywhere in the document. */
export async function noHorizontalScroll(page: Page, where = ""): Promise<void> {
  const r = await page.evaluate(() => {
    const el = document.scrollingElement || document.documentElement;
    return { sw: el.scrollWidth, cw: el.clientWidth };
  });
  expect(r.sw, `horizontal scrollbar ${where} (scrollWidth ${r.sw} > clientWidth ${r.cw})`).toBeLessThanOrEqual(r.cw + 1);
}

/** No element matching `selector` is clipped HORIZONTALLY by the window (the real
 *  bug: the preset box cut off on the right, a panel wider than the window). Vertical
 *  overflow is allowed where the container scrolls vertically by design (tiny sizes). */
export async function noOverflowBeyondWindow(page: Page, selector: string): Promise<void> {
  const bad = await page.evaluate((sel) => {
    const W = window.innerWidth;
    return [...document.querySelectorAll(sel)]
      .filter((e) => {
        const r = e.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false;
        return r.right > W + 1 || r.left < -1;
      })
      .map((e) => (e.className && typeof e.className === "string" ? e.className : e.tagName));
  }, selector);
  expect(bad, `elements clipped horizontally by the window (${selector}): ${JSON.stringify(bad)}`).toEqual([]);
}

/** No two elements matching `selector` visually overlap (label collisions). */
export async function noOverlap(page: Page, selector: string): Promise<void> {
  const overlaps = await page.evaluate((sel) => {
    const rects = [...document.querySelectorAll(sel)]
      .map((e) => e.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0);
    const hits: string[] = [];
    for (let i = 0; i < rects.length; i++)
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ix > 1 && iy > 1) hits.push(`${i}×${j}`);
      }
    return hits;
  }, selector);
  expect(overlaps, `overlapping boxes (${selector}): ${JSON.stringify(overlaps)}`).toEqual([]);
}

/** A title/heading element spans at most `maxLines` lines (default 2). */
export async function atMostLines(page: Page, selector: string, maxLines = 2): Promise<void> {
  const lines = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return 0;
    const cs = getComputedStyle(el);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
    return Math.round(el.getBoundingClientRect().height / lh);
  }, selector);
  expect(lines, `${selector} spans ${lines} lines (> ${maxLines})`).toBeLessThanOrEqual(maxLines);
}

/** Every HTML text node matching `selector` renders at >= minPx (curated selectors
 *  only — SVG deck labels scale with the artwork and are excluded by the caller). */
export async function minFontSize(page: Page, selector: string, minPx = 11): Promise<void> {
  const tooSmall = await page.evaluate(({ sel, minPx }) => {
    return [...document.querySelectorAll(sel)]
      .filter((e) => (e.textContent ?? "").trim().length > 0 && parseFloat(getComputedStyle(e).fontSize) < minPx - 0.5)
      .map((e) => `${(e.textContent ?? "").trim().slice(0, 16)} @ ${getComputedStyle(e).fontSize}`);
  }, { sel: selector, minPx });
  expect(tooSmall, `text below ${minPx}px: ${JSON.stringify(tooSmall)}`).toEqual([]);
}

/** The window size matrix the suite sweeps (logical px). "min" is the config min. */
export const SIZE_MATRIX = [
  { name: "min", width: 380, height: 520 },
  { name: "default", width: 1040, height: 724 },
  { name: "1280x800", width: 1280, height: 800 },
  { name: "1440x900", width: 1440, height: 900 },
  { name: "1920x1080", width: 1920, height: 1080 },
] as const;

/** The zoom levels the suite sweeps (applied via the app's Ctrl+/- or `--zoom`). */
export const ZOOM_MATRIX = [0.8, 1.0, 1.25, 1.5] as const;
