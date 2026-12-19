// Player-style preferences (ui-007 / design-006): the left-column player is either the
// Turntable (default) or the Cassette deck, with a colourway (cassette only) and a meter
// style (needle VU or segmented LED). These are a COSMETIC SKIN for the left column — the
// decode → output path and the bit-perfect badge are untouched (per the "never change the
// audio path" rule).
//
// Unlike the instant-apply Appearance prefs (menu + charts), these follow the Settings
// Apply/Cancel flow and are persisted in the Rust settings file (settings.json), next to
// the audio/engine settings — so they round-trip through `settings_get`/`settings_set`
// like `vuMeters`. The `tt.settings` localStorage mirror lets App read the saved choice
// synchronously on first paint (no turntable→cassette flash), confirmed async afterwards.

export type PlayerStyle = "turntable" | "cassette";
// Cassette colourway (ui-007, Hoai 2026-12-16 01:41): a flat saturated ORANGE band
// (default) or a black band with red lettering. The cream-label variant was dropped.
export type CassetteColour = "orange" | "black";
export type TurntableColour = "walnut" | "obsidian";
export type MeterStyle = "vu" | "led";

export type PlayerPrefs = {
  style: PlayerStyle;
  colour: CassetteColour;
  turntableColour: TurntableColour;
  meters: MeterStyle;
};

import { SETTINGS_KEY } from "../../shared/api/tauri";
import { storage } from "../../shared/lib/storage";

// Fresh install: the turntable with needle VU (unchanged from before ui-007).
export const DEFAULT_PLAYER: PlayerPrefs = { style: "turntable", colour: "orange", turntableColour: "walnut", meters: "vu" };

const isStyle = (v: unknown): v is PlayerStyle => v === "turntable" || v === "cassette";
const isColour = (v: unknown): v is CassetteColour => v === "orange" || v === "black";
const isTurntableColour = (v: unknown): v is TurntableColour => v === "walnut" || v === "obsidian";
const isMeters = (v: unknown): v is MeterStyle => v === "vu" || v === "led";

/** Coerce any loaded object into a valid PlayerPrefs, falling back to the defaults. */
export function normalizePlayer(s: {
  playerStyle?: unknown;
  cassetteColour?: unknown;
  turntableColour?: unknown;
  meterStyle?: unknown;
}): PlayerPrefs {
  return {
    style: isStyle(s.playerStyle) ? s.playerStyle : DEFAULT_PLAYER.style,
    colour: isColour(s.cassetteColour) ? s.cassetteColour : DEFAULT_PLAYER.colour,
    turntableColour: isTurntableColour(s.turntableColour) ? s.turntableColour : DEFAULT_PLAYER.turntableColour,
    meters: isMeters(s.meterStyle) ? s.meterStyle : DEFAULT_PLAYER.meters,
  };
}

/** Synchronous first guess from the localStorage settings mirror (before settings_get). */
export function readPlayerSync(): PlayerPrefs {
  const parsed = storage.getJson<Record<string, unknown> | null>(SETTINGS_KEY, null);
  return parsed ? normalizePlayer(parsed) : { ...DEFAULT_PLAYER };
}
