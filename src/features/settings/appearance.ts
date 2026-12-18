import { storage } from "../../shared/lib/storage";

// Appearance preferences that the user chooses in Settings → Appearance and that
// the app applies instantly (no restart): the two quality-chart styles + Light/Dark theme.
// Per-track hero chart: A1 smooth spectrogram, A2 average spectrum, A3 freq+bit ruler.
export type TrackChart = "a1" | "a2" | "a3";
// Library headline chart: B1 verdict donut, B2 declared-vs-real scatter, B3 worst-first list.
export type LibChart = "b1" | "b2" | "b3";
export type ThemeMode = "light" | "dark";

export type Appearance = { trackChart: TrackChart; libChart: LibChart };

// design-005 recommended defaults (Hoai 2026-12-13, roadmap commit 25aeb43):
// per-track A2 average spectrum + A3 ruler summary; library B1 donut + B3 worst-first list.
export const DEFAULT_APPEARANCE: Appearance = { trackChart: "a2", libChart: "b1" };
export const DEFAULT_THEME: ThemeMode = "light";

const KEYS = { trackChart: "tt.trackChart", libChart: "tt.libChart", theme: "tt.theme" } as const;

const isTrack = (v: string): v is TrackChart => v === "a1" || v === "a2" || v === "a3";
const isLib = (v: string): v is LibChart => v === "b1" || v === "b2" || v === "b3";

/** The persisted appearance, falling back to the defaults for anything unset/corrupt.
 *  The legacy `tt.menuStyle` key is intentionally not read — the menu is always M2. */
export function loadAppearance(): Appearance {
  const trackChart = storage.get(KEYS.trackChart, DEFAULT_APPEARANCE.trackChart);
  const libChart = storage.get(KEYS.libChart, DEFAULT_APPEARANCE.libChart);
  return {
    trackChart: isTrack(trackChart) ? trackChart : DEFAULT_APPEARANCE.trackChart,
    libChart: isLib(libChart) ? libChart : DEFAULT_APPEARANCE.libChart,
  };
}

/** Persist a changed appearance field. Applied instantly by the caller. */
export function saveAppearance(patch: Partial<Appearance>): void {
  if (patch.trackChart) storage.set(KEYS.trackChart, patch.trackChart);
  if (patch.libChart) storage.set(KEYS.libChart, patch.libChart);
}

const isTheme = (v: string): v is ThemeMode => v === "light" || v === "dark";

export function loadTheme(): ThemeMode {
  const t = storage.get(KEYS.theme, DEFAULT_THEME);
  return isTheme(t) ? t : DEFAULT_THEME;
}

export function saveTheme(theme: ThemeMode): void {
  storage.set(KEYS.theme, theme);
}
