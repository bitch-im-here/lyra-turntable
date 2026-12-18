export type CrossfeedSettings = {
  enabled: boolean;
  preset: "natural" | "classic" | "strong" | "custom";
  cutFreqHz: number;
  feedDb: number;
};

export const CROSSFEED_PRESETS: {
  id: CrossfeedSettings["preset"];
  label: string;
  cut: number;
  feed: number;
  character: string;
}[] = [
  { id: "natural", label: "Natural", cut: 700, feed: -4, character: "Gentle — relaxes hard-panned stereo, closest to speakers" },
  { id: "classic", label: "Classic", cut: 650, feed: -3, character: "Chu Moy style — stronger centre, warmer" },
  { id: "strong", label: "Strong", cut: 500, feed: -2, character: "Narrow image for aggressive panning / old mixes" },
  { id: "custom", label: "Custom", cut: 700, feed: -4, character: "Your own cut + feed level (faders above)" },
];

export function crossChannelPath(cutHz: number, feedDb: number): { d: string; cutX: number } {
  const X0 = 30, X1 = 312, W = X1 - X0;
  const fMin = 100, fMax = 20000;
  const lx = (f: number) => X0 + ((Math.log10(f) - Math.log10(fMin)) / (Math.log10(fMax) - Math.log10(fMin))) * W;
  const y = (db: number) => 24 + (-db / 12) * 102;
  const floor = Math.max(-12, feedDb - 6);
  const pts: string[] = [];
  const N = 60;
  for (let i = 0; i <= N; i++) {
    const f = Math.pow(10, Math.log10(fMin) + (i / N) * (Math.log10(fMax) - Math.log10(fMin)));
    const lp = -10 * Math.log10(1 + (f / cutHz) * (f / cutHz));
    const shown = f <= cutHz ? -1.5 : Math.max(floor, -1.5 + lp);
    pts.push(`${i === 0 ? "M" : "L"} ${lx(f).toFixed(1)} ${y(shown).toFixed(1)}`);
  }
  return { d: pts.join(" "), cutX: lx(cutHz) };
}

export function HeadDiagram({ on }: { on: boolean }) {
  return (
    <svg className={"cf-head" + (on ? " on" : "")} viewBox="0 0 320 170" width="100%" aria-hidden preserveAspectRatio="xMidYMid meet">
      <defs>
        <marker id="cf-ah-red" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0 0 L10 5 L0 10 z" className="cf-ah-red" />
        </marker>
        <marker id="cf-ah-amber" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0 0 L10 5 L0 10 z" className="cf-ah-amber" />
        </marker>
      </defs>
      <ellipse cx="160" cy="80" rx="58" ry="64" className="cf-head-shape" />
      <ellipse cx="104" cy="88" rx="11" ry="20" className="cf-ear" />
      <ellipse cx="216" cy="88" rx="11" ry="20" className="cf-ear" />
      <path d="M160 16 l-7 12 h14 z" className="cf-nose" />
      <rect x="20" y="70" width="40" height="32" rx="7" className="cf-chan" />
      <text x="40" y="91" textAnchor="middle" className="cf-chan-t">L</text>
      <rect x="260" y="70" width="40" height="32" rx="7" className="cf-chan" />
      <text x="280" y="91" textAnchor="middle" className="cf-chan-t">R</text>
      <path d="M60 84 L92 88" className="cf-direct" markerEnd="url(#cf-ah-red)" fill="none" />
      <path d="M260 84 L228 88" className="cf-direct" markerEnd="url(#cf-ah-red)" fill="none" />
      <path d="M60 94 Q160 176 206 94" className="cf-cross" markerEnd="url(#cf-ah-amber)" fill="none" />
      <path d="M260 94 Q160 176 114 94" className="cf-cross" markerEnd="url(#cf-ah-amber)" fill="none" />
    </svg>
  );
}

export function CrossfeedResponseSvg({ cutHz, feedDb }: { cutHz: number; feedDb: number }) {
  const curve = crossChannelPath(cutHz, feedDb);
  return (
    <svg className="cf-response" viewBox="0 0 320 150" width="100%" aria-label="Cross-channel response curve">
      <line x1="30" y1="24" x2="312" y2="24" className="cf-grid-l" />
      <line x1="30" y1="75" x2="312" y2="75" className="cf-grid-l" />
      <line x1="30" y1="126" x2="312" y2="126" className="cf-grid-l" />
      <text x="24" y="28" className="cf-ax">0</text>
      <text x="20" y="79" className="cf-ax">−6</text>
      <text x="16" y="130" className="cf-ax">−12</text>
      <line x1={curve.cutX} y1="18" x2={curve.cutX} y2="132" className="cf-cut-l" />
      <text x={curve.cutX} y="146" textAnchor="middle" className="cf-ax">{Math.round(cutHz)} Hz</text>
      <path d={curve.d} className="cf-response-line" fill="none" />
    </svg>
  );
}

export function PresetComparisonTable({ cf }: { cf: CrossfeedSettings }) {
  return (
    <div className="cf-card cf-table">
      <p className="cf-card-h">What each preset does</p>
      <table className="cf-preset-t">
        <thead>
          <tr><th>Preset</th><th>Cut freq</th><th>Feed level</th><th>Character</th></tr>
        </thead>
        <tbody>
          {CROSSFEED_PRESETS.map((p) => {
            const isActive = cf.preset === p.id;
            const cut = p.id === "custom" ? cf.cutFreqHz : p.cut;
            const feed = p.id === "custom" ? cf.feedDb : p.feed;
            return (
              <tr key={p.id} className={isActive ? "active" : ""}>
                <td>{p.label}{isActive && cf.enabled && <span className="cf-active-tag"> ▸ active</span>}</td>
                <td>{Math.round(cut)} Hz</td>
                <td>{feed} dB</td>
                <td>{p.character}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="hint">Dragging a fader switches the preset to Custom. Off restores a bit-perfect signal.</p>
    </div>
  );
}
