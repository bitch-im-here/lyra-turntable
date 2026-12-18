// A portal-rendered popover (ux-006 #1). Dropdowns, menus, tooltips and toasts must
// render ABOVE all content at every window size and zoom, in M1/M2/M3, with any panel
// open — and stay fully on screen, flipping/shifting when they would leave the window.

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

    let left = placement === "bottom-end" ? a.right - pw : a.left;
    if (left + pw > W - MARGIN) left = W - MARGIN - pw;
    if (left < MARGIN) left = MARGIN;

    let top = placement === "top-start" ? a.top - ph - GAP : a.bottom + GAP;
    if (placement !== "top-start" && top + ph > H - MARGIN) {
      const above = a.top - ph - GAP;
      if (above >= MARGIN) top = above;
      else top = Math.max(MARGIN, H - MARGIN - ph);
    }
    if (top < MARGIN) top = MARGIN;

    setPos({ left: Math.round(left), top: Math.round(top) });
  }, [anchorRef, placement]);

  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    reposition();
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return;
    const onReflow = () => reposition();
    window.addEventListener("resize", onReflow);
    window.addEventListener("scroll", onReflow, true);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t)) return;
      if (anchorRef.current?.contains(t)) return;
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
        visibility: pos ? "visible" : "hidden",
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
