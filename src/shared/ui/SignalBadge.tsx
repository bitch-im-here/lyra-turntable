export type SignalState = "bitPerfect" | "processed" | "idle";

/**
 * Pill badge matching Page 1 `SignalBadge` (`BitPerfect` / `Processed` / `Idle`),
 * bound semantically to `--color-bitperfect`, `--color-processed`, and `--color-on-status`.
 */
export function SignalBadge({
  state,
  label,
  title,
  className = "",
}: {
  state: SignalState;
  label: string;
  title?: string;
  className?: string;
}) {
  return (
    <span className={`ds-signal-badge ds-signal-${state}${className ? ` ${className}` : ""}`} title={title}>
      <span className="ds-signal-dot" aria-hidden="true" />
      <span className="ds-signal-label">{label}</span>
    </span>
  );
}
