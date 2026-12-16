// The feature menu's entries (design-005 MenuOptions / MainWithMenu). Eight
// features reachable from the menu; opening one swaps the right panel while the
// deck column stays. The amber on-dot is driven per-feature by App (e.g. EQ on).
//
// Keyboard shortcuts (design notes, open question 7): keys `1`–`7` for the first
// seven features and `,` for Settings, active only when no text input is focused;
// `Esc` always returns to the playlist. Crossfeed, ReplayGain and Signal path are
// wired to the engine (dsp-ui-001); their panels live in `src/dsp/`.

import type { IconKey } from "./icons";

/** Which panel occupies the right column. `playlists` is the default playlist card. */
export type PanelId =
  | "playlists"
  | "equalizer"
  | "crossfeed"
  | "replaygain"
  | "signalpath"
  | "quality"
  | "library"
  | "soulseek"
  | "settings";

export type Feature = {
  id: PanelId;
  label: string;
  icon: IconKey;
  /** Single-character keyboard shortcut (shown in tooltips), or null for none. */
  shortcut: string | null;
  /** `true` until feat-engine-002 merges the backend; opens a "coming soon" panel. */
  comingSoon?: boolean;
};

export const FEATURES: Feature[] = [
  { id: "equalizer", label: "Equalizer", icon: "equalizer", shortcut: "1" },
  { id: "crossfeed", label: "Crossfeed", icon: "crossfeed", shortcut: "2" },
  { id: "replaygain", label: "ReplayGain", icon: "replaygain", shortcut: "3" },
  { id: "signalpath", label: "Signal path", icon: "signalpath", shortcut: "4" },
  { id: "quality", label: "Quality", icon: "quality", shortcut: "5" },
  { id: "library", label: "Library", icon: "library", shortcut: "6" },
  { id: "playlists", label: "Playlists", icon: "playlists", shortcut: "7" },
  // Soulseek — opens the one self-contained Soulseek screen (Search · Downloads ·
  // Settings), off by default. No keyboard shortcut (8 would collide with nothing,
  // but the dock + click is the entry point; keep "," for the app's own Settings).
  { id: "soulseek", label: "Soulseek", icon: "soulseek", shortcut: "8" },
  { id: "settings", label: "Settings", icon: "settings", shortcut: "," },
];

/** Map a pressed key to the feature it opens, or undefined. */
export function featureForKey(key: string): Feature | undefined {
  return FEATURES.find((f) => f.shortcut === key);
}
