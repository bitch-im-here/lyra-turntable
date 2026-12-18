# Rule 02 — UI Design Tokens, Decks & Window Shell

1. **Theme tokens (`src/app/styles/tokens.css`):**
   - Warm Cream (Light) is defined on `:root` (`--cream`, `--bg-app`, `--ink`, `--gold`, etc.); Dark Walnut overrides them via `[data-core-colours="Dark"]`.
   - Never hardcode raw panel background colors that bypass CSS variables, so both Light and Dark Walnut stay consistent.
2. **Inline SVG `<defs>` isolation:**
   - Left-deck hardware components (`CassetteDeck`, `VuMeter`, `LedMeter`, `VolumeKnob`, `Turntable`) may mount simultaneously in `DeckColumn` and the `Equalizer` overlay (`Equalizer.tsx`).
   - Always generate unique gradient/clip/filter IDs with React `useId()` (never static IDs like `id="band-grad"`), otherwise toggling Equalizer steals or breaks SVG fills across mounts.
3. **Window geometry & universal collapse (`src/app/windowSizing.ts`, `useWindowShell.ts`, `src-tauri/src/window_aspect.rs`):**
   - Startup size scales from the monitor work area (leaving vertical headroom while locking aspect ratio `tightAspectFor(rightOpen)`).
   - Edges/corners resize proportionally via Win32 `WM_SIZING` (`window_set_aspect`). Do not add fixed unscalable `px` window dimensions.
   - The `‹` / `›` `.drawer` toggle must work across **all** screens (Playlists and all feature panels + Equalizer). In `.shell.closed` solo-deck mode, top deck + `.drawer` must align flush with `.featmenu-m2`.
4. **Accessibility & hit targets:**
   - Preserve existing selectors, `aria-*` roles/labels, and `>= 24px` hit targets on controls (`.wb`, `.drawer`, `.mini`, `.filebtn`, dock items). Run `heuristic-audit.spec.ts` (axe-core) after UI changes.
