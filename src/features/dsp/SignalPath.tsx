// Signal path panel (design-004 SignalPath, ADR-022). A Roon-style vertical chain
// opened from the deck badge: Source → Decoder → DSP (EQ · Crossfeed · ReplayGain)
// → Output → Device, each step with its format/detail and a quality dot. One colour
// story (design-004): green = samples untouched to the DAC, amber = processed in
// 32/64-bit float, grey = a stage that exists but is off. It is a read model only —
// it renders the live path from the engine and never sends a command.
//
// ReplayGain ships as option B (Hoai 2026-12-15): digital gain in the float DSP stage,
// so the ReplayGain step is amber "digital gain −X dB" when on — never "via volume".

import { useSignalPath, type SignalPath, type SignalStage } from "./useSignalPath";
import type { EqConfig } from "../equalizer";
import { SignalBadge } from "../../shared/ui";

const DOT: Record<SignalStage["quality"], { cls: string; label: string }> = {
  bitPerfect: { cls: "sp-dot-green", label: "lossless" },
  processed: { cls: "sp-dot-amber", label: "processed" },
  off: { cls: "sp-dot-grey", label: "off" },
};

// The small chip shown next to a step name.
function stageTag(s: SignalStage): string | null {
  if (s.name === "Device") return "DAC";
  if (s.quality === "off") return "off";
  if (s.name === "ReplayGain") return "digital"; // option B: always digital when on
  // The Output chip tells the honest truth about the open mode (ux-006 #1b): never
  // "bit-perfect" / "re-quantized" in shared mode — the Windows mixer owns the samples.
  if (s.name === "Output") {
    if (s.quality === "processed") {
      const d = (s.detail ?? "").toLowerCase();
      if (d.includes("shared")) return "shared";
      if (d.includes("dsd")) return "DSD→PCM";
      return "re-quantized";
    }
    return "bit-perfect";
  }
  if (s.quality === "processed") return "processed";
  return "lossless";
}

// A short description of the EQ stage, for the per-step line + "what changed".
function eqDesc(eq?: EqConfig): string {
  if (!eq) return "active → 64-bit float";
  if (eq.mode === "parametric") {
    const n = eq.filters.filter((f) => f.enabled).length;
    return `Parametric · ${n} filter${n === 1 ? "" : "s"} → 64-bit float`;
  }
  return `${eq.graphicGainsDb.length}-band graphic → 64-bit float`;
}

// The per-step format/detail line, enriched for the DSP steps (the backend sends a
// terse detail; here we spell it out like the design).
function stepLine(s: SignalStage, eq?: EqConfig): string | null {
  if (s.quality === "off") return "off";
  if (s.name === "EQ") return eqDesc(eq);
  if (s.name === "Crossfeed") return `${s.detail ?? "on"} · delayed cross-channel · 32-bit float`;
  if (s.name === "ReplayGain") return (s.detail ?? "digital gain").replace(/^digital\b(?! gain)/i, "digital gain");
  return [s.format, s.detail].filter(Boolean).join(" · ") || null;
}

// Parse a format like "FLAC 24/96" or "24/96" → { bits, rateKHz }; DSD → marked.
function parseFmt(fmt: string | null): { bits: number | null; rate: number | null; dsd: boolean } {
  if (!fmt) return { bits: null, rate: null, dsd: false };
  if (/\bDSD/i.test(fmt)) return { bits: null, rate: null, dsd: true };
  const m = fmt.match(/(\d+)\s*\/\s*(\d+(?:\.\d+)?)/);
  return m ? { bits: +m[1], rate: +m[2], dsd: false } : { bits: null, rate: null, dsd: false };
}

type ChangeRow = { k: string; v: string; processed: boolean };

// "What changed vs the file" — the full row set from the design, with real values read
// from the live chain: bit depth, sample rate, channels, DSP stages, each active DSP
// stage, and the output.
function changedRows(path: SignalPath, eq?: EqConfig): ChangeRow[] {
  const by = (n: string) => path.stages.find((s) => s.name === n);
  const src = parseFmt(by("Source")?.format ?? null);
  const out = parseFmt(by("Output")?.format ?? null);
  const eqOn = by("EQ")?.quality === "processed";
  const cf = by("Crossfeed");
  const cfOn = cf?.quality === "processed";
  const rg = by("ReplayGain");
  const rgOn = !!rg && rg.quality !== "off";
  const dsp = [eqOn, cfOn, rgOn].filter(Boolean).length;
  const outStage = by("Output");
  const outProcessed = outStage?.quality === "processed";

  const rows: ChangeRow[] = [];
  // Bit depth.
  if (src.dsd) rows.push({ k: "Bit depth", v: "1-bit DSD → PCM", processed: true });
  else if (src.bits != null) rows.push({ k: "Bit depth", v: dsp ? `${src.bits}-bit → float` : `${src.bits}-bit · unchanged`, processed: dsp > 0 });
  // Sample rate.
  if (src.rate != null) {
    const changed = out.rate != null && out.rate !== src.rate;
    rows.push({ k: "Sample rate", v: changed ? `${src.rate} → ${out.rate} kHz` : `${src.rate} kHz · unchanged`, processed: changed });
  }
  // Channels (DSP never changes the channel count here).
  rows.push({ k: "Channels", v: "stereo · unchanged", processed: false });
  // DSP stages summary.
  rows.push({ k: "DSP stages", v: dsp ? `${dsp} active` : "none active", processed: dsp > 0 });
  // Each active DSP stage.
  if (eqOn) rows.push({ k: "Equalizer", v: eqDesc(eq), processed: true });
  if (cfOn) rows.push({ k: "Crossfeed", v: `${cf?.detail ?? "on"} · adds delayed cross-channel`, processed: true });
  if (rgOn) rows.push({ k: "ReplayGain", v: (rg?.detail ?? "digital gain").replace(/^digital\b(?! gain)/i, "digital gain"), processed: true });
  // Output. ALWAYS from the real open mode (ux-006 #1b) — never a hard-coded
  // "exclusive · no dither". The backend sends the honest detail: "WASAPI shared ·
  // Windows mixer", "WASAPI exclusive · no dither", "… · re-quantized" or "… · DSD→PCM".
  rows.push({ k: "Output", v: outStage?.detail ?? (outProcessed ? "re-quantized" : "exclusive · no dither"), processed: outProcessed });
  return rows;
}

/** Pure view (injected path) — the panel shell for tests and the live wrapper. */
export function SignalPathView({ path, eqConfig }: { path: SignalPath | null; eqConfig?: EqConfig }) {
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
              const line = stepLine(s, eqConfig);
              return (
                <li key={s.name + i} className={"sp-step " + d.cls} title={s.format ?? undefined}>
                  <span className="sp-dot" aria-hidden />
                  <div className="sp-step-main">
                    <p className="sp-step-name">
                      <b>{s.name}</b>
                      {tag && <span className={"sp-chip sp-chip-" + s.quality}>{tag}</span>}
                    </p>
                    {line && <p className="sp-step-fmt">{line}</p>}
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
                {changedRows(path!, eqConfig).map((r, i) => (
                  <tr key={i} className={r.processed ? "proc" : "ok"}>
                    <td className="sp-changed-k">{r.k}</td>
                    <td className="sp-changed-v">{r.v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="sp-foot">
            <SignalBadge
              state={path!.bitPerfect ? "bitPerfect" : "processed"}
              label={path!.bitPerfect ? "Bit-perfect to the DAC" : "Processed · not bit-identical"}
              className={"sp-badge " + (path!.bitPerfect ? "ok" : "proc")}
            />
            <span className="hint">
              {path!.bitPerfect ? "Samples reach the DAC identical to the file." : "Faithful, but not bit-identical to the file."}
            </span>
          </div>
        </>
      )}
    </section>
  );
}

/** Live panel: follows the engine's signal path. `eqConfig` enriches the EQ step line. */
export function SignalPathPanel({ eqConfig }: { eqConfig?: EqConfig }) {
  const path = useSignalPath();
  return <SignalPathView path={path} eqConfig={eqConfig} />;
}
