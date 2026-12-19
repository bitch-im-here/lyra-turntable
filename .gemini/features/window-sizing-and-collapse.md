# Flow: Dynamic Window Sizing, Aspect Resize & Universal Collapse

## Key Files
- Geometry & calculations: `src/app/windowSizing.ts`, `tests/ui/component/window-sizing.test.ts`
- Window shell hook & chrome: `src/app/{useWindowShell.ts,TitleBar.tsx,App.tsx}`, `src/app/styles/base.css`
- Right-dock & panel collapse styles: `src/features/playlist/playlist.css`, `src/features/feature-dock/dock.css`, `src/features/player-deck/deck.css`, `src-tauri/tauri.conf.json`
- Win32 resize aspect hook: `src-tauri/src/window_aspect.rs`

## Sizing & Aspect Lock
1. **Monitor-Adaptive Startup (`computeDynamicWindowSize` in `windowSizing.ts`):**
   - On startup, `useWindowShell` reads Tauri `currentMonitor()?.workArea`, computes logical startup dimensions leaving balanced vertical headroom (`workH - 400`, reserving ~200px top and bottom on typical desktop screens) within `MIN_WIN_W` (`547`) / `MIN_WIN_H` (`460`) bounds, and centers the window (`core:window:allow-center` in `src-tauri/capabilities/default.json`), logging `window.fit` / monitor fallbacks via `uiLog` (`APP_WIN` / `APP_UI`).
   - `stageSize({ right })` returns the unscaled logical stage (`w: 1140` open / `687` collapsed, `h: 918`) and `App.tsx` applies uniform CSS `zoom` (`applied`) so every widget, text element, SVG, and padding scales proportionally with the window.
2. **Proportional Drag Resize (`window_aspect.rs`):**
   - `window_set_aspect(ratio)` installs a Win32 window subclass hooking `WM_SIZING` to enforce the stage aspect ratio dynamically on corner/edge drags (anchored to the opposite edge/corner).
   - Toggle Maximize/Restore via `TitleBar` (`wb` maximize button or titlebar double-click); maximized state removes outer border radius (`.appframe.maximized`) and lets `.stage` fill extra width cleanly while unlocked from fixed aspect.
3. **TitleBar Responsiveness (`base.css`):**
   - `.appframe` uses `border-radius: 20px` with `overflow: hidden` cleanly clipped around `.titlebar`.
   - Below `560px` (compact solo-deck mode), `@media (max-width: 560px)` hides `.status` (`• Lyra`), constrains `.sbadge`, and compacts `.wb` buttons (`26px`, keeping `>= 24px` hit targets).

## Universal Collapse (`‹` / `›`)
- `.shell` holds one shared `.drawer` handle between the left `.deck` column and right content (`#sidebar` when on Playlists, `#feat-panel` for other screens, or `<Equalizer onCollapse>` overlay when Equalizer is open).
- Collapsing sets `showList = false`:
  - `useWindowShell` updates aspect via `window_set_aspect(tightAspectFor(false))` and resizes window width proportionally for the solo-deck layout (`winW = windowWidthForHeight(winH, false)`) centered relative to previous center X.
  - CSS rules in `playlist.css` + `dock.css` + `deck.css` give `.shell.closed` `grid-template-columns: minmax(0, 1fr) 24px 0;` and stretch `.featmenu-m2` (`left: 16px; right: 16px; .featmenu-inner { width: 100%; justify-content: space-between; }`), aligning the upper deck + `›` block flush edge-to-edge with the bottom dock.
- Clicking any bottom-dock button while collapsed automatically restores `showList = true` and expands back to the two-column layout.
