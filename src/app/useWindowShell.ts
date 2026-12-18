import { useEffect, useRef, useState } from "react";
import { getCurrentWindow, LogicalSize, PhysicalPosition, currentMonitor } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listen } from "@tauri-apps/api/event";
import { inTauri, invokeTauri as invoke } from "../shared/api/tauri";
import { uiLog } from "../uiLog";

import {
  DEFAULT_WIN_H,
  DEFAULT_WIN_W,
  LAYOUT,
  MIN_WIN_H,
  computeDynamicWindowSize,
  stageSize,
  tightAspectFor,
  windowWidthForHeight,
} from "./windowSizing";

export { LAYOUT, stageSize };

const win = inTauri ? getCurrentWindow() : null;

export function useWindowShell({
  openPaths,
  addPaths,
  onDropping,
  rightOpen = true,
}: {
  openPaths: (paths: string[]) => Promise<void>;
  addPaths: (paths: string[]) => Promise<void>;
  onDropping: (active: boolean) => void;
  rightOpen?: boolean;
}) {
  const [pinned, setPinned] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [winH, setWinH] = useState<number>(() => (typeof window === "undefined" ? DEFAULT_WIN_H : window.innerHeight));
  const [winW, setWinW] = useState<number>(() => (typeof window === "undefined" ? DEFAULT_WIN_W : window.innerWidth));
  const rightOpenRef = useRef(rightOpen);
  const prevRightRef = useRef(rightOpen);
  const startupDoneRef = useRef(false);

  useEffect(() => {
    const onResize = () => {
      setWinH(window.innerHeight);
      setWinW(window.innerWidth);
      if (typeof win?.isMaximized === "function") void win.isMaximized().then(setMaximized).catch(() => {});
    };
    onResize();
    addEventListener("resize", onResize);
    return () => removeEventListener("resize", onResize);
  }, []);

  // Disable user zoom gestures so fixed stage composition never changes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (["+", "=", "-", "_", "0"].includes(e.key) || ["NumpadAdd", "NumpadSubtract", "Numpad0"].includes(e.code)) e.preventDefault();
    };
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) e.preventDefault();
    };
    addEventListener("keydown", onKey);
    addEventListener("wheel", onWheel, { passive: false });
    return () => {
      removeEventListener("keydown", onKey);
      removeEventListener("wheel", onWheel);
    };
  }, []);

  // Size window dynamically at startup from the active monitor work area.
  useEffect(() => {
    if (!win) return;
    const initRight = rightOpenRef.current;
    void (async () => {
      let w = initRight ? DEFAULT_WIN_W : windowWidthForHeight(DEFAULT_WIN_H, false);
      let h = DEFAULT_WIN_H;
      try {
        const mon = await currentMonitor();
        const area = mon?.workArea?.size ?? mon?.size;
        if (mon && area) {
          const sized = computeDynamicWindowSize(
            {
              workWidth: area.width,
              workHeight: area.height,
              scaleFactor: mon.scaleFactor || 1,
            },
            initRight,
          );
          w = sized.width;
          h = sized.height;
        }
      } catch (e) {
        uiLog("warn", "window.monitor_unavailable", String(e));
      }
      uiLog("info", "window.fit", { w, h });
      const aspect = tightAspectFor(initRight);
      const minW = Math.round(aspect * (MIN_WIN_H - LAYOUT.titlebar));
      try {
        await invoke("window_set_aspect", { ratio: aspect }).catch(() => {});
        if (typeof win.setMinSize === "function") await win.setMinSize(new LogicalSize(minW, MIN_WIN_H));
        await win.setSize(new LogicalSize(w, h));
        await win.center();
      } catch (e) {
        uiLog("error", "window.fit_failed", { w, h, error: String(e) });
      } finally {
        startupDoneRef.current = true;
      }
    })();
  }, []);

  // Resize window horizontally to tightly match expanded/collapsed right panel state.
  useEffect(() => {
    rightOpenRef.current = rightOpen;
    if (!win || !startupDoneRef.current) {
      prevRightRef.current = rightOpen;
      return;
    }
    if (prevRightRef.current === rightOpen) return;
    prevRightRef.current = rightOpen;

    void (async () => {
      const aspect = tightAspectFor(rightOpen);
      const minW = Math.round(aspect * (MIN_WIN_H - LAYOUT.titlebar));
      await invoke("window_set_aspect", { ratio: aspect }).catch(() => {});
      if (typeof win.setMinSize === "function") {
        await win.setMinSize(new LogicalSize(minW, MIN_WIN_H)).catch(() => {});
      }
      if (typeof win.isMaximized === "function" && (await win.isMaximized().catch(() => false))) return;
      if (typeof win.innerSize !== "function") return;
      try {
        const [sz, sf, pos, mon] = await Promise.all([
          win.innerSize(),
          typeof win.scaleFactor === "function" ? win.scaleFactor() : Promise.resolve(1),
          typeof win.outerPosition === "function" ? win.outerPosition() : Promise.resolve(null),
          currentMonitor().catch(() => null),
        ]);
        const scale = sf || 1;
        const curW = sz.width / scale;
        let nextH = sz.height / scale;
        let nextW = windowWidthForHeight(nextH, rightOpen);

        const wa = mon?.workArea ?? (mon?.size ? { position: mon.position, size: mon.size } : null);
        const waX = wa ? wa.position.x / scale : 0;
        const waW = wa ? wa.size.width / scale : nextW;
        const maxW = Math.floor(waW * 0.94);
        if (nextW > maxW && waW > 400) {
          nextW = maxW;
          nextH = Math.max(MIN_WIN_H, Math.round(nextW / aspect + LAYOUT.titlebar));
        }

        await win.setSize(new LogicalSize(nextW, Math.round(nextH)));
        if (pos && typeof win.setPosition === "function") {
          const idealX = pos.x / scale + (curW - nextW) / 2;
          const clampedX = wa
            ? Math.max(waX, Math.min(waX + waW - nextW, idealX))
            : Math.max(0, idealX);
          await win.setPosition(new PhysicalPosition(Math.round(clampedX * scale), pos.y));
        }
      } catch {
        /* ignore transient window state errors */
      }
    })();
  }, [rightOpen]);

  // Frameless drag-to-move window anywhere outside interactive controls.
  useEffect(() => {
    if (!win) return;
    const OWN_DRAG = "input,select,textarea,[role=slider],.menu,.dialog,.dd,.list";
    let start: { x: number; y: number } | null = null;
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || (e.target as Element).closest(OWN_DRAG)) return;
      start = { x: e.clientX, y: e.clientY };
    };
    const move = (e: PointerEvent) => {
      if (!start || !(e.buttons & 1)) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 5) return;
      start = null;
      void win.startDragging();
    };
    const up = () => (start = null);
    const noMenu = (e: MouseEvent) => e.preventDefault();
    addEventListener("pointerdown", down);
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("contextmenu", noMenu);
    return () => {
      removeEventListener("pointerdown", down);
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      removeEventListener("contextmenu", noMenu);
    };
  }, []);

  // Collect "Open with" pending/streamed files and queue them together.
  useEffect(() => {
    if (!inTauri) return;
    let buf: string[] = [];
    let t: number | undefined;
    const queue = (files: string[]) => {
      buf = buf.concat(files);
      clearTimeout(t);
      t = window.setTimeout(() => {
        const f = buf;
        buf = [];
        void openPaths(f);
      }, 700);
    };
    invoke<string[]>("take_pending").then((f) => f.length && queue(f));
    const un = listen<string[]>("open-files", (e) => queue(e.payload));
    return () => {
      void un.then((f) => f());
    };
  }, [openPaths]);

  // Drag audio files or folders onto the OS window.
  useEffect(() => {
    if (!inTauri) return;
    const un = getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type === "over" || e.payload.type === "enter") onDropping(true);
      else if (e.payload.type === "leave") onDropping(false);
      else if (e.payload.type === "drop") {
        onDropping(false);
        void addPaths(e.payload.paths);
      }
    });
    return () => {
      void un.then((f) => f());
    };
  }, [addPaths, onDropping]);

  return {
    winW,
    winH,
    pinned,
    maximized,
    togglePin: async () => {
      await win?.setAlwaysOnTop(!pinned);
      setPinned(!pinned);
    },
    minimize: () => { void win?.minimize(); },
    toggleMaximize: () => {
      void win?.toggleMaximize?.().then(() => win?.isMaximized?.().then(setMaximized)).catch(() => {});
    },
    close: () => { void win?.close(); },
  };
}
