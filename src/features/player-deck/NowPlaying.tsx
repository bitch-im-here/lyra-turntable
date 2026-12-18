import { useRef } from "react";
import { S } from "../../shared/i18n";

// "Now playing" card for the left deck column (feat-ui-002, approved
// design-left-column.md). Inline styles are ported verbatim from the approved
// artboard so it matches pixel-for-pixel. The progress bar is a real seek
// control (click + drag), mirroring the sidebar seek bar.

export type NowPlayingProps = {
  title: string;
  artist: string;
  album: string;
  elapsed: string;
  total: string;
  format: string;
  pct: number; // 0..1 played fraction
  nextTitle: string | null;
  nextArtist: string | null;
  seekable: boolean;
  onSeek: (frac: number) => void;
  // Transport (ui-007 / design-006, Option A): PREV · PLAY/PAUSE · NEXT moved off the
  // deck plinth onto the title row of this card. Same cream-key look; the card gets no
  // extra height. Omitted (e.g. in a bare preview) hides the transport.
  playing?: boolean;
  onPrev?: () => void;
  onPlayPause?: () => void;
  onNext?: () => void;
};

// Transport icons (cream-key glyphs), drawn as small inline SVGs so the keys match the
// deck's old piano keys. 14×14 viewBox, stroked + filled in the key colour.
const ICONS = {
  prev: "M 14 1 L 5 7 L 14 13 Z M 3 1 L 3 13",
  play: "M 4 1 L 13 7 L 4 13 Z",
  pause: "M 4 1 L 4 13 M 10 1 L 10 13",
  next: "M 1 1 L 10 7 L 1 13 Z M 12 1 L 12 13",
} as const;

export function NowPlaying(props: NowPlayingProps) {
  const { title, artist, album, elapsed, total, format, pct, nextTitle, nextArtist, seekable, onSeek, playing, onPrev, onPlayPause, onNext } = props;
  const barRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const fracFrom = (clientX: number) => {
    const el = barRef.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width)));
  };
  const down = (e: React.PointerEvent) => {
    if (!seekable) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    dragging.current = true;
    onSeek(fracFrom(e.clientX));
  };
  const move = (e: React.PointerEvent) => {
    if (!dragging.current) return;
    onSeek(fracFrom(e.clientX));
  };
  const up = () => {
    dragging.current = false;
  };

  const sub = [artist, album].filter(Boolean).join(" · ");
  const upNext = nextTitle ? `Up next · ${nextTitle}${nextArtist ? ` — ${nextArtist}` : ""}` : "Up next · —";
  const pctStr = `${(Math.max(0, Math.min(1, pct)) * 100).toFixed(2)}%`;

  const hasTransport = !!(onPrev && onPlayPause && onNext);

  return (
    <div className="np-card">
      <div className="np-head">
        <div className="np-headtext">
          <p className="np-kicker mono">{S.nowPlayingLabel}</p>
          <p className="np-title">{title}</p>
          {sub && <p className="np-sub">{sub}</p>}
        </div>
        {hasTransport && (
          <div className="np-transport" role="group" aria-label="Transport">
            <button type="button" className="np-key" aria-label="Previous" onClick={onPrev}>
              <svg viewBox="0 0 16 14" aria-hidden="true"><path d={ICONS.prev} /></svg>
              <span className="np-key-lbl" data-k="PREV" aria-hidden="true" />
            </button>
            <button type="button" className="np-key np-key-main" aria-label={playing ? "Pause" : "Play"} onClick={onPlayPause}>
              <svg viewBox="0 0 16 14" aria-hidden="true"><path d={playing ? ICONS.pause : ICONS.play} /></svg>
              <span aria-hidden="true">{playing ? "PAUSE" : "PLAY"}</span>
            </button>
            <button type="button" className="np-key" aria-label="Next" onClick={onNext}>
              <svg viewBox="0 0 16 14" aria-hidden="true"><path d={ICONS.next} /></svg>
              <span aria-hidden="true">NEXT</span>
            </button>
          </div>
        )}
      </div>
      <div
        ref={barRef}
        className={"np-bar" + (seekable ? "" : " disabled")}
        role="slider"
        aria-label={S.nowPlayingSeek}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(Math.max(0, Math.min(1, pct)) * 100)}
        aria-disabled={!seekable}
        tabIndex={0}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onKeyDown={(e) => {
          if (!seekable) return;
          if (e.key === "ArrowRight") onSeek(Math.min(1, pct + 0.02));
          if (e.key === "ArrowLeft") onSeek(Math.max(0, pct - 0.02));
        }}
      >
        <i className="np-fill" style={{ width: pctStr }} />
        <span className="np-dot" style={{ left: pctStr }} />
      </div>
      <div className="np-times mono">
        <span>{elapsed}</span>
        <span>{format}</span>
        <span>{total}</span>
      </div>
      <div className="np-next mono">{upNext}</div>
    </div>
  );
}
