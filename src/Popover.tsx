// A portal-rendered popover (ux-006 #1). Dropdowns, menus, tooltips and toasts must
// render ABOVE all content at every window size and zoom, in M1/M2/M3, with any panel
// open — and stay fully on screen, flipping/shifting when they would leave the window.
//
// The root cause of Hoai's "File menu opens but cannot be seen" bug: the File dropdown
// lived inside the window-level title bar, which has `overflow: hidden` (to clip the M1
// feature menu to the bar). The 44px bar clipped the dropdown that extends below it, so
// only a thin sliver showed. Any absolutely-positioned popover inside a scaled stage or
// a clipping/stacking ancestor has the same class of problem.
//
// This renders its children into a portal on `document.body` with `position: fixed`, so
// NO ancestor overflow/zoom/stacking context can clip or re-order it. It positions
// itself from the anchor's on-screen rect and flips/shifts to stay inside the viewport.
// The title bar is window-level (NOT inside the scaled `.stage`), so a popover anchored
// there needs no scale compensation; getBoundingClientRect already returns on-screen px.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

export type PopoverPlacement = "bottom-start" | "bottom-end" | "top-start";

const MARGIN = 6; // keep this far from the window edge
const GAP = 2; // gap between the anchor and the popover

export function Popover({
  anchorRef,
  open,
  onClose,
  placement = "bottom-start",
  className,
  role,
  ariaLabel,
  children,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  placement?: PopoverPlacement;
  className?: string;
  role?: string;
  ariaLabel?: string;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  const reposition = useCallback(() => {
    const anchor = anchorRef.current;
    const panel = panelRef.current;
    if (!anchor || !panel) return;
    const a = anchor.getBoundingClientRect();
    const pw = panel.offsetWidth;
    const ph = panel.offsetHeight;
    const W = window.innerWidth;
    const H = window.innerHeight;

    // Horizontal: start-aligned to the anchor's left, end-aligned to its right. Shift
    // back inside the viewport if it would overflow either edge.
    let left = placement === "bottom-end" ? a.right - pw : a.left;
    if (left + pw > W - MARGIN) left = W - MARGIN - pw;
    if (left < MARGIN) left = MARGIN;

    // Vertical: below the anchor by default; flip above if it would overflow the bottom
    // and there is more room above; then clamp into the viewport so it is never cut.
    let top = placement === "top-start" ? a.top - ph - GAP : a.bottom + GAP;
    if (placement !== "top-start" && top + ph > H - MARGIN) {
      const above = a.top - ph - GAP;
      if (above >= MARGIN) top = above;
      else top = Math.max(MARGIN, H - MARGIN - ph);
    }
    if (top < MARGIN) top = MARGIN;

    setPos({ left: Math.round(left), top: Math.round(top) });
  }, [anchorRef, placement]);

  // Measure + place synchronously after the panel mounts, before paint (no flash).
  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    reposition();
  }, [open, reposition]);

  // Keep it anchored while open: window resize, zoom (fires resize), and any scroll of
  // an ancestor move the anchor, so recompute. Close on an outside pointer-down.
  useEffect(() => {
    if (!open) return;
    const onReflow = () => reposition();
    window.addEventListener("resize", onReflow);
    window.addEventListener("scroll", onReflow, true);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t)) return;
      if (anchorRef.current?.contains(t)) return; // the anchor toggles itself
      onClose();
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [open, reposition, onClose, anchorRef]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={panelRef}
      className={"popover " + (className ?? "")}
      role={role}
      aria-label={ariaLabel}
      style={{
        position: "fixed",
        left: pos ? pos.left : -9999,
        top: pos ? pos.top : -9999,
        // Hidden until measured so it never flashes at the wrong spot.
        visibility: pos ? "visible" : "hidden",
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
