// Appearance preferences that the user chooses in Settings → Appearance and that
// the app applies instantly (no restart): the feature-menu style and the two
// quality-chart styles. Persisted in localStorage (the same store the zoom and
// sidebar state use), so the choice survives a restart in the real app too — the
// WebView2 profile keeps localStorage across launches. These are view
// preferences, applied live, separate from the audio/engine settings that go
// through the Rust settings file with the pending/Apply flow (R14).

export type MenuStyle = "m1" | "m2" | "m3";
// Per-track hero chart: A1 smooth spectrogram, A2 average spectrum, A3 freq+bit ruler.
export type TrackChart = "a1" | "a2" | "a3";
// Library headline chart: B1 verdict donut, B2 declared-vs-real scatter, B3 worst-first list.
export type LibChart = "b1" | "b2" | "b3";

export type Appearance = { menu: MenuStyle; trackChart: TrackChart; libChart: LibChart };

// design-005 recommended defaults (Hoai 2026-12-13, roadmap commit 25aeb43):
// menu M1 header icon bar; per-track A2 average spectrum + A3 ruler summary;
// library B1 donut + B3 worst-first list.
export const DEFAULT_APPEARANCE: Appearance = { menu: "m1", trackChart: "a2", libChart: "b1" };

const KEYS = { menu: "tt.menuStyle", trackChart: "tt.trackChart", libChart: "tt.libChart" } as const;

const read = (k: string, d: string): string => {
  try {
    return localStorage.getItem(k) ?? d;
  } catch {
    return d;
  }
};
const write = (k: string, v: string): void => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage unavailable */
  }
};

const isMenu = (v: string): v is MenuStyle => v === "m1" || v === "m2" || v === "m3";
const isTrack = (v: string): v is TrackChart => v === "a1" || v === "a2" || v === "a3";
const isLib = (v: string): v is LibChart => v === "b1" || v === "b2" || v === "b3";

/** The persisted appearance, falling back to the defaults for anything unset/corrupt. */
export function loadAppearance(): Appearance {
  const menu = read(KEYS.menu, DEFAULT_APPEARANCE.menu);
  const trackChart = read(KEYS.trackChart, DEFAULT_APPEARANCE.trackChart);
  const libChart = read(KEYS.libChart, DEFAULT_APPEARANCE.libChart);
  return {
    menu: isMenu(menu) ? menu : DEFAULT_APPEARANCE.menu,
    trackChart: isTrack(trackChart) ? trackChart : DEFAULT_APPEARANCE.trackChart,
    libChart: isLib(libChart) ? libChart : DEFAULT_APPEARANCE.libChart,
  };
}

/** Persist a changed appearance field. Applied instantly by the caller. */
export function saveAppearance(patch: Partial<Appearance>): void {
  if (patch.menu) write(KEYS.menu, patch.menu);
  if (patch.trackChart) write(KEYS.trackChart, patch.trackChart);
  if (patch.libChart) write(KEYS.libChart, patch.libChart);
}
