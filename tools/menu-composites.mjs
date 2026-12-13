// menu-001 — build actual-vs-design composites: each approved artboard (design-005
// / design-003) beside the real-app screenshot, labelled, for the controller's
// design-match review. Output: docs/design/<name>-actual-vs-design.png.
import { chromium } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mkdirSync, existsSync, readFileSync } from "node:fs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const DESIGN = "C:/Users/LENOVO/code/turntable-app/target/cc-runs";
const ACT = resolve(ROOT, "docs/benchmarks/img/menu-001");
const OUT = resolve(ROOT, "docs/design");
mkdirSync(OUT, { recursive: true });

const url = (p) => "data:image/png;base64," + readFileSync(p).toString("base64");
const PAIRS = [
  ["menu-m1", `${DESIGN}/design-005/MainWithMenu.png`, `${ACT}/01-main-m1.png`, "M1 header icon bar — deck + feature panel"],
  ["menu-m2", `${DESIGN}/design-005/MenuOptions.png`, `${ACT}/06-menu-m2.png`, "M2 bottom dock (design board shows all 3 options)"],
  ["menu-m3", `${DESIGN}/design-005/MenuOptions.png`, `${ACT}/07-menu-m3.png`, "M3 side rail (design board shows all 3 options)"],
  ["settings-dsd", `${DESIGN}/design-003/DsdDevice.png`, `${ACT}/02-settings.png`, "Settings panel — DSD delivery section (design-003)"],
  ["quality-track-a2", `${DESIGN}/design-005/QualityTrack.png`, `${ACT}/03-quality-a2.png`, "Per-track quality — A2 spectrum + A3 ruler (default)"],
  ["quality-track-a1", `${DESIGN}/design-005/QualityChartOptions.png`, `${ACT}/03b-quality-a1.png`, "Per-track — A1 spectrogram (design board shows A1/A2/A3)"],
  ["quality-track-a3", `${DESIGN}/design-005/QualityChartOptions.png`, `${ACT}/03c-quality-a3.png`, "Per-track — A3 ruler only (design board shows A1/A2/A3)"],
  ["quality-library-b1b3", `${DESIGN}/design-005/QualityLibrary.png`, `${ACT}/04-library-b1.png`, "Library quality — B1 donut + B3 worst-first (default)"],
  ["quality-library-b2", `${DESIGN}/design-005/QualityLibraryCharts.png`, `${ACT}/04b-library-b2.png`, "Library — B2 scatter (design board shows B1/B2/B3)"],
];

const browser = await chromium.launch({ channel: "msedge" });
const page = await browser.newPage({ viewport: { width: 2000, height: 760 }, deviceScaleFactor: 1 });
for (const [name, design, actual, caption] of PAIRS) {
  if (!existsSync(design) || !existsSync(actual)) { console.log("SKIP (missing):", name); continue; }
  const html = `<!doctype html><meta charset=utf-8><style>
    *{margin:0;box-sizing:border-box;font-family:'Segoe UI',system-ui,sans-serif}
    body{background:#e9e2d2;padding:16px}
    .cap{font-size:15px;color:#2a2622;margin:0 2px 10px;font-weight:600}
    .row{display:flex;gap:14px;align-items:flex-start}
    .col{flex:1;min-width:0}
    .lab{font:12px 'DM Mono',monospace;letter-spacing:.04em;color:#6b6258;margin:0 0 6px;text-transform:uppercase}
    .lab b{color:#9c2f22}
    img{width:100%;height:auto;display:block;border:1px solid #c9bda7;border-radius:8px;background:#fff}
  </style>
  <p class="cap">menu-001 · ${caption}</p>
  <div class="row">
    <div class="col"><p class="lab"><b>Approved</b> — design artboard</p><img src="${url(design)}"></div>
    <div class="col"><p class="lab"><b>Actual</b> — real Lyra window</p><img src="${url(actual)}"></div>
  </div>`;
  await page.setContent(html, { waitUntil: "load" });
  await page.evaluate(async () => { await Promise.all([...document.images].map((i) => i.decode().catch(() => {}))); });
  await page.waitForTimeout(150);
  const box = await page.locator("body").boundingBox();
  await page.setViewportSize({ width: 2000, height: Math.ceil(box.height) + 20 });
  await page.waitForTimeout(120);
  await page.screenshot({ path: resolve(OUT, `${name}-actual-vs-design.png`) });
  console.log("wrote", name);
}
await browser.close();
