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

// ux-005 #1: the whole app is a fixed-size `.stage` scaled by `transform: scale()`; the
// effective scale is exposed on the root as `--ui-scale`. getBoundingClientRect returns
// SCALED (physical) rects, so dividing by this recovers LOGICAL (design) px — the yardstick
// the invariants compare against (replaces the old root `zoom`, which no longer exists).
const UI_SCALE_JS = `(parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale')) || 1)`;

/** No horizontal scrollbar anywhere in the document. */
export async function noHorizontalScroll(page: Page, where = ""): Promise<void> {
  const r = await page.evaluate(() => {
    const el = document.scrollingElement || document.documentElement;
    return { sw: el.scrollWidth, cw: el.clientWidth };
  });
  expect(r.sw, `horizontal scrollbar ${where} (scrollWidth ${r.sw} > clientWidth ${r.cw})`).toBeLessThanOrEqual(r.cw + 1);
}

/** The document does not overflow the viewport in EITHER axis (R21): scaling a view up
 *  must never push its content (or the title bar / window controls) off the top or side.
 *  The real bug (controller review-6): the scaled EQ view was taller than the window, so
 *  the page scrolled and clipped the "EQUALIZER" kicker + window controls at y=0. */
/** Review-3 #1: no panel/region SCROLLS internally (its content fits its own box) —
 *  the EQ used to scroll its header + Graphic/Parametric tabs out of view once it sat
 *  below the 40px title bar. Pass the scroll containers to assert; a 1px tolerance
 *  absorbs sub-pixel rounding. Note: a panel with a FIXED header + a separately
 *  scrolling body (e.g. Settings' long form) keeps its header visible and should pass
 *  its own `.*-body` out of this list on purpose. */
export async function noPanelScroll(page: Page, sel: string, where = ""): Promise<void> {
  const bad = await page.evaluate((sel) => {
    const out: string[] = [];
    for (const el of document.querySelectorAll(sel)) {
      const e = el as HTMLElement;
      const name = (e.className && typeof e.className === "string" ? e.className : e.tagName).toString().slice(0, 30);
      if (e.scrollHeight > e.clientHeight + 1) out.push(`${name}: scrolls vertically (${e.scrollHeight} > ${e.clientHeight})`);
      if (e.scrollWidth > e.clientWidth + 1) out.push(`${name}: scrolls horizontally (${e.scrollWidth} > ${e.clientWidth})`);
    }
    return out;
  }, sel);
  expect(bad, `panel/region scrolls ${where}: ${JSON.stringify(bad)}`).toEqual([]);
}

/** Review-3 #1: a panel's HEADER must stay visible (inside the viewport, not scrolled
 *  off or clipped). For a panel with a fixed header + a scrolling body (Settings) this
 *  passes; for the EQ it fails if the whole panel has scrolled the header out of view. */
export async function headerVisible(page: Page, sel: string, where = ""): Promise<void> {
  const bad = await page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el) return `header ${sel} not found`;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return `header ${sel} zero-size`;
    if (r.top < -1 || r.bottom > window.innerHeight + 1 || r.left < -1 || r.right > window.innerWidth + 1)
      return `header ${sel} outside viewport (top ${Math.round(r.top)}, bottom ${Math.round(r.bottom)}/${window.innerHeight})`;
    return null;
  }, sel);
  expect(bad, `header not visible ${where}`).toBeNull();
}

/** Review-4 #1: NO element inside a column may extend past that column's box (when the
 *  column does NOT scroll) or past the viewport — i.e. nothing is clipped. Pass the
 *  column containers (e.g. `.shell > .deck`, `.eq-overlay .eq-deck`). A container that
 *  scrolls is exempt (its content is reachable). 2px tolerance for sub-pixel rounding. */
export async function noClip(page: Page, sel: string, where = ""): Promise<void> {
  const bad = await page.evaluate((sel) => {
    const out: string[] = [];
    const W = window.innerWidth, H = window.innerHeight;
    for (const c of document.querySelectorAll(sel)) {
      const el = c as HTMLElement;
      const cs = getComputedStyle(el);
      const scrollsY = /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1;
      const scrollsX = /(auto|scroll)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
      const cr = el.getBoundingClientRect();
      const cname = (el.className && typeof el.className === "string" ? el.className : el.tagName).toString().slice(0, 20);
      for (const d of el.querySelectorAll("*")) {
        // Skip SVG internals: an <svg> clips to its own viewBox, so a <g>/<path> whose box
        // extends past the SVG is intentional and already clipped — not an HTML overflow.
        if (d instanceof SVGElement && d.tagName.toLowerCase() !== "svg") continue;
        const dr = (d as HTMLElement).getBoundingClientRect();
        if (dr.width < 4 || dr.height < 4) continue;
        const ds = getComputedStyle(d as HTMLElement);
        if (ds.visibility === "hidden" || ds.display === "none") continue;
        const dn = ((d as HTMLElement).className && typeof (d as HTMLElement).className === "string" ? (d as HTMLElement).className : d.tagName).toString().slice(0, 20);
        if (!scrollsY && (dr.bottom > cr.bottom + 2 || dr.top < cr.top - 2)) out.push(`${dn} clipped vertically by ${cname} (child ${Math.round(dr.top)}–${Math.round(dr.bottom)} vs ${Math.round(cr.top)}–${Math.round(cr.bottom)})`);
        if (!scrollsX && (dr.right > cr.right + 2 || dr.left < cr.left - 2)) out.push(`${dn} clipped horizontally by ${cname}`);
        if (dr.bottom > H + 2 || dr.top < -2 || dr.right > W + 2 || dr.left < -2) out.push(`${dn} past the viewport (${Math.round(dr.top)},${Math.round(dr.left)} .. ${Math.round(dr.bottom)},${Math.round(dr.right)} / ${W}×${H})`);
      }
    }
    return [...new Set(out)];
  }, sel);
  expect(bad, `clipped elements ${where}: ${JSON.stringify(bad.slice(0, 6))}`).toEqual([]);
}

/** Review-4 #2: an open panel/overlay must be fully OPAQUE and the hidden view must not
 *  show through or be hit-testable underneath it. `overlaySel` = the open panel (e.g.
 *  `.eq-overlay`); `hiddenSel` = a view that must be invisible under it (e.g. `.shell`).
 *  Checks: the hidden view's computed visibility is `hidden`; sampling a grid of points
 *  inside the overlay, `elementFromPoint` never returns an element of the hidden view; and
 *  the overlay's own background colour is alpha 1. */
export async function noGhostUnderPanel(page: Page, overlaySel: string, hiddenSel: string, where = ""): Promise<void> {
  const r = await page.evaluate(({ overlaySel, hiddenSel }) => {
    const ov = document.querySelector(overlaySel) as HTMLElement | null;
    const hidden = document.querySelector(hiddenSel) as HTMLElement | null;
    if (!ov) return { err: `overlay ${overlaySel} not found` };
    const out: string[] = [];
    // (1) the hidden view is actually visibility:hidden (not merely covered).
    if (hidden && getComputedStyle(hidden).visibility !== "hidden") out.push(`${hiddenSel} is not visibility:hidden under the panel`);
    // (2) overlay background alpha must be 1 (opaque).
    const bg = getComputedStyle(ov).backgroundColor;
    const m = bg.match(/rgba?\(([^)]+)\)/);
    if (m) { const parts = m[1].split(",").map((s) => parseFloat(s)); const a = parts.length >= 4 ? parts[3] : 1; if (a < 0.999) out.push(`overlay background alpha ${a} < 1 (${bg})`); }
    // (3) no hidden-view element is the top element at any sampled point inside the overlay.
    const b = ov.getBoundingClientRect();
    for (let gx = 1; gx <= 6; gx++) for (let gy = 1; gy <= 6; gy++) {
      const x = b.left + (b.width * gx) / 7, y = b.top + (b.height * gy) / 7;
      const hit = document.elementFromPoint(x, y);
      if (hidden && hit && (hidden === hit || hidden.contains(hit))) { out.push(`hidden view hit-testable at (${Math.round(x)},${Math.round(y)})`); }
    }
    return { out };
  }, { overlaySel, hiddenSel });
  if ("err" in r) throw new Error(r.err as string);
  expect([...new Set((r as { out: string[] }).out)], `ghost/transparency under panel ${where}`).toEqual([]);
}

/** Review-4 #3: a set of controls (e.g. the EQ Graphic/Parametric tabs) must ALWAYS be
 *  present and at a real size — never collapsed to a rule or hidden. */
export async function controlsPresent(page: Page, sel: string, expectCount: number, minPx: number, where = ""): Promise<void> {
  const r = await page.evaluate(({ sel, minPx }) => {
    const els = [...document.querySelectorAll(sel)];
    const sized = els.filter((e) => { const b = e.getBoundingClientRect(); const cs = getComputedStyle(e); return b.width >= minPx && b.height >= minPx && cs.visibility !== "hidden" && cs.display !== "none"; });
    return { total: els.length, sized: sized.length };
  }, { sel, minPx });
  expect(r.sized, `${sel} present at ≥${minPx}px ${where} (found ${r.total}, sized ${r.sized})`).toBeGreaterThanOrEqual(expectCount);
}

export async function noViewportOverflow(page: Page, where = ""): Promise<void> {
  const r = await page.evaluate(() => {
    const el = document.scrollingElement || document.documentElement;
    return { sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight };
  });
  // Horizontal is STRICT: a sideways scrollbar / content wider than the window is always a
  // bug (R2/R3). Vertical allows a small slack: a single-column view scrolls by design (R13),
  // and CSS `zoom` rounds the frame's logical height a few px under a fractional scale, so the
  // frame bottom can sit a hair past the window — cosmetic, the content stays reachable. The
  // REAL review-6 symptom (the view scaled so big its header/controls are clipped at the TOP)
  // is a gross vertical overflow AND is caught precisely by `titleControlsHittable` / the EQ
  // header-reachable check, so this slack never hides it.
  expect(r.sw, `horizontal overflow ${where} (scrollWidth ${r.sw} > clientWidth ${r.cw})`).toBeLessThanOrEqual(r.cw + 1);
  expect(r.sh, `gross vertical overflow ${where} (scrollHeight ${r.sh} > clientHeight ${r.ch})`).toBeLessThanOrEqual(r.ch + 40);
}

/** The title bar and EVERY window control (settings, pin, minimize, maximize, close) are
 *  fully inside the viewport AND hit-testable (R19/R21): scaling must never push a control
 *  off-screen or under another element. `elementFromPoint` at the control's centre must
 *  return the control (or a descendant of it). */
export async function titleControlsHittable(page: Page, where = ""): Promise<void> {
  const bad = await page.evaluate(() => {
    const out: string[] = [];
    const W = window.innerWidth, H = window.innerHeight;
    const targets = [".titlebar", ".titlebar .filebtn", ...[...document.querySelectorAll(".titlebar .winbtns .wb")].map((_, i) => `.titlebar .winbtns .wb:nth-child(${i + 1})`)];
    for (const sel of targets) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const name = (el.getAttribute("aria-label") || el.getAttribute("title") || el.className || sel).toString().slice(0, 24);
      if (r.top < -1 || r.left < -1 || r.right > W + 1 || r.bottom > H + 1) {
        out.push(`${name}: outside viewport (top ${Math.round(r.top)}, right ${Math.round(r.right)}/${W}, bottom ${Math.round(r.bottom)}/${H})`);
        continue;
      }
      // The title bar itself (a big drag region) only needs to be in-viewport; its buttons
      // must also be hit-testable at their centre.
      if (sel === ".titlebar") continue;
      const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) {
        out.push(`${name}: not hit-testable at centre (got ${(hit?.className || hit?.tagName || "null").toString().slice(0, 20)})`);
      }
    }
    return out;
  });
  expect(bad, `title bar / window controls off-screen or not clickable ${where}: ${JSON.stringify(bad)}`).toEqual([]);
}

/** No big EMPTY horizontal band between two adjacent columns (e.g. the deck column and the
 *  playlist card) on a wide window (controller review-6). Looks at the region between the
 *  left column's right content edge and the right column's left edge, treats any control
 *  that sits in that region (the drawer toggle) as content, and fails if the largest truly
 *  EMPTY sub-span exceeds `maxLogicalPx` (measured in design/logical px, i.e. divided by the
 *  root zoom, so a scaled-up window is judged by the same yardstick as the design size). */
export async function noWideColumnGap(page: Page, leftSel: string, rightSel: string, maxLogicalPx = 48): Promise<void> {
  const g = await page.evaluate(({ leftSel, rightSel }) => {
    const left = document.querySelector(leftSel), right = document.querySelector(rightSel);
    if (!left || !right) return null;
    const rootZoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    // Right-most visible content edge inside the left column.
    let rightEdge = -Infinity, widest = "";
    for (const d of left.querySelectorAll("*")) {
      const dr = d.getBoundingClientRect();
      if (dr.width < 8 || dr.height < 8) continue;
      const cs = getComputedStyle(d);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      if (dr.right > rightEdge) { rightEdge = dr.right; widest = (d.className && typeof d.className === "string" ? d.className : d.tagName); }
    }
    if (rightEdge === -Infinity) return null;
    const cardLeft = right.getBoundingClientRect().left;
    // Occupied x-spans of controls between the two columns (e.g. the `.drawer` toggle).
    const shell = left.parentElement!;
    const occ: Array<[number, number]> = [];
    for (const d of shell.children) {
      if (d === left || d === right || d.contains(left) || d.contains(right)) continue;
      const dr = d.getBoundingClientRect();
      if (dr.width < 2 || dr.height < 2) continue;
      if (dr.left >= rightEdge - 1 && dr.right <= cardLeft + 1) occ.push([dr.left, dr.right]);
    }
    occ.sort((a, b) => a[0] - b[0]);
    // Largest empty sub-span in [rightEdge, cardLeft] once the occupied spans are removed.
    let cursor = rightEdge, empty = 0;
    for (const [l, r] of occ) { empty = Math.max(empty, l - cursor); cursor = Math.max(cursor, r); }
    empty = Math.max(empty, cardLeft - cursor);
    return { emptyLogical: empty / rootZoom, rightEdge: Math.round(rightEdge), widest, cardLeft: Math.round(cardLeft), occ: occ.length, rootZoom };
  }, { leftSel, rightSel });
  if (!g) return; // a column is absent (e.g. single-column layout)
  expect(Math.round(g.emptyLogical), `empty band ${leftSel}→${rightSel} ${Math.round(g.emptyLogical)}px logical (>${maxLogicalPx}); content-right=${g.rightEdge}(${g.widest}) cardLeft=${g.cardLeft} controls=${g.occ}`).toBeLessThanOrEqual(maxLogicalPx);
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

/** No text container is squeezed so narrow that a word breaks ACROSS lines (the
 *  "0 1 C ò L ả" one-character-per-line pathology at high zoom — controller review-7). For
 *  each matching text element, the number of rendered lines must not exceed (word count + 1);
 *  a per-character break blows the line count far past that. Zoom-independent (counts line
 *  boxes via Range rects, not height/line-height). */
export async function noBrokenWords(page: Page, sel: string): Promise<void> {
  const bad = await page.evaluate((sel) => {
    const out: string[] = [];
    for (const el of document.querySelectorAll(sel)) {
      const text = (el.textContent ?? "").trim();
      if (text.length < 2) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const range = document.createRange();
      range.selectNodeContents(el);
      const tops = new Set<number>();
      for (const r of range.getClientRects()) if (r.height > 0 && r.width > 0) tops.add(Math.round(r.top));
      const lines = tops.size || 1;
      const words = text.split(/\s+/).filter(Boolean).length;
      if (lines > words + 1) out.push(`${text.slice(0, 20)}… ${lines} lines / ${words} words`);
    }
    return out;
  }, sel);
  expect(bad, `text broken across lines (per-char wrap): ${JSON.stringify(bad.slice(0, 6))}`).toEqual([]);
}

/** The playlist card is at least `minLogicalPx` wide (measured in design/logical px, i.e.
 *  divided by the root zoom) — it must never collapse to a sliver. In the single-column
 *  layout the card is full width, which trivially passes. Controller review-7. */
export async function cardWidthAtLeast(page: Page, sel: string, minLogicalPx = 300): Promise<void> {
  const m = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    // A COLLAPSED card (drawer closed: visibility:hidden, slid out, ~0 width) is not a
    // sliver — the user chose to hide it. Skip it; the open card is what must stay wide.
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") return null;
    const w = el.getBoundingClientRect().width;
    if (w < 2) return null;
    const rootZoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    return { card: w / rootZoom, viewport: window.innerWidth / rootZoom };
  }, sel);
  if (!m) return; // card absent / collapsed
  // Pass if the card meets the two-column minimum, OR it is effectively FULL WIDTH (the
  // single-column layout, where the card spans the window minus a shared margin) — a tiny
  // window can't make the card wider than itself, and that is not a sliver.
  const fullWidth = m.card >= m.viewport - 72;
  expect(m.card >= minLogicalPx || fullWidth, `${sel} width ${Math.round(m.card)}px logical (< ${minLogicalPx}, viewport ${Math.round(m.viewport)})`).toBe(true);
}

/** A title/heading element spans at most `maxLines` lines (default 2). Counts the actual
 *  rendered text lines via Range client rects (distinct line tops), which is independent of
 *  CSS `zoom` — unlike height/line-height, where the rect height is visual (zoomed) but the
 *  computed line-height is logical, which over-counts lines under the scale-to-fit zoom. */
export async function atMostLines(page: Page, selector: string, maxLines = 2): Promise<void> {
  const lines = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el || (el.textContent ?? "").trim().length === 0) return 0;
    // Only count VISIBLE line boxes: a `-webkit-line-clamp: 2` title with overflow:hidden
    // shows 2 lines + ellipsis even if the content would wrap to 3 — the clipped lines sit
    // below the element's (clamped) bounding box, so exclude any line whose top is at/below it.
    const er = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const tops = new Set<number>();
    for (const r of range.getClientRects()) {
      if (r.height <= 0 || r.width <= 0) continue;
      if (r.top >= er.bottom - 1) continue; // clipped by the clamp / overflow:hidden
      tops.add(Math.round(r.top));
    }
    return tops.size || 1;
  }, selector);
  expect(lines, `${selector} spans ${lines} visible lines (> ${maxLines})`).toBeLessThanOrEqual(maxLines);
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
    // ux-005 #1: the whole app is uniformly scaled, so judge the DESIGN (logical) hit
    // target — divide the measured size by the stage scale. The design uses ≥24px targets;
    // at a small window everything (incl. the pointer's reach) shrinks together.
    const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    return [...document.querySelectorAll(sel)]
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ r }) => !(r.width === 0 && r.height === 0) && (r.width / scale < minPx - 0.5 || r.height / scale < minPx - 0.5))
      .map(({ e, r }) => `${(e.className && typeof e.className === "string" ? e.className : e.tagName)} ${Math.round(r.width / scale)}×${Math.round(r.height / scale)} logical`);
  }, { sel, minPx });
  expect(small, `hit targets below ${minPx}px (logical): ${JSON.stringify(small.slice(0, 8))}`).toEqual([]);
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

/** fix-ux-003 B1: the playlist drawer pull-tab (`.drawer`) must be FULLY inside the app
 *  frame — never clipped in half by the window border (overflow:hidden). When the card is
 *  collapsed the tab used to strand against the window's right edge and get cut. Requires a
 *  small clearance from both the viewport edge and the frame's inner edge. No-op if the
 *  drawer is not rendered (feature panels / single-column narrow). */
export async function drawerInsideWindow(page: Page, where = ""): Promise<void> {
  const sample = () => page.evaluate(() => {
    const d = document.querySelector(".drawer") as HTMLElement | null;
    if (!d) return null;
    const cs = getComputedStyle(d);
    if (cs.display === "none" || cs.visibility === "hidden") return null;
    const r = d.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;
    const W = window.innerWidth, H = window.innerHeight;
    const frame = document.querySelector(".appframe")?.getBoundingClientRect();
    const out: string[] = [];
    if (r.left < 0 || r.right > W + 0.5 || r.top < 0 || r.bottom > H + 0.5)
      out.push(`drawer outside viewport (left ${Math.round(r.left)}, right ${Math.round(r.right)}/${W})`);
    if (frame && (r.right > frame.right - 0.5 || r.left < frame.left - 0.5))
      out.push(`drawer clipped by frame (right ${Math.round(r.right)} vs frame ${Math.round(frame.right)})`);
    // The tab must be hit-testable at its centre (not covered by the frame edge / rail),
    // unless a transient menu/dropdown popover is intentionally open over the stage.
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    if (hit && d !== hit && !d.contains(hit) && !hit.contains(d) && !hit.closest(".popover, .dd-list"))
      out.push(`drawer not hit-testable (got ${(hit.className || hit.tagName).toString().slice(0, 16)})`);
    return out.length ? out : null;
  });
  // The playlist card slides via a `transform .22s` transition when the drawer toggles,
  // the window resizes, or the menu style changes (the M3 rail shifts the shell padding).
  // A per-step sample can land mid-slide and momentarily see the card over the drawer —
  // a transient, not a stuck state. Re-sample once after the transition settles and
  // assert the SETTLED reading, so a genuinely covered drawer still fails. (Pre-existing
  // monkey flake found in ux-004; see docs/FIX-LOG.md.)
  let bad = await sample();
  if (bad) { await page.waitForTimeout(320); bad = await sample(); }
  expect(bad, `drawer handle not fully inside the window ${where}`).toBeNull();
}

/** fix-ux-003 B2: no deck/card content is statically covered by the M3 SIDE RAIL. The
 *  reported bug: at a narrow width the playlist card slid UNDER the rail and its left side
 *  was clipped ("pped", "othing playing", "fault Playlist"). The rail is a fixed left
 *  overlay, so any shell content overlapping it is permanently hidden (unlike the M2
 *  bottom dock, under which a scrolling list legitimately passes — padding keeps every
 *  row reachable, checked by noDockOverlap). Samples the shell's visible text/controls. */
export async function notCoveredByMenu(page: Page, where = ""): Promise<void> {
  const bad = await page.evaluate(() => {
    // The fixed feature menus that float over content: the M3 side rail (left) and the
    // M2 bottom dock (its inner bar). Both must never overlap real content — in the
    // main shell AND in the full-frame panels (EQ overlay, feature panels), which is
    // where ux-004 A2 lived (B2/R24 only fixed the shell). The menu-style class now also
    // lives on `.appframe`, so the EQ overlay clears the rail/dock.
    const visible = (m: Element | null): m is HTMLElement => {
      if (!m) return false;
      const cs = getComputedStyle(m);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      const r = m.getBoundingClientRect();
      return r.width >= 1 && r.height >= 1;
    };
    const rail = document.querySelector(".featmenu-m3");
    const dock = document.querySelector(".featmenu-m2 .featmenu-inner");
    const narrow = document.querySelector(".appframe")?.classList.contains("narrow");
    // Full-frame overlay / feature-panel content must ALWAYS clear the rail/dock (A2).
    const panelSels = [
      ".eq-overlay .deck-svg", ".eq-overlay .vu-panel", ".eq-overlay .np-card",
      ".eq-overlay .eq-panel", ".eq-overlay .eq-kicker", ".eq-overlay .eq-title",
      ".featpanel-title", ".featpanel-head", ".set-body", ".set-applybar",
    ];
    // Shell (playlist) content: must clear the M3 rail (horizontal, no scroll-under).
    // Under the M2 dock it legitimately scrolls in the narrow single column — that case
    // is `dockClearance`'s job, so the dock is NOT checked against shell content.
    const shellSels = [".card .title", ".card .kicker", ".list .t", ".plhead", ".np-title", ".np-kicker"];
    const out: string[] = [];
    // A row scrolled out of the list's `overflow:auto` viewport still has a rect but is not
    // visible — exclude it so a long 500+ row list does not false-positive (review-2 #5).
    const onScreen = (el: Element) => {
      const r = el.getBoundingClientRect();
      for (let p = el.parentElement; p; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (/(auto|scroll|hidden|clip)/.test(cs.overflowY)) {
          const pr = p.getBoundingClientRect();
          if (r.bottom <= pr.top + 1 || r.top >= pr.bottom - 1) return false;
        }
      }
      return true;
    };
    const check = (menu: HTMLElement, sels: string[], tag: string) => {
      const mr = menu.getBoundingClientRect();
      for (const sel of sels) {
        for (const el of document.querySelectorAll(sel)) {
          const cs = getComputedStyle(el);
          if (cs.visibility === "hidden" || cs.display === "none") continue;
          const r = el.getBoundingClientRect();
          if (r.width < 4 || r.height < 4 || !onScreen(el)) continue;
          const ix = Math.min(r.right, mr.right) - Math.max(r.left, mr.left);
          const iy = Math.min(r.bottom, mr.bottom) - Math.max(r.top, mr.top);
          if (ix > 2 && iy > 2) out.push(`${sel} under the ${tag} (overlap ${Math.round(ix)}×${Math.round(iy)})`);
        }
      }
    };
    if (visible(rail)) check(rail, [...shellSels, ...panelSels], "M3 rail");
    // The dock only reserves vertical space in the NON-narrow layouts; in the narrow
    // single column, content scrolls under it (dockClearance). The EQ overlay is absolute
    // (not in the scroll), so its content must clear the dock at every width.
    if (visible(dock)) {
      check(dock, panelSels.filter((s) => s.startsWith(".eq-overlay")), "M2 dock");
      if (!narrow) check(dock, panelSels.filter((s) => !s.startsWith(".eq-overlay")), "M2 dock");
    }
    return out.length ? [...new Set(out)] : null;
  });
  expect(bad, `content covered by the feature menu ${where}`).toBeNull();
}

/** ux-004 A3: the Settings footer (Apply bar) is ALWAYS fully visible — never clipped by
 *  the panel's bottom edge, at any size / zoom. The body scrolls under the sticky bar. */
export async function footerFullyVisible(page: Page, where = ""): Promise<void> {
  const bad = await page.evaluate(() => {
    const bar = document.querySelector(".set-applybar") as HTMLElement | null;
    if (!bar) return null; // Settings not open
    const apply = bar.querySelector(".primary") as HTMLElement | null;
    const r = (apply ?? bar).getBoundingClientRect();
    const vh = window.innerHeight;
    if (r.top < -0.5) return `footer top above viewport (${Math.round(r.top)})`;
    if (r.bottom > vh + 0.5) return `footer bottom ${Math.round(r.bottom)} below viewport ${vh}`;
    // Fully visible = not clipped by its own panel either.
    const panel = bar.closest(".set-panel") as HTMLElement | null;
    if (panel) {
      const pr = panel.getBoundingClientRect();
      if (r.bottom > pr.bottom + 0.5) return `footer bottom ${Math.round(r.bottom)} below panel ${Math.round(pr.bottom)}`;
    }
    return null;
  });
  expect(bad, `Settings footer clipped ${where}`).toBeNull();
}

/** ux-004 A4: the lit (active) menu item reflects what is actually shown — in playlist
 *  mode the Playlists item is active only while the card is open, never while collapsed. */
export async function menuActiveMatchesShown(page: Page, where = ""): Promise<void> {
  const bad = await page.evaluate(() => {
    const cardOpen = !!document.querySelector(".shell.open") && !document.querySelector(".shell.feature");
    const pl = Array.from(document.querySelectorAll(".featmenu-btn")).find(
      (b) => (b.getAttribute("title") ?? "").startsWith("Playlists"),
    ) as HTMLElement | null;
    if (!pl) return null;
    const active = pl.getAttribute("aria-pressed") === "true";
    const cardShown = !!document.querySelector("#sidebar.card") &&
      getComputedStyle(document.querySelector("#sidebar.card")!).visibility !== "hidden";
    // If a feature panel is open, Playlists is correctly inactive — only check playlist mode.
    if (document.querySelector(".shell.feature")) return null;
    if (active !== cardShown) return `Playlists active=${active} but card shown=${cardShown} (cardOpen=${cardOpen})`;
    return null;
  });
  expect(bad, `active menu item does not match what is shown ${where}`).toBeNull();
}

/** fix-ux-003 B2 (M2 dock): the single-column list must be able to scroll so EVERY row
 *  clears the fixed bottom dock — i.e. there is enough bottom padding that scrolling to
 *  the end lifts the last row above the dock (no row is permanently hidden under it). */
export async function dockClearance(page: Page, where = ""): Promise<void> {
  const bad = await page.evaluate(() => {
    const dock = document.querySelector(".featmenu-m2") as HTMLElement | null;
    if (!dock) return null;
    // Only the NARROW single-column layout scrolls the list inside `.shell` (where a row
    // could pass under the fixed bottom dock). In the two-column layout the list scrolls
    // inside the card and `.shell.menu-m2`'s padding-bottom reserves the dock's space, so
    // this check does not apply there.
    const appframe = document.querySelector(".appframe");
    if (!appframe || !appframe.classList.contains("narrow")) return null;
    const dr = dock.getBoundingClientRect();
    const shell = document.querySelector(".shell") as HTMLElement | null;
    if (!shell) return null;
    shell.scrollTop = shell.scrollHeight; // scroll to the end
    const rows = document.querySelectorAll(".list > li");
    if (!rows.length) return null;
    const last = rows[rows.length - 1].getBoundingClientRect();
    return last.bottom > dr.top + 2 ? `last row (bottom ${Math.round(last.bottom)}) does not clear the dock (top ${Math.round(dr.top)})` : null;
  });
  expect(bad, `dock hides the end of the list ${where}`).toBeNull();
}

/** fix-ux-003 B6: the selected playlist's "Title · N" count in the picker equals the
 *  number of rows shown in the list — they must never disagree (count said "· 0" while a
 *  row was listed). No-op when the playlist panel is not shown (a feature panel is open). */
export async function countsMatchRows(page: Page, where = ""): Promise<void> {
  const r = await page.evaluate(() => {
    const dd = document.querySelector(".plhead .dd .dd-btn .dd-val, .plhead .dd .dd-btn");
    if (!dd) return null; // not on the playlist panel
    const txt = (dd.textContent ?? "").trim();
    const m = txt.match(/·\s*(\d+)\s*$/);
    if (!m) return null;
    const count = parseInt(m[1], 10);
    const rows = document.querySelectorAll(".list > li").length;
    const emptyState = !!document.querySelector(".empty");
    return { count, rows, emptyState, txt };
  });
  if (!r) return;
  // When the list is empty the panel shows the rich empty state (0 rows) — count must be 0.
  const rows = r.emptyState ? 0 : r.rows;
  expect(r.count, `picker count "${r.txt}" (${r.count}) ≠ rows (${rows}) ${where}`).toBe(rows);
}

/** fix-ux-003 B5: no toast / status text ever shows a raw OS / Rust / endpoint-id error.
 *  The user must never see "os error 5", "i/o error", a WASAPI endpoint id, etc. */
export async function noRawError(page: Page, where = ""): Promise<void> {
  const bad = await page.evaluate(() => {
    const RAW = [/os error\s*\d+/i, /\bi\/o error/i, /\{0\.0\.0\./, /endpoint with id/i, /\(os error/i, /panicked/i, /unwrap\(\)/i];
    const out: string[] = [];
    for (const el of document.querySelectorAll(".toast, .status")) {
      const t = (el.textContent ?? "").trim();
      if (!t) continue;
      for (const re of RAW) if (re.test(t)) { out.push(`${t.slice(0, 60)}`); break; }
    }
    return out.length ? [...new Set(out)] : null;
  });
  expect(bad, `raw error text shown to the user ${where}`).toBeNull();
}

/** No uncaught console error was logged. Pass the array a spec collects via
 *  page.on("console"/"pageerror"). Keeps the journey honest about silent crashes. */
export function noConsoleErrors(errors: string[], where = ""): void {
  expect(errors, `console errors ${where}: ${JSON.stringify(errors.slice(0, 6))}`).toEqual([]);
}

/** ux-005 #1 — the anchor elements' LOGICAL boxes (rect / --ui-scale) RELATIVE to the
 *  stage's top-left, plus the stage's margins in the window. On the fixed-canvas model
 *  these are IDENTICAL across every window size/zoom for a given composition, so a spec
 *  collects them across the matrix and asserts they don't move (±2 logical px). Returns
 *  null if the stage isn't present (e.g. outside the app). */
export async function anchorBoxesLogical(page: Page): Promise<Record<string, { x: number; y: number; w: number; h: number }> & { __margins?: { left: number; right: number; top: number; bottom: number } } | null> {
  return page.evaluate(() => {
    const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    const stage = document.querySelector(".stage") as HTMLElement | null;
    if (!stage) return null;
    const sr = stage.getBoundingClientRect();
    const box = (sel: string) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return null;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return null;
      return { x: (r.left - sr.left) / scale, y: (r.top - sr.top) / scale, w: r.width / scale, h: r.height / scale };
    };
    const anchors: Record<string, string> = {
      titlebar: ".titlebar",
      vu: ".deck .vu-panel",
      deck: ".deck .deck-svg",
      np: ".deck .np-card",
      card: "#sidebar.card",
      panel: ".rightpanel .featpanel, .rightpanel > *",
      handle: ".drawer",
      menu: ".featmenu-m1, .featmenu-m2 .featmenu-inner, .featmenu-m3 .featmenu-inner",
    };
    const out: Record<string, { x: number; y: number; w: number; h: number }> & { __margins?: { left: number; right: number; top: number; bottom: number } } = {};
    for (const [k, sel] of Object.entries(anchors)) { const b = box(sel); if (b) out[k] = b; }
    out.__margins = { left: sr.left, right: window.innerWidth - sr.right, top: sr.top, bottom: window.innerHeight - sr.bottom };
    return out;
  });
}

/** ux-005 #1 — assert a set of logical anchor boxes collected across sizes/zooms are
 *  identical within ±tol logical px (the relative geometry is invariant), and the stage's
 *  left/right margins are equal within ±tol (centred). `samples` is a list of
 *  `{where, boxes}` from `anchorBoxesLogical`. */
export function expectStableAnchors(samples: { where: string; boxes: Awaited<ReturnType<typeof anchorBoxesLogical>> }[], tol = 2): void {
  const valid = samples.filter((s) => s.boxes);
  expect(valid.length, "no anchor samples collected").toBeGreaterThan(1);
  const keys = Object.keys(valid[0].boxes!).filter((k) => k !== "__margins");
  const ref = valid[0];
  for (const k of keys) {
    const rb = (ref.boxes as Record<string, { x: number; y: number; w: number; h: number }>)[k];
    if (!rb) continue;
    for (const s of valid.slice(1)) {
      const b = (s.boxes as Record<string, { x: number; y: number; w: number; h: number }>)[k];
      if (!b) continue; // anchor absent in this composition (e.g. collapsed card) — skip
      for (const f of ["x", "y", "w", "h"] as const) {
        const d = Math.abs(b[f] - rb[f]);
        expect(d, `anchor "${k}".${f} moved ${d.toFixed(1)} logical px between ${ref.where} and ${s.where} (${rb[f].toFixed(1)} → ${b[f].toFixed(1)})`).toBeLessThanOrEqual(tol);
      }
    }
  }
  // Even margins: left ≈ right (centred) in each sample.
  for (const s of valid) {
    const m = s.boxes!.__margins!;
    expect(Math.abs(m.left - m.right), `stage not centred at ${s.where} (left ${Math.round(m.left)} vs right ${Math.round(m.right)})`).toBeLessThanOrEqual(tol + 1);
  }
}

/** review-1 #1 — one FAST in-page snapshot of a frame for the proportional matrix: the
 *  anchor boxes in LOGICAL px relative to the stage (for cross-state stability), the stage's
 *  left/right margins, and a list of per-state violations (anchors overlapping, clipped by the
 *  stage/window, the drawer handle detached from its card, or shell/panel content under the
 *  M2 dock / M3 rail). One round-trip per state keeps the big matrix cheap. */
export type Frame = {
  scale: number;
  anchors: Record<string, { x: number; y: number; w: number; h: number }>;
  // The deck's LOGICAL box relative to the stage top-left — used to prove the deck stays at
  // the SAME position when you switch screens (main / collapsed / each panel), review-2 #3.
  deckInStage: { x: number; y: number; w: number; h: number } | null;
  margins: { left: number; right: number };
  viol: string[];
};

export async function frameSnapshot(page: Page): Promise<Frame | null> {
  return page.evaluate(() => {
    const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    const stage = document.querySelector(".stage") as HTMLElement | null;
    if (!stage) return null;
    const sr = stage.getBoundingClientRect();
    const W = window.innerWidth, H = window.innerHeight;
    const vis = (el: Element | null): el is HTMLElement => {
      if (!el) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      const r = el.getBoundingClientRect();
      return r.width >= 1 && r.height >= 1;
    };
    // First VISIBLE element matching the selector (the EQ view has a hidden shell deck + a
    // visible eq-deck; pick the visible one).
    const physRect = (sel: string) => { for (const el of document.querySelectorAll(sel)) if (vis(el)) return el.getBoundingClientRect(); return null; };
    // Anchor selectors (the EQ view reuses the shared deck as `.eq-overlay .deck-svg` etc.).
    const ANCH: Record<string, string> = {
      vu: ".stage .vu-panel",
      deck: ".stage .deck-svg",
      np: ".stage .np-card",
      card: "#sidebar.card",
      panel: ".rightpanel .featpanel, .rightpanel > *, .eq-overlay > .eq-panel",
      handle: ".drawer",
      menu: ".featmenu-m2 .featmenu-inner, .featmenu-m3 .featmenu-inner", // M1 is window-level, not an anchor
    };
    const phys: Record<string, DOMRect> = {};
    for (const [k, sel] of Object.entries(ANCH)) { const r = physRect(sel); if (r) phys[k] = r; }
    // Measure each anchor's LOGICAL box RELATIVE to a reference anchor's top-left (the deck,
    // else the VU, else the stage). This is "positions relative to the other elements" (the
    // controller's wording) and cancels the deck column's centring offset, which rounds
    // differently per scale under `zoom` — so the relative geometry is exact across states.
    const refR = phys.deck ?? phys.vu ?? sr;
    const anchors: Record<string, { x: number; y: number; w: number; h: number }> = {};
    for (const [k, r] of Object.entries(phys)) {
      anchors[k] = { x: (r.left - refR.left) / scale, y: (r.top - refR.top) / scale, w: r.width / scale, h: r.height / scale };
    }
    const viol: string[] = [];
    // 1. no two anchors overlap (physical).
    const keys = Object.keys(phys);
    for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) {
      const a = phys[keys[i]], b = phys[keys[j]];
      const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (ix > 2 && iy > 2) viol.push(`${keys[i]} overlaps ${keys[j]}`);
    }
    // 2. every anchor fully inside the stage (overflow:hidden would clip it) AND the window.
    for (const [k, r] of Object.entries(phys)) {
      if (r.top < sr.top - 2 || r.bottom > sr.bottom + 2 || r.left < sr.left - 2 || r.right > sr.right + 2) viol.push(`${k} clipped by the stage`);
      if (r.top < -2 || r.bottom > H + 2 || r.left < -2 || r.right > W + 2) viol.push(`${k} past the window`);
    }
    // 3. drawer handle attached to its card (gap ≤ 4 logical) when both are present.
    if (phys.handle && phys.card) {
      const gap = (phys.card.left - phys.handle.right) / scale;
      if (gap > 4 || gap < -8) viol.push(`drawer handle gap ${Math.round(gap)} logical (> 4)`);
    }
    // 4. no shell/panel content under the fixed M2 dock / M3 rail.
    const rail = document.querySelector(".featmenu-m3");
    const dock = document.querySelector(".featmenu-m2 .featmenu-inner");
    const contentSels = [".card .title", ".card .kicker", ".list .t", ".plhead", ".np-title", ".np-kicker",
      ".eq-overlay .deck-svg", ".eq-overlay .vu-panel", ".eq-overlay .np-card", ".eq-panel", ".featpanel-title", ".featpanel-head", ".set-body"];
    // An element is "on screen" only if it intersects EVERY scroll/clip ancestor's box —
    // a playlist row scrolled below the list's `overflow:auto` viewport still has a
    // getBoundingClientRect (far down the page) but is NOT visible, so it must not count as
    // "under the dock" (a long 500+ row list would otherwise false-positive — review-2 #5).
    const onScreen = (el: Element) => {
      const r = el.getBoundingClientRect();
      for (let p = el.parentElement; p; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (/(auto|scroll|hidden|clip)/.test(cs.overflowY)) {
          const pr = p.getBoundingClientRect();
          if (r.bottom <= pr.top + 1 || r.top >= pr.bottom - 1) return false;
        }
      }
      return true;
    };
    const under = (menu: Element | null, tag: string) => {
      if (!vis(menu)) return;
      const mr = menu.getBoundingClientRect();
      for (const sel of contentSels) for (const el of document.querySelectorAll(sel)) {
        if (!vis(el) || !onScreen(el)) continue;
        const r = el.getBoundingClientRect();
        const ix = Math.min(r.right, mr.right) - Math.max(r.left, mr.left);
        const iy = Math.min(r.bottom, mr.bottom) - Math.max(r.top, mr.top);
        if (ix > 2 && iy > 2) viol.push(`${sel} under the ${tag}`);
      }
    };
    under(rail, "M3 rail");
    under(dock, "M2 dock");
    const deckInStage = phys.deck ? { x: (phys.deck.left - sr.left) / scale, y: (phys.deck.top - sr.top) / scale, w: phys.deck.width / scale, h: phys.deck.height / scale } : null;
    return { scale, anchors, deckInStage, margins: { left: sr.left, right: W - sr.right }, viol: [...new Set(viol)] };
  });
}

/** review-2 #3 — the deck stays at the SAME position (relative to the stage) when you switch
 *  screens: main, collapsed, and every panel (EQ/Settings/Quality/Library). `frames` are one
 *  snapshot per screen at a fixed size/zoom/menu. Each must also have NO violations (so a panel
 *  never covers the deck, the handle is attached when present). ±tol logical px. */
export function expectDeckStableAcrossScreens(frames: { where: string; frame: Frame | null }[], tol = 2): void {
  const valid = frames.filter((f) => f.frame && f.frame.deckInStage) as { where: string; frame: Frame }[];
  expect(valid.length, "no deck frames collected").toBeGreaterThan(1);
  for (const f of valid) expect(f.frame.viol, `layout violation at ${f.where}`).toEqual([]);
  const ref = valid[0];
  for (const s of valid.slice(1)) {
    for (const f of ["x", "y", "w", "h"] as const) {
      const d = Math.abs(s.frame.deckInStage![f] - ref.frame.deckInStage![f]);
      const lim = f === "h" ? tol + 5 : tol;
      expect(d, `deck "${f}" moved ${d.toFixed(1)} logical px between ${ref.where} and ${s.where} (switching screens should NOT move the deck)`).toBeLessThanOrEqual(lim);
    }
  }
}

/** review-1 #1 — per-state proportional check for the T2 random walk: the current frame has
 *  NO violations (anchors overlapping / clipped / under the menu, detached handle) and the
 *  stage is centred (even margins). Re-samples once after a short settle so a reading that
 *  lands mid-transition (the card slides on a `.22s` transform) is not a false failure. */
export async function frameOk(page: Page, where = "", tol = 2): Promise<void> {
  let f = await frameSnapshot(page);
  const bad = (fr: Frame | null) => !fr ? [] : [...fr.viol, ...(Math.abs(fr.margins.left - fr.margins.right) > tol + 1 ? [`stage not centred (L ${Math.round(fr.margins.left)} vs R ${Math.round(fr.margins.right)})`] : [])];
  if (bad(f).length) { await page.waitForTimeout(300); f = await frameSnapshot(page); }
  expect(bad(f), `proportional layout violation ${where}`).toEqual([]);
}

/** Assert a collected set of Frames: each has no per-state violations, the normalised anchor
 *  boxes are identical across all states (±tol logical px), and margins are even (±tol). */
export function expectFramesStable(frames: { where: string; frame: Frame | null }[], tol = 2): void {
  const valid = frames.filter((f) => f.frame) as { where: string; frame: Frame }[];
  expect(valid.length, "no frames collected").toBeGreaterThan(1);
  for (const f of valid) {
    expect(f.frame.viol, `layout violation at ${f.where}`).toEqual([]);
    expect(Math.abs(f.frame.margins.left - f.frame.margins.right), `stage not centred at ${f.where} (L ${Math.round(f.frame.margins.left)} vs R ${Math.round(f.frame.margins.right)})`).toBeLessThanOrEqual(tol + 1);
  }
  const ref = valid[0];
  const keys = Object.keys(ref.frame.anchors);
  // ux-006 review-1 — the composition is FIXED (no elastic panel), so EVERY anchor's
  // normalised rect is invariant across the two fit scales (fixed + small-work-area).
  for (const k of keys) {
    const rb = ref.frame.anchors[k];
    for (const s of valid.slice(1)) {
      const b = s.frame.anchors[k];
      if (!b) continue; // anchor absent in this composition (e.g. collapsed card) — skip
      for (const f of ["x", "y", "w", "h"] as const) {
        const d = Math.abs(b[f] - rb[f]);
        // Position (x,y) and WIDTH (w) are the layout invariants — strict (±tol). The HEIGHT
        // of a text box (now-playing card, playlist card, panel) is content-driven: the same
        // text can render a few sub-pixels taller/shorter under a different `zoom`, so h gets a
        // looser bound (this is text rendering, not the box moving or reflowing).
        const lim = f === "h" ? tol + 5 : tol;
        expect(d, `anchor "${k}".${f} moved ${d.toFixed(1)} logical px between ${ref.where} and ${s.where} (${rb[f].toFixed(1)} → ${b[f].toFixed(1)})`).toBeLessThanOrEqual(lim);
      }
    }
  }
}

/** ux-005 #2 — the deck + VU DOMINATE the left column: (VU + deck) height is at least
 *  `minRatio` of the left-column content stack (VU + deck + now-playing). */
export async function deckVuDominates(page: Page, minRatio = 0.68, where = ""): Promise<void> {
  const r = await page.evaluate(() => {
    // The deck column is shared (main shell OR the EQ overlay); measure the VISIBLE one.
    const h = (sel: string) => { for (const e of document.querySelectorAll(sel)) { const cs = getComputedStyle(e); if (cs.display !== "none" && cs.visibility !== "hidden") { const b = e.getBoundingClientRect(); if (b.height > 0) return b.height; } } return 0; };
    const vu = h(".vu-panel"), deck = h(".deck-svg"), np = h(".np-card");
    if (!deck || !np) return null;
    const stack = vu + deck + np;
    return stack > 0 ? { ratio: (vu + deck) / stack } : null;
  });
  if (!r) return;
  expect(r.ratio, `deck+VU is ${(r.ratio).toFixed(2)} of the left column ${where} (< ${minRatio})`).toBeGreaterThanOrEqual(minRatio);
}

/** ux-005 #3 — a playlist-row verdict pill must not wrap or add row height: each pill
 *  stays on ONE line and the row's title still clamps to ≤ 2 lines. */
export async function verdictPillNoExtraWrap(page: Page, where = ""): Promise<void> {
  const bad = await page.evaluate(() => {
    const out: string[] = [];
    for (const pill of document.querySelectorAll(".list .row-verdict")) {
      const r = pill.getBoundingClientRect();
      const oneLine = parseFloat(getComputedStyle(pill).fontSize) * 1.9 + 8; // one line + padding
      if (r.height > oneLine) out.push(`pill wrapped (h ${Math.round(r.height)} > ${Math.round(oneLine)})`);
    }
    return out;
  });
  expect(bad, `verdict pill wraps / adds row height ${where}`).toEqual([]);
}

/** ux-006 #1 — an open overlay (menu / dropdown / popover / tooltip) renders ABOVE all
 *  content and fully on screen: every item matching `itemSel` is inside the viewport AND
 *  is the top element at its own centre (`elementFromPoint` returns it or a descendant —
 *  nothing covers it). This is the invariant Hoai's "File menu opens but cannot be seen"
 *  bug broke (the dropdown was clipped by the title bar's `overflow:hidden` and sat under
 *  the scaled stage). Pass the item selector, e.g. `.popover [role=menuitem]`,
 *  `.dd-list [role=option]`. Fails if no items are found (the overlay didn't open). */
export async function overlaysOnTop(page: Page, itemSel: string, where = ""): Promise<void> {
  const r = await page.evaluate((sel) => {
    const out: string[] = [];
    const W = window.innerWidth, H = window.innerHeight;
    const items = [...document.querySelectorAll(sel)].filter((el) => {
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none") return false;
      const b = el.getBoundingClientRect();
      return b.width >= 2 && b.height >= 2;
    });
    for (const el of items) {
      const r = el.getBoundingClientRect();
      const label = ((el.textContent ?? "").trim() || el.className || el.tagName).toString().slice(0, 24);
      if (r.top < -0.5 || r.left < -0.5 || r.right > W + 0.5 || r.bottom > H + 0.5) {
        out.push(`${label}: outside the window (${Math.round(r.top)},${Math.round(r.left)}..${Math.round(r.bottom)},${Math.round(r.right)} / ${W}×${H})`);
        continue;
      }
      const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) {
        out.push(`${label}: covered at its centre (got ${(hit ? (hit.className || hit.tagName) : "null").toString().slice(0, 20)})`);
      }
    }
    return { count: items.length, out: [...new Set(out)] };
  }, itemSel);
  expect(r.count, `overlay has no visible items (${itemSel}) ${where} — did it open?`).toBeGreaterThan(0);
  expect(r.out, `overlay items off-screen or covered ${where}: ${JSON.stringify(r.out.slice(0, 6))}`).toEqual([]);
}

/** ux-006 review-1 (Hoai 2026-12-15 22:01): the window is ONE FIXED SIZE, so there is no
 *  responsive size/zoom matrix any more. This holds just the fixed size and the ONE smaller
 *  "small work area" fallback (the composition shrinks uniformly to fit a small screen). Specs
 *  that used to sweep a big matrix now validate the fixed composition at these two scales. */
export const SIZE_MATRIX = [
  { name: "fixed", width: 948, height: 760 },             // ux-007: the one window size (wraps the composition)
  { name: "small-work-area", width: 820, height: 658 },   // shrunk-to-fit fallback (keeps the 948:760 aspect)
] as const;

/** ux-007 (Hoai 2026-12-15 23:11) — the fixed window WRAPS the composition: each outer side
 *  margin (the cream band between the scaled `.stage` and the window edge) is 10–20 logical px
 *  (target 16) and the two sides are equal within 2 px, for EVERY screen × menu style × the
 *  fixed/shrunk size. These margins are WINDOW-level (not divided by the stage scale) and the
 *  webview reports getBoundingClientRect in CSS = logical px, so the check is DPR-independent.
 *  The ONE exception is the drawer-COLLAPSED deck-focus view: a deck-only canvas can only be
 *  centred or left with a dead slot, so we centre it with symmetric breathing room (R8 allows
 *  breathing room around one focal element) — there only the L≈R equality is required. */
export async function tightSideMargins(page: Page, where = "", collapsed = false): Promise<void> {
  const m = await page.evaluate(() => {
    const stage = document.querySelector(".stage") as HTMLElement | null;
    if (!stage) return null;
    const sr = stage.getBoundingClientRect();
    return { left: sr.left, right: window.innerWidth - sr.right };
  });
  if (!m) return; // no stage (not the app)
  expect(Math.abs(m.left - m.right), `stage not centred ${where} (L ${Math.round(m.left)} vs R ${Math.round(m.right)})`).toBeLessThanOrEqual(2);
  if (collapsed) return; // deck-focus view: centred breathing room, not the tight 16px band (R8)
  for (const [side, v] of [["left", m.left], ["right", m.right]] as const) {
    expect(Math.round(v), `${side} outer margin ${Math.round(v)}px logical not in [10,20] ${where}`).toBeGreaterThanOrEqual(10);
    expect(Math.round(v), `${side} outer margin ${Math.round(v)}px logical not in [10,20] ${where}`).toBeLessThanOrEqual(20);
  }
}

/** Zoom is disabled (fixed-size window). Kept as a single no-op level so matrix loops still
 *  iterate once; the app ignores Ctrl+/- / wheel entirely. */
export const ZOOM_MATRIX = [1.0] as const;

/** ux-008 — the right edge (window px) of the FIRST visible element matching `sel`, plus its
 *  left edge and its distance from the window's right edge. Null if none is visible. */
export async function visibleEdges(page: Page, sel: string): Promise<{ left: number; right: number; fromWinRight: number } | null> {
  return page.evaluate((s) => {
    for (const el of document.querySelectorAll(s)) {
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      return { left: r.left, right: r.right, fromWinRight: window.innerWidth - r.right };
    }
    return null;
  }, sel);
}

/** ux-008 (Hoai 2026-12-16) — every right-hand feature panel (Settings/EQ/Crossfeed/ReplayGain/
 *  Signal path/Quality/Library) fills the SAME column as the playlist drawer: its right edge
 *  lines up with the playlist card's right edge within 2 px, and it runs to a tight margin from
 *  the window's right edge (never the old ~190 px-short empty band). `playlistRight` is the
 *  playlist card's right edge (window px) captured once on the playlist screen; `maxFromWinRight`
 *  is the tight-margin ceiling (the playlist card itself sits ~29 px in: 16 px stage margin + the
 *  stage's own right padding at the fit scale, so the panel must be at least that tight). */
export async function panelRightEdgeAligned(
  page: Page,
  sel: string,
  playlistRight: number,
  where = "",
  maxFromWinRight = 32,
): Promise<void> {
  const e = await visibleEdges(page, sel);
  expect(e, `panel ${sel} not visible ${where}`).not.toBeNull();
  const panel = e!;
  expect(
    Math.abs(panel.right - playlistRight),
    `panel ${sel} right edge ${Math.round(panel.right)} does not line up with the playlist right edge ${Math.round(playlistRight)} ${where}`,
  ).toBeLessThanOrEqual(2);
  expect(
    Math.round(panel.fromWinRight),
    `panel ${sel} stops ${Math.round(panel.fromWinRight)}px short of the window right edge (> ${maxFromWinRight}) — empty band ${where}`,
  ).toBeGreaterThanOrEqual(8);
  expect(
    Math.round(panel.fromWinRight),
    `panel ${sel} stops ${Math.round(panel.fromWinRight)}px short of the window right edge (> ${maxFromWinRight}) — empty band ${where}`,
  ).toBeLessThanOrEqual(maxFromWinRight);
}
