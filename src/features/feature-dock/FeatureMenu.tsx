// The feature menu — the Bottom dock (M2). ux-008 (Hoai 2026-12-16): the app always
// uses the bottom dock. Refactored to use shared DockItem component matching Page 1
// of Lyra_Turntable_Design.figcraft while keeping all existing hooks & ARIA contracts.

import { FEATURES, type PanelId } from "./features";
import { MenuIcon } from "./icons";
import { DockItem } from "../../shared/ui";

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
          const title = f.label + (f.shortcut ? ` (${f.shortcut})` : "") + (isOn ? " — on" : "");
          return (
            <DockItem
              key={f.id}
              label={f.label}
              title={title}
              active={isActive}
              dspOn={isOn}
              icon={<MenuIcon name={f.icon} />}
              onClick={() => onSelect(f.id)}
            />
          );
        })}
      </div>
    </nav>
  );
}
