# UI regression catalog (mandatory for every feature)

Every UI bug Hoai or the controller has found becomes a **permanent test case** here. Each case
must be covered by an automated check in the real-app suite (`tests/ui/real-app/`) and/or the
browser matrix, and run for **every screen and every feature** (existing and future), at every
window size in the matrix (min 440×600, short 1040×620, default 1040×764, 1280×800, 1440×900,
1520×1080, 1920×1080, 2560×1440, maximized)
and zoom 80/100/125/150%, in the states users actually see (idle, playing a long title, EQ on,
processed badge, DSD, Vietnamese title, empty playlist, long playlist). See CLAUDE.md "Release gate".

| # | Found | Bug (what the user saw) | Check that must exist |
|---|---|---|---|
| R1 | 2026-12-13 | Window could not be resized / maximized | window resizable, min size respected, size+position restored |
| R2 | 2026-12-13 | Volume knob hard to drag | knob responds to vertical + circular drag, wheel, arrows; value tooltip |
| R3 | 2026-12-13 | Narrow window: title one word per line, fader labels overlap, PREAMP/PRESET overlap, preset clipped, horizontal scrollbar | titles ≤ 2 lines + ellipsis; no text-box overlap; no h-scroll; nothing clipped |
| R4 | 2026-12-13 | Text did not scale with zoom | Ctrl +/−/0 and Ctrl+wheel zoom whole UI; persisted; type scales within clamp |
| R5 | 2026-12-13 | Raw "no Render endpoint with id {…}" after unplugging the DAC | missing device → fallback to default + friendly message; no raw ids ever shown |
| R6 | 2026-12-13 | EQ faders hidden under the bottom status strip (small window) | every element fully visible or inside a scrolling parent; nothing under fixed bars |
| R7 | 2026-12-13 | Vietnamese diacritics broken ("Yê ́ n") | NFC normalisation; bundled fonts with Vietnamese glyphs; NFD fixture test |
| R8 | 2026-12-13 | Large window: deck column tiny, big empty areas | no empty block > ~120 px / 25 % width at any size |
| R9 | 2026-12-13 | Large window: Graphic/Parametric tabs clipped by the chart card | no overlap between siblings (tabs vs cards) at any size |
| R10 | 2026-12-13 | Status-strip chips overflow the window edge | no text/box overflows its container or the viewport (scrollWidth vs clientWidth) |
| R11 | 2026-12-13 | Shrinking the window crops the VU meters at the top instead of scaling | left column scales proportionally; no element with negative top / cut at the top |
| R12 | 2026-12-13 | App looks "cut off" — floating parts with no frame around the app; VU cut at the top, card cut at the bottom | app has a visible frame/shell (border top + bottom + sides); nothing extends outside it |
| R13 | 2026-12-13 | Narrow single-column mode looks messy: no common margins, panels misaligned and overlapping | single-column mode: one shared left/right margin, consistent widths, no overlap, aligned edges |
| R14 | 2026-12-13 | Settings changes have no Apply — only Close, user cannot tell what changed | settings show unsaved state, Apply / Cancel (or Reset), confirmation after apply |
| R15 | 2026-12-13 | Adding a duplicate track | duplicate add is de-duplicated (stress suite) |
| R16 | 2026-12-13 | DSD radios rendered ~40 px; badges clipped in Settings | form controls ≤ 20 px; nothing clipped in dialogs/panels |
| R17 | 2026-12-13 | Parametric EQ table: Q column cut off, ON column missing | no table column clipped (header right edge ≤ table right edge) |
| R18 | 2026-12-13 | EQ panel lost its header/tabs; chart tiny in a big empty box | design match check (header, tabs, chart ≥ 50 % of its card height) |
| R19 | 2026-12-13 | Window buttons (hide panel / minimize / maximize / close) move with the panel; in the narrow layout they get pushed down the left side | window controls live in ONE fixed title bar at the top-right of the app at every size and layout; never inside a scrolling area; never move below content |
| R20 | 2026-12-13 | Test DoP lowers the endpoint (device) volume to ~12 %; if the app closes/crashes mid-test the volume is never restored (endpoint left quiet after a reboot) | any op that lowers device volume must persist the pre-op value and restore it crash-safely: on next start if a test was interrupted, and via a native exit/panic guard; happy-path-only restore is a fail (hw-002) |
| R21 | 2026-12-14 | A large/maximized window (1920×1080, 2560×1440) showed the app as a small panel floating in empty desktop (the frame was capped + centred) | above the design size the WHOLE UI scales up (root `zoom` = user zoom × auto-fit) so the frame fills ≥ 95 % of the window (width or height), text + hit targets grow with the scale, and no transparent desktop/empty area is left inside the window |
| R22 | 2026-12-14 | At high USER zoom (Ctrl+ to 1.25/1.5) the playlist card collapsed to a sliver — every title wrapped one character per line ("0 1 C ò L ả…") and at 1.5 the card was cut off the right edge | the card keeps a real minimum width (two-column) and the layout switches to a single column (R13) when the LOGICAL width (window ÷ applied scale) is narrow — never squeezed; checks at zoom 0.8/1/1.25/1.5 × every size: no per-character word break (`noBrokenWords`), card ≥ its minimum or full-width (`cardWidthAtLeast`), titles ≤ 2 visible lines, no viewport overflow |

Add a row for every new bug, the same day it is found, with its check.

**R20 automated checks:** Rust unit tests `dop_restore::tests::*` (arm → persist → read-back →
clear round-trip, default-endpoint id, corrupt record ignored) prove the disk record; the
component test `settings.test.tsx` ("'No' keeps PCM…") asserts the Test DoP flow **arms** the
restore (persists the pre-test volume) BEFORE it lowers the volume and **disarms** it after a clean
restore. Startup + `RunEvent::Exit` both call `dop_restore::restore_if_armed` (crash/abrupt-close
recovery).

## Basic UI rules checked proactively (do not wait for Hoai to find them)
Hoai (2026-12-13): "I cannot screenshot bug after bug — these are basic and must not happen again."
Every UI run must also pass a **heuristic audit** before reporting done, not just the R-rows:
- **App shell:** one title bar (drag area + window controls top-right) and one app frame at every
  size; transport/now-playing controls stay in a predictable top or bottom bar; nothing moves into a
  different region when the window shrinks except by a defined breakpoint rule.
- **Layout grid:** one spacing scale (e.g. 4/8 px), shared margins, aligned left/right edges, equal
  gutters, consistent card radii; alignment checked automatically (edge positions of siblings).
- **Text:** no overflow, no clipping, ellipsis + tooltip for long text, ≤ 2 lines for titles,
  min 11 px at 100 %, Vietnamese/long-title fixtures.
- **Controls:** hit targets ≥ 24 px (≥ 32 px for primary), visible hover/focus/active/disabled
  states, keyboard reachable, consistent button styles; destructive actions confirmed.
- **Feedback:** every change shows its state (Apply/unsaved, toast, badge); every long action shows
  progress and can be cancelled; errors are human-readable.
- **Responsiveness:** behaviour defined for every breakpoint; no horizontal scroll; one scroll
  container per region; images/SVG scale with aspect kept.
- **Accessibility:** axe-core run on every screen (contrast, labels, roles), 0 serious/critical.
- **Visual regression:** approved baseline screenshots (Playwright `toHaveScreenshot`) for every
  screen × breakpoint; any diff must be reviewed, never auto-accepted.
- **External guideline audit:** run the Web Interface Guidelines review (vercel-labs
  web-interface-guidelines, via the `web-design-guidelines` skill) on the UI code; fix violations.
