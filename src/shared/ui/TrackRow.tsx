import { useEffect, useState, type PointerEvent, type KeyboardEvent, type MouseEvent } from "react";

export interface TrackRowProps {
  index: number;
  title: string;
  meta: string;
  lengthLabel: string;
  playing: boolean;
  selected: boolean;
  dragging: boolean;
  dragOver?: "above" | "below";
  verdict?: { label: string; tag: string; color: string; reason?: string } | null;
  loopCount?: number;
  loopPass?: { pass: number; total: number } | null;
  onLoopChange?: (loopCount: number) => void;
  onPointerDown: (e: PointerEvent<HTMLLIElement>) => void;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  onDoubleClick: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
  onRemove: () => void;
}

/**
 * Structured playlist track row matching Page 1 `TrackRow` (`Playing` / `Default`),
 * preserving DOM hooks (`li[data-current][data-sel]`, `button.row`, `.n`, `.t`, `.d`, `button.rm`).
 */
export function TrackRow({
  index,
  title,
  meta,
  lengthLabel,
  playing,
  selected,
  dragging,
  dragOver,
  verdict,
  loopCount = 1,
  loopPass,
  onLoopChange,
  onPointerDown,
  onClick,
  onDoubleClick,
  onKeyDown,
  onRemove,
}: TrackRowProps) {
  const normalized = Math.max(1, Math.min(99, Math.round(loopCount) || 1));
  const [draft, setDraft] = useState(String(normalized));
  useEffect(() => { setDraft(String(normalized)); }, [normalized]);

  const commit = (raw: string) => {
    const parsed = parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      setDraft(String(normalized));
      return;
    }
    const clamped = Math.max(1, Math.min(99, parsed));
    setDraft(String(clamped));
    if (clamped !== normalized) onLoopChange?.(clamped);
  };

  const looping = normalized > 1;
  const activePass = playing && loopPass && loopPass.total > 1 ? `${loopPass.pass}/${loopPass.total}` : null;

  return (
    <li
      data-current={playing}
      data-sel={selected}
      data-drag={dragging}
      data-over={dragOver}
      onPointerDown={onPointerDown}
    >
      <button
        className="row"
        onClick={onClick}
        onDoubleClick={onDoubleClick}
        onKeyDown={onKeyDown}
        title="Double-click to play · drag to reorder"
      >
        <span className="n">{String(index + 1).padStart(2, "0")}</span>
        <span className="t">
          {title}
          {meta && <em>{meta}</em>}
        </span>
        {verdict && (
          <span
            className="row-verdict"
            style={{ background: verdict.color }}
            title={verdict.reason || verdict.label}
            aria-label={`Quality: ${verdict.label}`}
          >
            {verdict.tag}
          </span>
        )}
        <span className="d">{lengthLabel}</span>
      </button>
      {onLoopChange && (
        <div
          className={"row-loop" + (looping ? " on" : "")}
          title={activePass ? `Playing loop ${activePass} · Edit repeat count (1–99)` : "Loop count (1 = play once, up to 99×)"}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <span className="row-loop-ico" aria-hidden="true">↻</span>
          <input
            className="row-loop-in"
            type="number"
            min={1}
            max={99}
            step={1}
            inputMode="numeric"
            aria-label={`Loop count for ${title}`}
            value={draft}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "" || /^\d{1,2}$/.test(v)) setDraft(v);
            }}
            onBlur={() => commit(draft)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                commit(draft);
                (e.target as HTMLInputElement).blur();
              } else if (e.key === "Escape") {
                setDraft(String(normalized));
                (e.target as HTMLInputElement).blur();
              }
            }}
          />
          {!activePass && <span className="row-loop-unit" aria-hidden="true">×</span>}
          {activePass && (
            <span className="row-loop-pass" aria-label={`Loop pass ${activePass}`}>
              {activePass}
            </span>
          )}
        </div>
      )}
      <button
        className="rm"
        title="Remove from playlist"
        aria-label={`Remove ${title} from playlist`}
        onClick={onRemove}
      >
        ×
      </button>
    </li>
  );
}
