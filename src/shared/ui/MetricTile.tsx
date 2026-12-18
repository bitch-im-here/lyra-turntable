export type MetricTone = "ok" | "warn" | "plain";

/**
 * Structured KPI tile matching Page 1 `MetricTile` (`Kicker` + `Value`).
 */
export function MetricTile({
  kicker,
  value,
  tone = "plain",
  className = "",
}: {
  kicker: string;
  value: string | number;
  tone?: MetricTone;
  className?: string;
}) {
  return (
    <div className={`ds-metric-tile ds-metric-${tone}${className ? ` ${className}` : ""}`}>
      <span className="ds-metric-k">{kicker}</span>
      <span className="ds-metric-v">{value}</span>
    </div>
  );
}
