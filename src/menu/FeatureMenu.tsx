// The feature menu — the Bottom dock (M2). ux-008 (Hoai 2026-12-16): the app always
// uses the bottom dock; the old header-bar (M1) and side-rail (M3) styles are gone.
// Purely presentational — App owns the active panel, the on-states (amber dot) and
// the keyboard shortcuts. Opening a feature swaps the right panel; the deck column
// stays. Every button keeps its `title` so the tooltip names the feature and its
// shortcut.

import { FEATURES, type PanelId } from "./features";
import { MenuIcon } from "./icons";

export function FeatureMenu({
  active,
  on,
  onSelect,
}: {
  /** The panel currently shown, or `null` when none is "active" (e.g. the playlist
   *  card is collapsed) — then no item is lit (A4). */
  active: PanelId | null;
  /** Features currently "on" (amber dot), e.g. { equalizer: eqEnabled }. */
  on?: Partial<Record<PanelId, boolean>>;
  onSelect: (id: PanelId) => void;
}) {
  return (
    <nav className="featmenu featmenu-m2" aria-label="Features">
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
