// Real-window exploratory probe (controller Round 1): launch the real app, hammer it
// like a hostile user (rapid transport, zoom/resize storms, keyboard-only, EQ spam),
// and report any console errors or crashes. Screenshots to docs/benchmarks/img/real-app.
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EXE = ["target/release/turntable.exe", "target/debug/turntable.exe"].find(existsSync);
if (!EXE) { console.error("no exe"); process.exit(2); }

async function viteUp() { try { return (await fetch("http://localhost:1420/")).ok; } catch { return false; } }
let vite = null;
if (!(await viteUp())) {
  vite = spawn("npx.cmd", ["vite", "--port", "1420", "--strictPort"], { stdio: "ignore", shell: true });
  const dl = Date.now() + 30000; while (Date.now() < dl && !(await viteUp())) await new Promise(r => setTimeout(r, 400));
}
const ud = mkdtempSync(join(tmpdir(), "lw-")); const cd = mkdtempSync(join(tmpdir(), "lc-"));
const proc = spawn(EXE, [], { env: { ...process.env, LYRA_E2E: "1", LYRA_CONFIG_DIR: cd, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9440", WEBVIEW2_USER_DATA_FOLDER: ud }, stdio: "ignore" });

const errors = [];
try {
  let b = null; const dl = Date.now() + 25000;
  while (Date.now() < dl && !b) { try { b = await chromium.connectOverCDP("http://127.0.0.1:9440"); } catch { await new Promise(r => setTimeout(r, 400)); } }
  let page = null; const dl2 = Date.now() + 10000;
  while (Date.now() < dl2 && !page) { for (const c of b.contexts()) for (const q of c.pages()) { const u = q.url(); if (u.includes("localhost:1420")) page = q; } if (!page) await new Promise(r => setTimeout(r, 300)); }
  page.on("console", m => { if (m.type() === "error" && !m.text().includes("8880") && !m.text().includes("beefweb")) errors.push("console:" + m.text().slice(0, 100)); });
  page.on("pageerror", e => errors.push("pageerror:" + e.message.slice(0, 100)));
  page.on("crash", () => errors.push("CRASH"));
  await page.evaluate(() => document.fonts.ready);
  const inv = (c, a) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [c, a]);

  // 1. Rapid transport storm (keyboard)
  for (let i = 0; i < 25; i++) { await page.keyboard.press("ArrowRight"); await page.keyboard.press("ArrowLeft"); await page.keyboard.press("Space"); }
  // 2. Zoom storm
  for (let i = 0; i < 30; i++) await page.evaluate((dy) => window.dispatchEvent(new WheelEvent("wheel", { deltaY: dy, ctrlKey: true })), i % 2 ? 100 : -100);
  await page.keyboard.press("Control+0");
  // 3. Resize storm
  for (const [w, h] of [[440, 560], [1920, 1080], [700, 720], [1040, 724], [1300, 900]]) { await inv("plugin:window|set_size", { label: "main", value: { Logical: { width: w, height: h } } }).catch(() => {}); await page.waitForTimeout(120); }
  // 4. Keyboard-only: Tab through everything
  for (let i = 0; i < 30; i++) await page.keyboard.press("Tab");
  // 5. Open EQ, spam faders + preset, A/B, tabs
  const eqKey = page.getByRole("button", { name: /open the equalizer/i });
  if (await eqKey.count()) {
    await eqKey.first().click();
    await page.getByLabel(/enable eq/i).check({ force: true }).catch(() => {});
    for (let i = 0; i < 10; i++) { await page.getByRole("tab", { name: "Parametric" }).click().catch(() => {}); await page.getByRole("tab", { name: "Graphic" }).click().catch(() => {}); }
    const track = page.locator(".eq-track").first();
    const bx = await track.boundingBox();
    if (bx) for (let i = 0; i < 8; i++) { await page.mouse.move(bx.x + 4, bx.y + 5 + i * 3); await page.mouse.down(); await page.mouse.move(bx.x + 4, bx.y + bx.height - 5); await page.mouse.up(); }
    await page.screenshot({ path: "docs/benchmarks/img/real-app/explore-eq.png" }).catch(() => {});
    await page.getByRole("dialog", { name: /equalizer/i }).getByRole("button", { name: /close/i }).click({ force: true }).catch(() => {});
  }
  // 6. Open + close settings a few times
  for (let i = 0; i < 4; i++) { await page.getByRole("button", { name: "Settings" }).click().catch(() => {}); await page.keyboard.press("Escape"); }
  await page.waitForTimeout(500);
  const nodes = await page.evaluate(() => document.querySelectorAll("*").length).catch(() => -1);
  console.log("RESULT nodes=" + nodes + " errors=" + errors.length);
  errors.slice(0, 15).forEach(e => console.log("  " + e));
  await b.close().catch(() => {});
} finally { proc.kill(); vite?.kill(); }
process.exit(0);
