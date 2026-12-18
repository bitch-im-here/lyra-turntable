import { useEffect, useRef, useState } from "react";
import type { PlayerBackend } from "../entities/playback";
import { Popover, SignalBadge, type SignalState } from "../shared/ui";

export type FileMenuItem = { label: string; key?: string; run: () => unknown } | null;

export function TitleBar({
  p,
  backend,
  menu,
  setMenu,
  items,
  titleBadgeState,
  titleBadgeLabel,
  pinned,
  maximized = false,
  onTogglePin,
  onMinimize,
  onToggleMaximize,
  onClose,
}: {
  p: PlayerBackend;
  backend: "foobar" | "native";
  menu: boolean;
  setMenu: (open: boolean) => void;
  items: FileMenuItem[];
  titleBadgeState: SignalState;
  titleBadgeLabel: string;
  pinned: boolean;
  maximized?: boolean;
  onTogglePin: () => void;
  onMinimize: () => void;
  onToggleMaximize?: () => void;
  onClose: () => void;
}) {
  const fileBtnRef = useRef<HTMLButtonElement>(null);
  const fileMenuRef = useRef<HTMLUListElement>(null);

  const moveFileFocus = (dir: 1 | -1 | "first" | "last") => {
    const list = [...(fileMenuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]') ?? [])];
    if (!list.length) return;
    const cur = list.indexOf(document.activeElement as HTMLButtonElement);
    let next = 0;
    if (dir === "first") next = 0;
    else if (dir === "last") next = list.length - 1;
    else if (cur < 0) next = dir === 1 ? 0 : list.length - 1;
    else next = (cur + dir + list.length) % list.length;
    list[next]?.focus();
  };

  useEffect(() => {
    if (!menu) return;
    const t = setTimeout(() => fileMenuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]')?.focus(), 0);
    return () => clearTimeout(t);
  }, [menu]);

  return (
    <header
      className="titlebar"
      data-tauri-drag-region
      onClick={() => setMenu(false)}
      onDoubleClick={(e) => {
        if ((e.target as Element).closest("button, .menuwrap")) return;
        onToggleMaximize?.();
      }}
    >
      <div className="menuwrap" onClick={(e) => e.stopPropagation()}>
        <button
          ref={fileBtnRef}
          className={"filebtn " + (menu ? "on" : "")}
          aria-haspopup="menu"
          aria-expanded={menu}
          onClick={() => setMenu(!menu)}
          onKeyDown={(e) => {
            if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !menu) { e.preventDefault(); setMenu(true); }
            else if (e.key === "Escape" && menu) { e.preventDefault(); setMenu(false); }
          }}
        >
          File ▾
        </button>
        <Popover anchorRef={fileBtnRef} open={menu} onClose={() => setMenu(false)} placement="bottom-start" className="menu-pop">
          <ul
            ref={fileMenuRef}
            className="menu"
            role="menu"
            aria-label="File"
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { e.preventDefault(); moveFileFocus(1); }
              else if (e.key === "ArrowUp") { e.preventDefault(); moveFileFocus(-1); }
              else if (e.key === "Home") { e.preventDefault(); moveFileFocus("first"); }
              else if (e.key === "End") { e.preventDefault(); moveFileFocus("last"); }
              else if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); setMenu(false); fileBtnRef.current?.focus(); }
            }}
          >
            {items.map((it, i) =>
              it ? (
                <li key={i} role="none">
                  <button role="menuitem" onClick={() => { setMenu(false); void it.run(); }}>
                    <span>{it.label}</span>
                    {it.key && <kbd>{it.key}</kbd>}
                  </button>
                </li>
              ) : (
                <li key={i} className="sep" role="separator" />
              ),
            )}
          </ul>
        </Popover>
      </div>
      <span className="titlebar-brand" aria-hidden="true">
        <span className="titlebar-wordmark">Lyra Turntable</span>
        {p.connected && p.format && (
          <SignalBadge state={titleBadgeState} label={titleBadgeLabel} title={p.status} />
        )}
      </span>
      <span className={"status " + (p.connected ? "ok" : "")} title={p.status}>
        {p.connected ? (backend === "native" ? "Lyra" : "foobar2000") : "waiting…"}
      </span>
      <div className="winbtns">
        <button
          className={"wb " + (pinned ? "on" : "")}
          title={pinned ? "Unpin" : "Always on top"}
          aria-label={pinned ? "Unpin" : "Always on top"}
          aria-pressed={pinned}
          onClick={onTogglePin}
        >
          ⊤
        </button>
        <button className="wb" title="Minimize" aria-label="Minimize" onClick={onMinimize}>–</button>
        {onToggleMaximize && (
          <button
            className="wb"
            title={maximized ? "Restore" : "Maximize"}
            aria-label={maximized ? "Restore window" : "Maximize"}
            onClick={onToggleMaximize}
          >
            {maximized ? "❐" : "□"}
          </button>
        )}
        <button className="wb close" title="Close window" aria-label="Close window" onClick={onClose}>×</button>
      </div>
    </header>
  );
}
