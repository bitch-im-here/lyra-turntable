import type { PlayerView } from "./backend/PlayerBackend";
import { Turntable } from "./Turntable";
import { CassetteDeck } from "./CassetteDeck";
import { VuMeter } from "./VuMeter";
import { LedMeter } from "./LedMeter";
import { NowPlaying } from "./NowPlaying";
import { DEFAULT_PLAYER, type PlayerPrefs } from "./player";

// The shared Lyra left column (feat-ui-002, approved design-left-column.md):
// stereo VU meters on top, the deck in the middle, the "Now playing" card below.
// Reused on every screen that shows the deck (main player, EQ, settings) so the
// left column is identical everywhere.

const fmt = (s: number) => {
  if (!isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = Math.floor(s % 60);
  return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(x).padStart(2, "0");
};

// Short source format for the card's middle slot, from the engine badge string
// ("FLAC 24/96 → 24/96 ✓" -> "FLAC 24/96"). Falls back to the whole badge.
function shortFormat(badge: string | null | undefined): string {
  if (!badge) return "";
  const arrow = badge.indexOf("→");
  const head = (arrow >= 0 ? badge.slice(0, arrow) : badge).trim();
  return head.replace(/^Processed · /, "");
}

export function DeckColumn({
  p,
  vuOn = true,
  volumeLocked,
  player = DEFAULT_PLAYER,
}: {
  p: PlayerView;
  vuOn?: boolean;
  volumeLocked?: boolean;
  // ui-007: which player (turntable / cassette), cassette colourway and meter style.
  player?: PlayerPrefs;
}) {
  const playing = p.state === "playing";
  const frac = p.duration > 0 ? Math.min(1, p.position / p.duration) : 0;
  // "Up next": the row after the currently playing one in the shown playlist.
  const next = p.current >= 0 && p.current + 1 < p.list.length ? p.list[p.current + 1] : null;
  // Metering rests the needles unless we are actually playing PCM-decoded audio.
  const lvl = p.level;
  const active = playing && !!lvl;

  return (
    <>
      {vuOn &&
        (player.meters === "led" ? (
          <LedMeter levelL={lvl?.peakL ?? 0} levelR={lvl?.peakR ?? 0} active={active} />
        ) : (
          <VuMeter levelL={lvl?.peakL ?? 0} levelR={lvl?.peakR ?? 0} active={active} />
        ))}
      {player.style === "cassette" ? (
        <CassetteDeck p={p} colour={player.colour} volumeLocked={volumeLocked} />
      ) : (
        <Turntable p={p} volumeLocked={volumeLocked} />
      )}
      <NowPlaying
        title={p.track?.title || (p.connected ? "Nothing playing" : "Starting…")}
        artist={p.track?.artist ?? ""}
        album={p.track?.album ?? ""}
        elapsed={fmt(p.position)}
        total={fmt(p.duration)}
        format={shortFormat(p.format)}
        pct={frac}
        nextTitle={next?.title ?? null}
        nextArtist={next?.artist || null}
        seekable={p.duration > 0}
        onSeek={(f) => p.duration && p.seek(f * p.duration)}
        playing={playing}
        onPrev={p.prev}
        onPlayPause={p.playPause}
        onNext={p.next}
      />
    </>
  );
}
