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

/** No element matching `aSel` overlaps any element matching `bSel` (e.g. EQ faders
 *  hidden under the bottom status strip — vertical clipping, not just horizontal). */
export async function noOverlapBetween(page: Page, aSel: string, bSel: string): Promise<void> {
  const hits = await page.evaluate(({ aSel, bSel }) => {
    const as = [...document.querySelectorAll(aSel)].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
    const bs = [...document.querySelectorAll(bSel)].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
    const out: string[] = [];
    for (const a of as)
      for (const b of bs) {
        const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ix > 1 && iy > 1) out.push(`${Math.round(a.top)}..${Math.round(a.bottom)} × ${Math.round(b.top)}..${Math.round(b.bottom)}`);
      }
    return out;
  }, { aSel, bSel });
  expect(hits, `"${aSel}" overlaps "${bSel}" (vertical clipping): ${JSON.stringify(hits.slice(0, 4))}`).toEqual([]);
}

/** Every element matching `sel` is reachable: it is not clipped (top OR bottom) by an
 *  ancestor that CLIPS WITHOUT SCROLLING (overflow hidden, or auto/scroll but not
 *  actually scrollable), and its top is not above the viewport. Content inside a
 *  scrollable panel is fine — it can be scrolled to. */
export async function fullyVisible(page: Page, sel: string): Promise<void> {
  const clipped = await page.evaluate((sel) => {
    const out: string[] = [];
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const label = () => (el.className && typeof el.className === "string" ? el.className : el.tagName);
      for (let p = el.parentElement; p; p = p.parentElement) {
        const cs = getComputedStyle(p);
        const clipsY = /(hidden|clip|auto|scroll)/.test(cs.overflowY);
        if (!clipsY) continue;
        const scrolls = /(auto|scroll)/.test(cs.overflowY) && p.scrollHeight > p.clientHeight + 1;
        if (scrolls) break; // reachable by scrolling this ancestor
        // A non-scrolling clipping ancestor (e.g. the left column's overflow:hidden
        // `.deck`) that cuts the element's top OR bottom is a real crop.
        const pr = p.getBoundingClientRect();
        if (r.bottom > pr.bottom + 2 || r.top < pr.top - 2) {
          out.push(`${label()} clipped (top/bottom) by ${p.className || p.tagName}`);
          break;
        }
      }
    }
    return out;
  }, sel);
  expect(clipped, `elements clipped or above the viewport: ${JSON.stringify(clipped.slice(0, 6))}`).toEqual([]);
}

/** No single-line text node matching `sel` overflows its own box without an ellipsis
 *  (scrollWidth > clientWidth and `text-overflow` is not `ellipsis` = clipped text). */
export async function noTextClip(page: Page, sel: string): Promise<void> {
  const bad = await page.evaluate((sel) => {
    return [...document.querySelectorAll(sel)]
      .filter((e) => {
        const cs = getComputedStyle(e);
        if ((e.textContent ?? "").trim().length === 0) return false;
        const overflows = e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1;
        if (!overflows) return false;
        // OK if it ellipsizes (single line) or wraps (multi-line box tall enough).
        const ellipsizes = cs.textOverflow === "ellipsis" && cs.whiteSpace.includes("nowrap");
        const wraps = !cs.whiteSpace.includes("nowrap") && e.scrollWidth <= e.clientWidth + 1;
        return !ellipsizes && !wraps;
      })
      .map((e) => `${(e.textContent ?? "").trim().slice(0, 24)} [${(e.className && typeof e.className === "string" ? e.className : e.tagName)}]`);
  }, sel);
  expect(bad, `text overflowing its box without ellipsis/wrap: ${JSON.stringify(bad.slice(0, 6))}`).toEqual([]);
}

/** A title/heading element spans at most `maxLines` lines (default 2). Counts the actual
 *  rendered text lines via Range client rects (distinct line tops), which is independent of
 *  CSS `zoom` — unlike height/line-height, where the rect height is visual (zoomed) but the
 *  computed line-height is logical, which over-counts lines under the scale-to-fit zoom. */
export async function atMostLines(page: Page, selector: string, maxLines = 2): Promise<void> {
  const lines = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el || (el.textContent ?? "").trim().length === 0) return 0;
    const range = document.createRange();
    range.selectNodeContents(el);
    const tops = new Set<number>();
    for (const r of range.getClientRects()) if (r.height > 0 && r.width > 0) tops.add(Math.round(r.top));
    return tops.size || 1;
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

/** No large empty band inside a container (R8 "no large empty areas"): the gap between
 *  the container's box and the union of its visible children, on any side, must be
 *  <= maxBandPx tall (top/bottom) and <= maxFrac of the width (left/right). Pass the
 *  app's real columns (`.deck`, `.card`/`.eq-panel`) so the check is per column, inside
 *  the app frame — not the transparent desktop margin outside it. */
export async function noLargeEmptyBands(page: Page, sel: string, maxBandPx = 120, maxFrac = 0.25): Promise<void> {
  const bad = await page.evaluate(({ sel, maxBandPx, maxFrac }) => {
    const out: string[] = [];
    for (const c of document.querySelectorAll(sel)) {
      const cr = c.getBoundingClientRect();
      if (cr.width < 40 || cr.height < 40) continue;
      // Union of visible, non-trivial descendants' boxes.
      let t = Infinity, b = -Infinity, l = Infinity, r = -Infinity, any = false;
      for (const d of c.querySelectorAll("*")) {
        const dr = d.getBoundingClientRect();
        if (dr.width < 8 || dr.height < 8) continue;
        const cs = getComputedStyle(d);
        if (cs.visibility === "hidden" || cs.display === "none") continue;
        any = true; t = Math.min(t, dr.top); b = Math.max(b, dr.bottom); l = Math.min(l, dr.left); r = Math.max(r, dr.right);
      }
      if (!any) continue;
      const top = t - cr.top, bottom = cr.bottom - b, left = l - cr.left, right = cr.right - r;
      const name = (c.className && typeof c.className === "string" ? c.className : c.tagName);
      if (top > maxBandPx) out.push(`${name}: ${Math.round(top)}px empty at TOP`);
      if (bottom > maxBandPx) out.push(`${name}: ${Math.round(bottom)}px empty at BOTTOM`);
      if (left > cr.width * maxFrac) out.push(`${name}: ${Math.round(left)}px empty at LEFT (${Math.round(100 * left / cr.width)}%)`);
      if (right > cr.width * maxFrac) out.push(`${name}: ${Math.round(right)}px empty at RIGHT (${Math.round(100 * right / cr.width)}%)`);
    }
    return out;
  }, { sel, maxBandPx, maxFrac });
  expect(bad, `large empty bands (R8): ${JSON.stringify(bad.slice(0, 8))}`).toEqual([]);
}

/** Interactive controls matching `sel` have a usable hit target (>= minPx on both
 *  axes). Hidden (0×0) elements are ignored. */
export async function hitTargets(page: Page, sel: string, minPx = 24): Promise<void> {
  const small = await page.evaluate(({ sel, minPx }) => {
    return [...document.querySelectorAll(sel)]
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ r }) => !(r.width === 0 && r.height === 0) && (r.width < minPx - 0.5 || r.height < minPx - 0.5))
      .map(({ e, r }) => `${(e.className && typeof e.className === "string" ? e.className : e.tagName)} ${Math.round(r.width)}×${Math.round(r.height)}`);
  }, { sel, minPx });
  expect(small, `hit targets below ${minPx}px: ${JSON.stringify(small.slice(0, 8))}`).toEqual([]);
}

/** All elements matching `sel` share the same `edge` (left or right) within `tol` px —
 *  catches misaligned columns/cards (R13). */
export async function alignedEdges(page: Page, sel: string, edge: "left" | "right" = "left", tol = 2): Promise<void> {
  const spread = await page.evaluate(({ sel, edge }) => {
    const xs = [...document.querySelectorAll(sel)].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0).map((r) => (edge === "left" ? r.left : r.right));
    if (xs.length < 2) return 0;
    return Math.max(...xs) - Math.min(...xs);
  }, { sel, edge });
  expect(spread, `${sel} ${edge} edges differ by ${Math.round(spread)}px`).toBeLessThanOrEqual(tol);
}

/** The window size matrix the suite sweeps (logical px). "min" is the config min. */
export const SIZE_MATRIX = [
  { name: "min", width: 440, height: 600 },
  { name: "short", width: 1040, height: 620 },      // short window — left column must scale, not crop
  { name: "default", width: 1040, height: 764 },
  { name: "1280x800", width: 1280, height: 800 },
  { name: "1440x900", width: 1440, height: 900 },
  { name: "1520x1080", width: 1520, height: 1080 }, // Hoai's enlarged EQ case
  { name: "1920x1080", width: 1920, height: 1080 },
  { name: "2560x1440", width: 2560, height: 1440 }, // R21: scale-to-fit, big screen
] as const;

/** The zoom levels the suite sweeps (applied via the app's Ctrl+/- or `--zoom`). */
export const ZOOM_MATRIX = [0.8, 1.0, 1.25, 1.5] as const;
