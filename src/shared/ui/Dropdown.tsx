import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

// Drop-in replacement for <select>. Native <select> popups do not open in this
// window (transparent, undecorated WebView2), so the list is drawn by the app,
// like the File menu. Keyboard: Enter/Space/Alt+Down open, arrows move, Enter
// picks, Escape closes (without closing the dialog around it).
export type Option<T extends string> = { value: T; label: string };

export function Dropdown<T extends string>({
  id,
  value,
  options,
  onChange,
  ariaLabel,
  className,
}: {
  id?: string;
  value: T;
  options: Option<T>[];
  onChange: (v: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  // ux-006 #1: the list is inside the scaled stage (`.stage` has overflow:hidden), so a
  // long list near the bottom used to drop below the window and get clipped / covered
  // (the EQ preset list ran past the status strip). Flip it UP when there isn't room
  // below, and cap its height to the space actually available — so it always stays fully
  // on screen and clickable, scaling with the stage (no portal/scale mismatch).
  const [place, setPlace] = useState<{ up: boolean; maxH: number }>({ up: false, maxH: 220 });
  const wrap = useRef<HTMLDivElement>(null);
  const cur = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) return;
    setHi(Math.max(0, options.findIndex((o) => o.value === value)));
    const away = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    addEventListener("pointerdown", away, true);
    return () => removeEventListener("pointerdown", away, true);
  }, [open]);

  // Decide open direction + max height from the button's on-screen position, before
  // paint. Measured in SCALED px (getBoundingClientRect); the CSS max-height is LOGICAL
  // (inside the zoomed stage), so divide by the stage scale.
  useLayoutEffect(() => {
    if (!open) return;
    const btn = wrap.current?.querySelector(".dd-btn");
    if (!btn) return;
    const br = btn.getBoundingClientRect();
    const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    const margin = 8 * scale;
    const below = window.innerHeight - br.bottom - margin;
    const above = br.top - margin;
    const wantScaled = Math.min(220 * scale, options.length * 30 * scale + 8 * scale);
    const up = below < wantScaled && above > below;
    const avail = up ? above : below;
    const maxH = Math.max(80, Math.min(220, avail / scale));
    setPlace({ up, maxH: Math.round(maxH) });
  }, [open, options.length]);

  const pick = (i: number) => {
    const o = options[i];
    setOpen(false);
    if (o && o.value !== value) onChange(o.value);
  };

  const onKey = (e: KeyboardEvent) => {
    if (!open) {
      if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(true);
      }
      return;
    }
    e.stopPropagation();
    if (e.key === "Escape") { e.preventDefault(); setOpen(false); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(options.length - 1, h + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(hi); }
    else if (e.key === "Tab") setOpen(false);
  };

  return (
    <div className={"dd " + (className ?? "") + (open ? " open" : "")} ref={wrap} onKeyDown={onKey}>
      <button
        type="button"
        id={id}
        className="dd-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        /* Include the current value so the accessible name contains the visible text
           (WCAG 2.5.3 label-in-name), e.g. "Preset: Flat". */
        aria-label={ariaLabel ? `${ariaLabel}: ${cur?.label ?? ""}` : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="dd-val">{cur?.label ?? ""}</span>
        <span className="dd-caret" aria-hidden>▾</span>
      </button>
      {open && (
        <ul className={"dd-list" + (place.up ? " up" : "")} role="listbox" aria-labelledby={id} style={{ maxHeight: place.maxH }}>
          {options.map((o, i) => (
            <li
              key={o.value}
              role="option"
              aria-selected={o.value === value}
              className={(i === hi ? "hi " : "") + (o.value === value ? "sel" : "")}
              onPointerEnter={() => setHi(i)}
              onClick={() => pick(i)}
            >
              {o.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
