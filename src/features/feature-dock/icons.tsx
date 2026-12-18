// Hand-drawn stroke SVG icons for the feature menu (design-005: no fonts, emoji or
// brand logos — stroke icons that match the engraved-metal turntable look). Each is
// a 24×24 viewBox, `stroke: currentColor`, `fill: none`, so the menu colours it via
// CSS for active / idle / on states.

import type { ReactNode } from "react";

export type IconKey =
  | "equalizer"
  | "crossfeed"
  | "replaygain"
  | "signalpath"
  | "quality"
  | "library"
  | "playlists"
  | "soulseek"
  | "settings";

const P = (d: string): ReactNode => <path d={d} />;

const PATHS: Record<IconKey, ReactNode> = {
  // Three faders at different levels (equalizer).
  equalizer: (
    <>
      <path d="M6 4v16M12 4v16M18 4v16" />
      <path d="M3 9h6M9 14h6M15 7h6" />
    </>
  ),
  // Two ears / crossing arrows (crossfeed: L↔R blend).
  crossfeed: (
    <>
      <path d="M4 7h7l4 10M20 7h-7l-4 10" />
      <circle cx="4" cy="7" r="1.2" />
      <circle cx="20" cy="7" r="1.2" />
    </>
  ),
  // Level meter with a target line (replaygain: loudness normalisation).
  replaygain: (
    <>
      <path d="M12 3a9 9 0 0 1 9 9H3a9 9 0 0 1 9-9Z" />
      <path d="M12 12l5-4" />
      <path d="M3 16h18" />
    </>
  ),
  // Signal flowing through stages (signal path).
  signalpath: (
    <>
      <circle cx="5" cy="12" r="2" />
      <circle cx="19" cy="12" r="2" />
      <path d="M7 12h3l2-4 2 8 1-4h2" />
    </>
  ),
  // Spectrum bars inside a frame (audio quality).
  quality: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M7 16v-4M11 16V8M15 16v-6M19 16v-3" />
    </>
  ),
  // Stacked album spines (library).
  library: (
    <>
      <path d="M5 4v16M9 4v16" />
      <path d="M13 5l4 1-3 15-4-1" />
      <path d="M4 20h7" />
    </>
  ),
  // List rows with a play marker (playlists).
  playlists: (
    <>
      <path d="M4 7h11M4 12h11M4 17h6" />
      <path d="M18 13l3 2-3 2z" />
    </>
  ),
  // Soulseek — ORIGINAL icon (no brand logo, design-007): two peer nodes feeding a
  // download arrow into a tray. Reads as "pull music from the peer network".
  // (Drawn on the 22-grid in design-007, shifted +1 to centre in this 24 viewBox.)
  soulseek: (
    <>
      <circle cx="5.5" cy="6" r="1.7" />
      <circle cx="18.5" cy="6" r="1.7" />
      <path d="M5.5 7.7l6.5 4.3 6.5-4.3" />
      <path d="M12 9.5v8" />
      <path d="M8.7 14.2L12 17.5l3.3-3.3" />
      <path d="M5.5 20h13" />
    </>
  ),
  // Gear (settings).
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" />
    </>
  ),
};

/** Render the stroke icon for `name`. Colour and size come from CSS/the parent. */
export function MenuIcon({ name, size = 20 }: { name: IconKey; size?: number }) {
  return (
    <svg
      className="featmenu-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name] ?? P("M4 4h16v16H4z")}
    </svg>
  );
}
