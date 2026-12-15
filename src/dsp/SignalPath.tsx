// Signal path panel (design-004 SignalPath, ADR-022). A Roon-style vertical chain
// opened from the deck badge: Source → Decoder → DSP (EQ · Crossfeed · ReplayGain)
// → Output → Device, each step with its format/detail and a quality dot. One colour
// story (design-004): green = samples untouched to the DAC, amber = processed in
// 32-bit float, grey = a stage that exists but is off. It is a read model only — it
// renders the live path from the engine and never sends a command.
//
// The artboard shows two states side by side (fully bit-perfect vs EQ + crossfeed)
// for comparison; the real panel shows the ONE live state and updates as DSP toggles
// change (`useSignalPath` follows the `signal_path` channel).

import { useSignalPath, type SignalPath, type SignalStage } from "./useSignalPath";

const DOT: Record<SignalStage["quality"], { cls: string; label: string }> = {
  bitPerfect: { cls: "sp-dot-green", label: "lossless" },
  processed: { cls: "sp-dot-amber", label: "processed" },
  off: { cls: "sp-dot-grey", label: "off" },
};

// The small chip shown next to a step name. Source/Decoder say "lossless" when green;
// the DSP steps say their own state; Device says "DAC".
function stageTag(s: SignalStage): string | null {
  if (s.name === "Device") return "DAC";
  if (s.quality === "off") return "off";
  if (s.name === "ReplayGain") {
    const d = (s.detail ?? "").toLowerCase();
    if (d.includes("device volume")) return "via volume";
    if (d.includes("digital")) return "digital";
  }
  if (s.quality === "processed") {
    if (s.name === "Output") return "re-quantized";
    return "processed";
  }
  if (s.name === "Output") return "bit-perfect";
  return "lossless";
}

// "What changed vs the file" — a compact summary derived from the live stages, so the
// user sees the honest diff (design-004 lower card).
function changedRows(path: SignalPath): { k: string; v: string; processed: boolean }[] {
  const by = (n: string) => path.stages.find((s) => s.name === n);
  const rows: { k: string; v: string; processed: boolean }[] = [];
  const eq = by("EQ");
  if (eq && eq.quality === "processed") rows.push({ k: "Equalizer", v: "24/32-bit → 32-bit float", processed: true });
  const cf = by("Crossfeed");
  if (cf && cf.quality === "processed") rows.push({ k: "Crossfeed", v: "adds delayed cross-channel", processed: true });
  const rg = by("ReplayGain");
  if (rg && rg.quality !== "off") {
    const viaVol = (rg.detail ?? "").toLowerCase().includes("device volume");
    rows.push({ k: "ReplayGain", v: viaVol ? "device volume (no sample change)" : "digital gain in 32-bit float", processed: !viaVol });
  }
  const out = by("Output");
  if (out) rows.push({ k: "Output", v: out.quality === "processed" ? (out.detail ?? "re-quantized") : "exclusive · no dither", processed: out.quality === "processed" });
  if (!rows.some((r) => r.processed)) rows.unshift({ k: "DSP stages", v: "none active", processed: false });
  return rows;
}

/** Pure view (injected path) — the panel shell for tests and the live wrapper. */
export function SignalPathView({ path }: { path: SignalPath | null }) {
  const hasPath = !!path && path.stages.length > 0;
  return (
    <section className="featpanel sp-panel" aria-label="Signal path">
      <header className="featpanel-head">
        <p className="kicker">Where the sound goes</p>
        <h1 className="featpanel-title">Signal path</h1>
        <p className="sp-lead">
          Opened from the deck badge. Dots: <b className="sp-ink-green">green</b> lossless,{" "}
          <b className="sp-ink-amber">amber</b> processed, <b className="sp-ink-grey">grey</b> off — foobar2000's
          bit-perfect reasoning, as a path.
        </p>
      </header>

      {!hasPath ? (
        <div className="sp-empty">
          <p>Play a track to see its signal path — every step from the file to the DAC, with the one spot
            where anything changes.</p>
        </div>
      ) : (
        <>
          <ol className="sp-chain">
            {path!.stages.map((s, i) => {
              const d = DOT[s.quality];
              const tag = stageTag(s);
              return (
                <li key={s.name + i} className={"sp-step " + d.cls} title={s.format ?? undefined}>
                  <span className="sp-dot" aria-hidden />
                  <div className="sp-step-main">
                    <p className="sp-step-name">
                      <b>{s.name}</b>
                      {tag && <span className={"sp-chip sp-chip-" + s.quality}>{tag}</span>}
                    </p>
                    {(s.format || s.detail) && (
                      <p className="sp-step-fmt">{[s.format, s.detail].filter(Boolean).join(" · ")}</p>
                    )}
                  </div>
                  <span className="sr">{d.label}</span>
                </li>
              );
            })}
          </ol>

          <div className="sp-changed">
            <p className="sp-changed-h">What changed vs the file</p>
            <table className="sp-changed-t">
              <tbody>
                {changedRows(path!).map((r, i) => (
                  <tr key={i} className={r.processed ? "proc" : "ok"}>
                    <td className="sp-changed-k">{r.k}</td>
                    <td className="sp-changed-v">{r.v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="sp-foot">
            <span className={"sp-badge " + (path!.bitPerfect ? "ok" : "proc")}>
              {path!.bitPerfect ? "Bit-perfect to the DAC" : "Processed · not bit-identical"}
            </span>
            <span className="hint">
              {path!.bitPerfect ? "Samples reach the DAC identical to the file." : "Faithful, but not bit-identical to the file."}
            </span>
          </div>
        </>
      )}
    </section>
  );
}

/** Live panel: follows the engine's signal path. */
export function SignalPathPanel() {
  const path = useSignalPath();
  return <SignalPathView path={path} />;
}
