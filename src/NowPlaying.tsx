import { useRef } from "react";
import { S } from "./strings";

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
};

export function NowPlaying(props: NowPlayingProps) {
  const { title, artist, album, elapsed, total, format, pct, nextTitle, nextArtist, seekable, onSeek } = props;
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

  return (
    <div className="np-card">
      <p className="np-kicker mono">{S.nowPlayingLabel}</p>
      <p className="np-title">{title}</p>
      {sub && <p className="np-sub">{sub}</p>}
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
