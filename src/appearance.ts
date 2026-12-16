// Appearance preferences that the user chooses in Settings → Appearance and that
// the app applies instantly (no restart): the two quality-chart styles. Persisted
// in localStorage (the same store the sidebar state uses), so the choice survives a
// restart in the real app too — the WebView2 profile keeps localStorage across
// launches. These are view preferences, applied live, separate from the
// audio/engine settings that go through the Rust settings file with the
// pending/Apply flow (R14).
//
// ux-008 (Hoai 2026-12-16): the feature-menu style is no longer a choice — the app
// always uses the Bottom dock (M2). The old `tt.menuStyle` key (m1/m2/m3) is simply
// ignored now; a stored m1/m3 value loads with no error and the app renders M2.
// Per-track hero chart: A1 smooth spectrogram, A2 average spectrum, A3 freq+bit ruler.
export type TrackChart = "a1" | "a2" | "a3";
// Library headline chart: B1 verdict donut, B2 declared-vs-real scatter, B3 worst-first list.
export type LibChart = "b1" | "b2" | "b3";

export type Appearance = { trackChart: TrackChart; libChart: LibChart };

// design-005 recommended defaults (Hoai 2026-12-13, roadmap commit 25aeb43):
// per-track A2 average spectrum + A3 ruler summary; library B1 donut + B3 worst-first list.
export const DEFAULT_APPEARANCE: Appearance = { trackChart: "a2", libChart: "b1" };

const KEYS = { trackChart: "tt.trackChart", libChart: "tt.libChart" } as const;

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

const isTrack = (v: string): v is TrackChart => v === "a1" || v === "a2" || v === "a3";
const isLib = (v: string): v is LibChart => v === "b1" || v === "b2" || v === "b3";

/** The persisted appearance, falling back to the defaults for anything unset/corrupt.
 *  The legacy `tt.menuStyle` key is intentionally not read — the menu is always M2. */
export function loadAppearance(): Appearance {
  const trackChart = read(KEYS.trackChart, DEFAULT_APPEARANCE.trackChart);
  const libChart = read(KEYS.libChart, DEFAULT_APPEARANCE.libChart);
  return {
    trackChart: isTrack(trackChart) ? trackChart : DEFAULT_APPEARANCE.trackChart,
    libChart: isLib(libChart) ? libChart : DEFAULT_APPEARANCE.libChart,
  };
}

/** Persist a changed appearance field. Applied instantly by the caller. */
export function saveAppearance(patch: Partial<Appearance>): void {
  if (patch.trackChart) write(KEYS.trackChart, patch.trackChart);
  if (patch.libChart) write(KEYS.libChart, patch.libChart);
}
