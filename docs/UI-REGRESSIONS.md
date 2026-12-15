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
| R23 | 2026-12-14 | Default window with the M3 icon rail: playlist card collapsed, the drawer handle "›" stranded on the window's right edge and cut in half by the frame border, big empty band on the right (B1) | the drawer pull-tab is ALWAYS fully inside the app frame and hit-testable at any size/menu style (`drawerInsideWindow`); when the card is collapsed the bounded deck+drawer group is centred (no one-sided empty band, R8) |
| R24 | 2026-12-14 | Narrow window with the M3 rail: the playlist card slid UNDER the rail, its left side clipped ("pped", "othing playing", "fault Playlist") (B2) | no shell content (card title/kicker/rows, plhead, now-playing, feature title) overlaps the fixed rail at any width/zoom (`notCoveredByMenu`); the M2 dock keeps bottom clearance so every row can scroll clear (`dockClearance`) — checked for M1/M2/M3 |
| R25 | 2026-12-14 | Quality → Library: scan results lost when switching panels and on restart; the panel fell back to the empty "Scan your music" state though verdicts are cached in analysis.sqlite (B3) | cached `(path, verdict)` rows are reloaded on mount (`quality_cached_results`, read-only); results survive a panel switch AND a restart (component test + B3 journey); empty cache → first-run empty state |
| R26 | 2026-12-14 | Adding a FOLDER added one item named after the folder instead of the audio files inside it; same for drag-drop of a folder / mixed files+folders (B4) | a folder path is expanded to its audio files (recursive, supported formats only, natural sort, non-audio skipped, dedup); a directory is NEVER a playable item (Rust `expand_tests`, B4 journey, drag-drop fixture) — for every panel/menu style |
| R27 | 2026-12-14 | Playing a folder item showed the raw toast "Cannot play: i/o error: Access is denied. (os error 5)" (B5) | no toast/status ever shows a raw OS/Rust/endpoint error (`noRawError`); file errors are humanised (access denied / missing / is-a-directory / generic) and the engine skips to the next track; a folder never becomes playable (R26) |
| R28 | 2026-12-14 | Playlist picker showed "Playlist 2 · 0" while one row was listed — count and list disagreed (B6) | the picker's "Title · N" count always equals the rows shown, after any add/remove/clear/folder-add (`countsMatchRows`) — checked after every journey step |
| R29 | 2026-12-14 | Headphones plugged in but sound stayed on the laptop speakers: changing the output device in Settings + Apply did NOT move the running stream — the engine opens its device once at start, so a device/mode/DSD change only took effect on the next restart (A1) | changing the output device / mode / DSD and pressing Apply RE-OPENS the native stream immediately on the new endpoint, **keeping the current track + position** (`reopenOutput`); the UI shows the endpoint actually playing ("Playing on …", from `engine_status.openDeviceId` / the signal path, NOT the saved setting); "Default device" follows the Windows default live (`OnDefaultDeviceChanged` → re-open); a chosen endpoint that disappears falls back and RETURNS when it reappears; the Windows default is never changed. **Proof that the SOUND moved** (not just that the setting saved — Hoai's bug had the setting saved while sound stayed on the old device): real-app `device-switch.spec.ts` plays a tone on VB-CABLE A, switches to B via the real Settings UI, and asserts `engine_status.openDeviceId` flipped A→B with position KEPT (past where it was, not restarted at 0) AND verifies INDEPENDENTLY from the Windows side (`tools/cc/endpoint_session.ps1`, `IAudioSessionManager2`) that turntable.exe's active render session moved to B and off A. Unit layers: Rust `devicewatch::tests::*` (fixed vs default-follow policy), `settings-panel.test.tsx` (Apply fires `onOutputApply` only when output changed), `native-backend.test.ts`. Default-follow is covered by the unit tests only — a test must never change the Windows default. |
| R30 | 2026-12-14 | Side rail (M3) / bottom dock (M2) sat ON TOP of panel content: with the Equalizer open the rail overlapped the VU + turntable + Now-playing (left parts clipped: "mmer", "Hisaishi", "PLAYING", PREV hidden). B2/R24 was fixed for the main shell, not the full-frame panels (A2) | no panel content is ever under the fixed rail/dock — for EVERY panel (EQ, Crossfeed, ReplayGain, Signal path, Quality, Library, Playlists, Settings) × M1/M2/M3 × size × zoom (`notCoveredByMenu` extended to `.eq-overlay` and feature panels; the menu-style class also lives on `.appframe` so the EQ overlay clears the rail/dock) |
| R31 | 2026-12-14 | Settings footer ("All changes saved", Reset, Apply) was cut by the bottom edge at Hoai's window size / high zoom — Apply only half visible (A3) | the Settings footer is ALWAYS fully visible: the panel is the single scroll container and the Apply bar is `position: sticky; bottom: 0`, so the body scrolls under it and it never overflows the panel (`footerFullyVisible` across size × zoom, incl. short heights) |
| R32 | 2026-12-14 | Side rail: Playlists stayed highlighted (active) while the playlist card was collapsed — the lit item did not reflect what was shown (A4) | the active menu item reflects what is actually shown: Playlists is active only while the card is open; collapsing it (drawer handle) deactivates it; clicking it re-opens + re-activates the card; no large empty band in the collapsed state (R8/R23) (`menuActiveMatchesShown`) |
| R33 | 2026-12-14 | Non-WAV fixture rows (.flac/.mp3/.m4a/.dsf) showed no duration in the real-app shots — the fixtures were EMPTY stubs (Hoai's real FLAC shows 3:56, so the metadata path is fine) (A5) | journey fixtures are REAL short encoded audio (`writeAudio`: ffmpeg FLAC/MP3/M4A, pure-JS WAV/DSF), so every listed track shows a real duration; a listed audio row never has a blank duration when its file is real (`durationsPresent` in the T4 fixture check) |
| R34 | 2026-12-15 | Scaling the window up/down did NOT keep proportions: elements moved relative to each other, the right margin changed, the drawer handle "›" floated far from the deck in empty space, and at smaller sizes a panel (Library/Quality) slid OVER the turntable (ux-005 #1) | every screen is a FIXED design composition scaled uniformly (`scale = min(w/W, h/H)`) and centred, with even margins in the app's own opaque background — so elements NEVER reflow, overlap or change relative position at any window size or zoom. Relative-geometry invariant (`frameSnapshot`/`expectFramesStable`, `tests/ui/e2e/proportional.spec.ts` in the BROWSER layer AND `tests/ui/real-app/proportional-real.spec.ts` in the REAL exe — mandatory in both): for the anchor set (VU, deck, now-playing card, playlist card/panel, drawer handle, menu) the rects (relative to the deck, divided by the stage scale) are identical (±2 logical px; box HEIGHT, which is text-content driven, gets ±7) across the size matrix (min 800×680/short/1280×800/1520×1080/1920×1080/2560×1440) × zoom (0.8/1/1.25/1.5); left/right margins equal (±2 px); nothing overlaps another anchor; nothing is clipped or under the M2 dock/M3 rail; the drawer handle is attached to its card (gap ≤ 4 px). For main + every panel (EQ/Settings/Quality/Library; the coming-soon panels share the feature composition) × M1/M2/M3 × drawer open/collapsed; and the same per-state check (`frameOk`) runs after EVERY step of the T2 random walk |
| R35 | 2026-12-15 | The turntable + VU meters were too small compared with the Now-playing bar and the design frame (ux-005 #2) | the deck + VU dominate the left column as in the design: `deckVuDominates` asserts the (VU + deck) height is ≥ the design ratio (~0.70) of the left column's content stack (VU + deck + now-playing); the now-playing card is secondary |
| R36 | 2026-12-15 | A playlist row with a cached quality verdict showed no at-a-glance quality (ux-005 #3) | each playlist row whose file has a cached verdict shows a small colour-coded pill (same palette as the Library legend) before the duration, tooltip = reason; no pill for a not-yet-analysed file; the pill sits in its own grid column so a row never wraps MORE because of it (`verdictPillNoExtraWrap`); component tests `app-playlist.test.tsx` (present/absent + colour + tooltip), Rust `cache::tests::list_verdicts_with_reason_*` |
| R37 | 2026-12-15 | Device loss/return behaviour (Hoai's decision): unplug mid-play must PAUSE keeping position; Play while gone must play on an available device; the chosen device returning must switch to it and keep playing; plugging back while paused must resume on it; "Playing on" always correct (ux-005 #4) | (1) a device pulled mid-stream PAUSES keeping position — not stop/error (engine `control::device_loss_tests`, frontend `deviceLost` → paused); (2) Play while gone re-opens on an available device via fallback (`playPause` routes through `reopenOutput` when auto-paused; engine `resolve_device` fallback, R5); (3)/(4) the saved device returning re-opens on it and resumes (`deviceReturned` → `resumeOnSavedDevice`, whether paused or playing on the fallback); the Windows default is NEVER changed. Policy unit tests `devicewatch::tests::*`; component tests `app-playlist.test.tsx` (cases 1/2/4); real-app via the `devicewatch_inject` notifier seam (never disables a real device) |

| R38 | 2026-12-15 | In the letterboxed state the window controls (−/□/×) and title bar were INSIDE the scaled canvas — on a non-design window aspect they sat in from the corner and shrank with the scale, instead of at the window's own top-right (controller review-1 #4) | the title bar is WINDOW-LEVEL: it spans the full window width (the drag region) at the window top, with the −/□/× controls at the window's top-right CORNER — NOT inside the scaled stage; the scaled proportional canvas sits below it, centred with even margins (`responsive.spec` asserts `barFull` + `closeToWinRight < 44` + stage below the bar, across the size matrix) |

| R39 | 2026-12-15 | Exploratory (review-2 #5): with a 500+ row playlist + the M2 bottom dock, the under-menu check flagged `.list .t under the M2 dock` — but those were rows SCROLLED OFF the list's `overflow:auto` viewport (still have a getBoundingClientRect far down the page, not actually visible). A test-check false-positive, not an app bug — the real layout clears the dock | the under-menu checks (`frameSnapshot`/`frameOk` and `notCoveredByMenu`) now EXCLUDE any element scrolled out of its scroll/clip ancestor's viewport (`onScreen`), so a long list never false-positives; the exploratory `exploratory.spec.ts` Level 2 (500+ rows, counts match, layout holds, scrolled) and Level 4 (fast menu switch to M2 while playing, with the big list) are the regression |

Add a row for every new bug, the same day it is found, with its check.

**ux-005 proportional scaling supersedes the single-column aspects of R8/R11/R13/R21/R22/R23/R24.**
Those rows described (and guarded) the OLD responsive layout, which reflowed to a single column /
shrank the deck / capped-and-centred the frame below the design size. ux-005 #1 replaced all of that
with ONE fixed composition scaled uniformly to fit (R34): there is no single-column mode, nothing
reflows, and the deck never shrinks independently — so the behaviours those rows forbade (sliver
card, broken words, crop at the top, empty bands, stranded drawer handle, card under the rail) cannot
occur by construction, and are now covered by R34's `relativeGeometryStable` + `deckVuDominates` +
`noClip`/`notCoveredByMenu` across the full matrix (`tests/ui/e2e/proportional.spec.ts`). The old
checks were updated for the stage model (normalised by `--ui-scale`, measured against `.stage`); the
`cardWidthAtLeast`/`noBrokenWords` guards still run at every zoom and the "narrow window" check now
asserts the deck + card stay side-by-side (no reflow) with even margins.

**R23–R28 automated checks (fix-ux-003):** the shared invariants `drawerInsideWindow`,
`notCoveredByMenu`, `dockClearance`, `countsMatchRows`, `noRawError` (in
`tests/ui/real-app/layout-checks.ts`) run after EVERY step of the model-based monkey walk and in
the pairwise matrix and directed B1–B6 journeys (`tests/ui/e2e/journeys.spec.ts`,
`npm run test:journeys`), across menu styles M1/M2/M3 × the size matrix × zoom. Root-cause unit
tests: Rust `library::expand_tests::*` (folder → files, never a dir item, natural sort, dedup) and
`engine::device_fallback::raw_os_io_errors_never_reach_the_user` (B4/B5/B7-R27), `cache::tests::
list_verdicts_*` + the `quality.test.tsx` restore test (B3/R25); the `app-playlist.test.tsx`
folder-add + count tests (B4/B6/R26/R28) and `native-backend.test.ts` humanise cases (B5/R27).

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
