import type { PlayerView } from "../../entities/playback";
import { Turntable } from "./Turntable";
import { CassetteDeck } from "./CassetteDeck";
import { VuMeter } from "./VuMeter";
import { LedMeter } from "./LedMeter";
import { NowPlaying } from "./NowPlaying";
import { DEFAULT_PLAYER, type PlayerPrefs } from "./playerPrefs";
import { fmt } from "../../shared/lib/format";

// The shared Lyra left column (feat-ui-002, approved design-left-column.md):
// stereo VU meters on top, the deck in the middle, the "Now playing" card below.
// Reused on every screen that shows the deck (main player, EQ, settings) so the
// left column is identical everywhere.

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
  // "Up next": next loop pass of the current track while repeating, otherwise the following row.
  const cur = p.current >= 0 && p.current < p.list.length ? p.list[p.current] : null;
  const activeLoop = p.loopPass && p.loopPass.index === p.current ? p.loopPass : null;
  const repeatingNext = p.state !== "stopped" && !!cur && !!activeLoop && activeLoop.pass < activeLoop.total;
  const next = repeatingNext ? cur : p.current >= 0 && p.current + 1 < p.list.length ? p.list[p.current + 1] : null;
  const nextTitle = next
    ? repeatingNext && activeLoop
      ? `${next.title} (${activeLoop.pass + 1}/${activeLoop.total})`
      : next.title
    : null;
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
        <Turntable p={p} colour={player.turntableColour} volumeLocked={volumeLocked} />
      )}
      <NowPlaying
        title={p.track?.title || (p.connected ? "Nothing playing" : "Starting…")}
        artist={p.track?.artist ?? ""}
        album={p.track?.album ?? ""}
        elapsed={fmt(p.position)}
        total={fmt(p.duration)}
        format={shortFormat(p.format)}
        pct={frac}
        nextTitle={nextTitle}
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
