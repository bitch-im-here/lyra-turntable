# Flow: Player Deck, Cassette Styling, Dock & Themes

## Key Files
- Left deck components: `src/features/player-deck/{DeckColumn.tsx,Turntable.tsx,CassetteDeck.tsx,VuMeter.tsx,LedMeter.tsx,VolumeKnob.tsx,Badge.tsx,NowPlaying.tsx,playerPrefs.ts,deck.css}`
- Bottom feature dock: `src/features/feature-dock/{FeatureMenu.tsx,features.ts,icons.tsx,dock.css}`
- Themes & shared tokens: `src/app/styles/{tokens.css,base.css}`, `src/shared/ui/{Button,DockItem,MetricTile,SignalBadge,TrackRow,Dropdown,Popover,ds.css}`

## Visual Skins & Meters
- **Player Styles (`PlayerStyle`):**
  - `turntable` (`Turntable.tsx`): enlarged `616×460` plinth (`R_PLATTER=206`, `R_VINYL=194`, `R_LABEL=66`), dual finishes (`walnut` **Walnut & Brass** default matching the VU plinth, or `obsidian` **Obsidian & Silver**), spinning vinyl record (`33`/`45` switch, live album art center label, animated tonearm angle), groove-click seek, inline `Badge` pill, and `VolumeKnob`.
  - `cassette` (`CassetteDeck.tsx`): recessed hardware bay occupying ~80% of fascia width with dual colorway palettes:
    - `black` key → **Burgundy & cream** (`#f4ede0` milky cream shell, `#8b1e1a` deep burgundy center band, cream lettering, metallic tape bridge, dark fascia frame).
    - `orange` key → **Orange** retro accent on satin slate shell.
- **Meter Styles (`MeterStyle`):**
  - `vu` (`VuMeter.tsx`): damped analog stereo needle dials with warm active tungsten wash driven by live `meter` events (Native engine) or Windows `IAudioMeterInformation` (`endpoint_meter_get` in `volume.rs` for `FoobarBackend`).
  - `led` (`LedMeter.tsx`): 24-segment green/amber/red stereo LED bar meters + white peak hold cap, calibrated to its `-40..+3 dB` scale (`ledLevelToFraction`).
- **Multi-Mount SVG Isolation Rule:**
  - `DeckColumn` renders inside both `.shell` and the `Equalizer` overlay (`Equalizer.tsx`).
  - `Turntable`, `CassetteDeck`, `VuMeter`, `LedMeter`, and `VolumeKnob` all use React `useId()` prefixes for every SVG `<linearGradient>`, `<radialGradient>`, `<filter>`, and `<clipPath>` so switching onto Equalizer never collides on defs IDs.

## Color Themes & Navigation Dock
- **Themes (`ThemeMode`):** `Warm Cream (Light)` (`:root` CSS tokens in `tokens.css`) and `Dark Walnut` (`[data-core-colours="Dark"]` on `.appframe` via `data-core-colours` attribute), persisted immediately via `appearance.ts`.
- **Feature Dock (`FeatureMenu`):** Bottom toolbar (`.featmenu-m2`) hosting 9 views (`Equalizer`, `Crossfeed`, `ReplayGain`, `Signal path`, `Quality`, `Library`, `Playlists`, `Soulseek`, `Settings`) with live amber `"on"` indicator dots when EQ, Crossfeed, or ReplayGain are active.

## Gallery References
- Light Turntable: `../../docs/images/hero.png` (`compact.png` when collapsed)
- Dark Walnut Turntable: `../../docs/images/dark-walnut.png`
- Cassette Burgundy & cream: `../../docs/images/cassette.png` (Light), `../../docs/images/cassette-dark.png` (Dark Walnut), `../../docs/images/cassette-compact.png` (Collapsed)
- Cassette Retro Orange + VU: `../../docs/images/cassette-orange.png`
