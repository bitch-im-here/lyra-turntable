// Build a contact sheet (grid) of all real-app screenshots so the whole matrix can be
// eyeballed in one image (controller Round 2 visual-review step).
import { chromium } from "@playwright/test";
import { readdirSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

// Optional first arg selects the screenshot dir (default: the real-app matrix). Pass
// e.g. `docs/benchmarks/img/menu-001` to build a sheet of the feature-panel screens.
const DIR = resolve(process.argv[2] ?? "docs/benchmarks/img/real-app");
const files = readdirSync(DIR).filter((f) => f.endsWith(".png") && f !== "contact-sheet.png").sort();
// Relative src works because the HTML lives in the same directory as the images.
const cells = files.map((f) => `<figure><img src="${f}" loading="eager"><figcaption>${f.replace(".png", "")}</figcaption></figure>`).join("\n");
const html = `<!doctype html><meta charset="utf-8"><style>
  body{margin:0;background:#2a2622;font:12px system-ui;color:#f3ead9}
  .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;padding:12px}
  figure{margin:0;background:#1b1a19;border:1px solid #4a4540;border-radius:6px;overflow:hidden}
  img{width:100%;display:block;background:#efe9df}
  figcaption{padding:5px 8px;font:12px "DM Mono",monospace;color:#e2b56a}
</style><div class="grid">${cells}</div>`;

const htmlPath = resolve(DIR, "_sheet.html");
writeFileSync(htmlPath, html, "utf8");
const b = await chromium.launch({ channel: "msedge", headless: true });
const page = await b.newPage({ viewport: { width: 1600, height: 1000 } });
await page.goto("file://" + htmlPath.replace(/\\/g, "/"), { waitUntil: "load" });
// Wait for every image to finish decoding so the full-page shot has real heights.
await page.evaluate(() => Promise.all([...document.images].map((i) => (i.complete ? null : new Promise((r) => (i.onload = i.onerror = r))))));
await page.waitForTimeout(400);
await page.screenshot({ path: resolve(DIR, "contact-sheet.png"), fullPage: true });
await b.close();
rmSync(htmlPath, { force: true });
console.log(`contact-sheet.png built from ${files.length} shots`);
