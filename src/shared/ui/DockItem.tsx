import type { ReactNode } from "react";

/**
 * Bottom-dock item matching Page 1 `DockItem` (`Active` / `Default` / `DspOn`).
 * Keeps `.featmenu-btn`, `.featmenu-ico`, `.featmenu-dot`, `.featmenu-label`,
 * `aria-current`, `aria-pressed`, and `title` contracts expected by UI tests.
 */
export function DockItem({
  label,
  title,
  active,
  dspOn,
  icon,
  onClick,
}: {
  label: string;
  title: string;
  active: boolean;
  dspOn: boolean;
  icon: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={"featmenu-btn" + (active ? " active" : "") + (dspOn ? " on" : "")}
      aria-current={active ? "page" : undefined}
      aria-pressed={active}
      title={title}
      onClick={onClick}
    >
      <span className="featmenu-ico">
        {icon}
        {dspOn && <i className="featmenu-dot" aria-hidden="true" />}
      </span>
      <span className="featmenu-label">{label}</span>
      {dspOn && <span className="sr"> (on)</span>}
    </button>
  );
}
