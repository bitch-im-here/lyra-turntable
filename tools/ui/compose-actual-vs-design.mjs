// feat-ui-002 — compose actual-vs-design images for the strict UI gate.
// Renders, for each screen, the approved design artboard next to the actual
// feat-ui-002 screenshot and writes docs/design/<name>-actual-vs-design.png.
//
// Design refs come from the approved artboards; impl shots from the e2e spec
// (tests/ui/e2e/ui-screens.spec.ts). The main-player "design" is the approved
// left-column spec (VU snippet + Now playing card) rendered here as a reference.
import { chromium } from "@playwright/test";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const OUT = resolve(ROOT, "docs/design");
const IMPL = resolve(OUT, "impl");
mkdirSync(OUT, { recursive: true });

// Approved artboards (parallel design runs live under the controller-app worktree).
const DESIGN = resolve(ROOT, "../../turntable-app/target/cc-runs");
const EQ = resolve(DESIGN, "design-001/screens");
const DSD = resolve(DESIGN, "design-003");
const VU_SNIPPET = resolve(DESIGN, "design-004/vu-snippet.svg");
const MAIN_ARTBOARD = resolve(DESIGN, "design-002/canvas/project/Main.dc.html");

// The approved deck SVG from the design-002 Main artboard (first 520x470 svg).
function deckSvg() {
  if (!existsSync(MAIN_ARTBOARD)) return "<div>deck</div>";
  const html = readFileSync(MAIN_ARTBOARD, "utf8");
  const m = html.match(/<svg[^>]*viewBox="0 0 520 470"[\s\S]*?<\/svg>/);
  return m ? m[0].replace(/width="100%"/, 'width="432"') : "<div>deck</div>";
}

// Inline images as base64 data URLs — browsers block file:// images on a
// setContent (about:blank) page, so a plain file:// <img> renders broken.
const dataUrl = (p) => `data:image/png;base64,${readFileSync(p).toString("base64")}`;

// Build the approved left-column reference (VU snippet + Now playing card from
// the approved design-left-column.md), so the main player has a design to match.
function leftColumnDesignHtml() {
  const vu = existsSync(VU_SNIPPET) ? readFileSync(VU_SNIPPET, "utf8") : "<div>VU</div>";
  return `<!doctype html><meta charset="utf-8">
  <div style="width:472px;background:transparent;font-family:Newsreader,Georgia,serif;color:#2a2622;display:flex;flex-direction:column;gap:12px;align-items:center">
    ${vu}
    ${deckSvg()}
    <div style="width:100%;box-sizing:border-box;background:#fbf7ef;border:1px solid #c9bda7;border-radius:10px;padding:14px 18px">
      <p style="margin:0;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#9c2f22;font-family:'DM Mono',monospace">Now playing</p>
      <p style="margin:4px 0 0;font-size:24px;font-weight:600">Alpha Track</p>
      <p style="margin:2px 0 0;font-size:14px;font-style:italic;color:#5a5147">The Testers · Reference LP</p>
      <div style="margin-top:14px;height:6px;border-radius:3px;background:#e4d7bd;position:relative">
        <i style="position:absolute;left:0;top:0;bottom:0;width:25%;background:#9c2f22;border-radius:3px"></i>
        <span style="position:absolute;left:25%;top:50%;width:14px;height:14px;border-radius:50%;background:#9c2f22;transform:translate(-50%,-50%)"></span>
      </div>
      <div style="display:flex;justify-content:space-between;margin-top:7px;font-size:11px;color:#6b6258;font-family:'DM Mono',monospace"><span>1:01</span><span>FLAC 24/96</span><span>4:03</span></div>
      <div style="margin-top:10px;padding-top:9px;border-top:1px solid #e2d7c3;font-size:11px;color:#6b6258;font-family:'DM Mono',monospace">Up next · Bravo Song — T</div>
    </div>
  </div>`;
}

// Each pair: title, design source (png path or inline html), impl screenshot.
const PAIRS = [
  { name: "main-player", title: "Main player — VU + deck + Now playing", designHtml: leftColumnDesignHtml(), impl: "main-player-impl.png", note: "Design ref = approved left column: VU panel (design-004) + deck (design-002 Main) + Now playing card (design-left-column.md), stacked, no gap." },
  { name: "eq-graphic", title: "Equalizer — Graphic", design: resolve(EQ, "eq-graphic.png"), impl: "eq-graphic-impl.png" },
  { name: "eq-parametric", title: "Equalizer — Parametric", design: resolve(EQ, "eq-parametric.png"), impl: "eq-parametric-impl.png" },
  { name: "eq-badge", title: "EQ badge states (deck)", design: resolve(EQ, "eq-badge-states.png"), impl: "eq-badge-impl.png" },
  { name: "dsd-settings", title: "Per-device DSD settings", design: resolve(DSD, "DsdDevice.png"), impl: "dsd-settings-impl.png" },
  { name: "dsd-test", title: "Test DoP flow", design: resolve(DSD, "DsdDevice.png"), impl: "dsd-test-impl.png" },
];

const panel = (label, inner) =>
  `<div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:6px">
     <div style="font:12px 'DM Mono',monospace;color:#6b6258;text-transform:uppercase;letter-spacing:.05em">${label}</div>
     <div style="background:#fff;border:1px solid #c9bda7;border-radius:8px;padding:10px;min-height:120px;display:flex;align-items:center;justify-content:center">${inner}</div>
   </div>`;

const img = (p) => (existsSync(p) ? `<img src="${dataUrl(p)}" style="max-width:100%;height:auto;display:block">` : `<div style="color:#9c2f22;font:13px monospace">missing: ${p}</div>`);

const results = [];
const browser = await chromium.launch({ channel: "msedge" }).catch(() => chromium.launch());
const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } });

for (const pair of PAIRS) {
  const implPath = resolve(IMPL, pair.impl);
  const designInner = pair.designHtml ? pair.designHtml : img(pair.design);
  const html = `<!doctype html><meta charset="utf-8">
  <link href="https://fonts.googleapis.com/css2?family=Newsreader:ital,wght@0,400;0,600;1,400&family=DM+Mono:wght@400;500&display=swap" rel="stylesheet">
  <div id="cap" style="width:1660px;box-sizing:border-box;padding:18px;background:#efe6d4;font-family:Newsreader,Georgia,serif">
    <h2 style="margin:0 0 4px;font-size:20px">${pair.title}</h2>
    <p style="margin:0 0 12px;font:12px 'DM Mono',monospace;color:#6b6258">${pair.note ?? "Approved design vs actual feat-ui-002 build."}</p>
    <div style="display:flex;gap:16px;align-items:flex-start">
      ${panel("Approved design", designInner)}
      ${panel("Actual — feat-ui-002", img(implPath))}
    </div>
  </div>`;
  await page.setContent(html, { waitUntil: "load" });
  await page.waitForTimeout(400); // fonts + images
  const el = await page.$("#cap");
  const outPath = resolve(OUT, `${pair.name}-actual-vs-design.png`);
  await el.screenshot({ path: outPath });
  const ok = existsSync(implPath);
  results.push(`${ok ? "OK " : "?? "} ${pair.name}-actual-vs-design.png${ok ? "" : " (impl screenshot missing)"}`);
}

await browser.close();
writeFileSync(resolve(OUT, "compose-report.txt"), results.join("\n") + "\n");
console.log(results.join("\n"));
