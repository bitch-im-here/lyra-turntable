// The feature menu, user-selectable style (design-005): M1 header icon bar
// (default), M2 bottom dock, M3 side rail. Purely presentational — App owns the
// active panel, the on-states (amber dot) and the keyboard shortcuts. Opening a
// feature swaps the right panel; the deck column stays.
//
// At small widths the labels drop to icons with tooltips (CSS: `.featmenu` hides
// `.featmenu-label` under the layout breakpoint); M3 is always icon-only. Every
// button keeps its `title` so the tooltip names the feature and its shortcut.

import { FEATURES, type PanelId } from "./features";
import { MenuIcon } from "./icons";
import type { MenuStyle } from "../appearance";

export function FeatureMenu({
  style,
  active,
  on,
  onSelect,
}: {
  style: MenuStyle;
  /** The panel currently shown, or `null` when none is "active" (e.g. the playlist
   *  card is collapsed) — then no item is lit (A4). */
  active: PanelId | null;
  /** Features currently "on" (amber dot), e.g. { equalizer: eqEnabled }. */
  on?: Partial<Record<PanelId, boolean>>;
  onSelect: (id: PanelId) => void;
}) {
  return (
    <nav className={"featmenu featmenu-" + style} aria-label="Features">
      <div className="featmenu-inner" role="toolbar" aria-label="Features">
        {FEATURES.map((f) => {
          const isActive = active === f.id;
          const isOn = !!on?.[f.id];
          return (
            <button
              key={f.id}
              type="button"
              className={"featmenu-btn" + (isActive ? " active" : "") + (isOn ? " on" : "")}
              aria-current={isActive ? "page" : undefined}
              aria-pressed={isActive}
              title={f.label + (f.shortcut ? ` (${f.shortcut})` : "") + (isOn ? " — on" : "")}
              onClick={() => onSelect(f.id)}
            >
              <span className="featmenu-ico">
                <MenuIcon name={f.icon} />
                {isOn && <i className="featmenu-dot" aria-hidden="true" />}
              </span>
              <span className="featmenu-label">{f.label}</span>
              {isOn && <span className="sr"> (on)</span>}
            </button>
          );
        })}
      </div>
    </nav>
  );
}
