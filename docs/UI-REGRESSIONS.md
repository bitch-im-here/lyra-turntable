# UI regression catalog (mandatory for every feature)

Every UI bug Hoai or the controller has found becomes a **permanent test case** here. Each case
must be covered by an automated check in the real-app suite (`tests/ui/real-app/`) and/or the
browser matrix, and run for **every screen and every feature** (existing and future), at every
window size in the matrix (min, 1040x724, 1280x800, 1440x900, ~1500x1080, 1920x1080, maximized)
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

Add a row for every new bug, the same day it is found, with its check.
