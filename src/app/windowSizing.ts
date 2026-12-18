export const LAYOUT = {
  titlebar: 44,
  pad: 16,
  gap: 24,
  deckW: 560,
  panelW: 428,
  contentH: 828,
  railW: 56,
  dockH: 58,
} as const;

export const DEFAULT_WIN_W = 730;
export const DEFAULT_WIN_H = 600;
export const MIN_WIN_W = 547;
export const MIN_WIN_H = 460;
const MAX_WIN_H = 1280;
/** ~200 physical px above + ~200 physical px below when work-area permits. */
const TARGET_VERT_CLEARANCE_PHYS = 400;

export function stageSize(opts: { right: boolean }): { w: number; h: number } {
  const hBase = LAYOUT.contentH + LAYOUT.pad * 2;
  const h = hBase + LAYOUT.dockH;
  const wBase = opts.right
    ? LAYOUT.pad * 2 + LAYOUT.deckW + LAYOUT.gap + LAYOUT.railW + LAYOUT.panelW
    : LAYOUT.pad * 2 + LAYOUT.deckW + LAYOUT.gap + 28;
  const w = Math.round((wBase * h) / hBase);
  return { w, h };
}

export function tightAspectFor(right: boolean): number {
  const s = stageSize({ right });
  return (s.w + LAYOUT.pad * 2) / s.h;
}

export function windowWidthForHeight(height: number, right: boolean): number {
  return Math.round(tightAspectFor(right) * Math.max(200, height - LAYOUT.titlebar));
}

const FULL_STAGE = stageSize({ right: true });

export type MonitorMetrics = {
  workWidth: number;
  workHeight: number;
  scaleFactor?: number;
};

/**
 * Compute an initial logical window size (width × height) tailored to the active
 * monitor work area while preserving the exact proportional stage ratio (~16px side
 * margins) and leaving comfortable top/bottom clearance (~200 physical px each side).
 */
export function computeDynamicWindowSize(
  mon: MonitorMetrics,
  right = true,
): { width: number; height: number } {
  const sf = mon.scaleFactor && mon.scaleFactor > 0 ? mon.scaleFactor : 1;
  const availW = mon.workWidth / sf;
  const availH = mon.workHeight / sf;
  if (!(availW > 0 && availH > 0)) {
    const h = DEFAULT_WIN_H;
    return { width: right ? DEFAULT_WIN_W : windowWidthForHeight(h, false), height: h };
  }

  // Leave ~200px top + ~200px bottom clearance in physical pixels, bounded so tiny
  // displays stay readable and ultra-tall displays still fill comfortably.
  const desiredClearance = Math.max(
    availH * 0.30,
    Math.min(availH * 0.44, TARGET_VERT_CLEARANCE_PHYS / sf),
  );
  const minFloor = Math.min(Math.max(360, availH - 48), sf >= 1.25 ? 480 : 520);
  let height = Math.round(Math.min(MAX_WIN_H, Math.max(minFloor, availH - desiredClearance)));

  const s = stageSize({ right });
  const aspect = (s.w + LAYOUT.pad * 2) / s.h;
  let width = Math.round(aspect * (height - LAYOUT.titlebar));

  // Never overflow horizontally on narrow / portrait displays; keep stage proportional.
  const maxAvailW = Math.max(360, Math.floor(availW * 0.88));
  if (width > maxAvailW) {
    width = maxAvailW;
    height = Math.max(360, Math.round(width / aspect + LAYOUT.titlebar));
  }

  return { width, height };
}
