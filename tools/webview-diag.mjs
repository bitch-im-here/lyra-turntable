// WebView2-under-CDP crash diagnostic (controller Round 1 #1). Launches the real app
// with a given set of extra WebView2 browser args, connects over CDP, and reports
// whether the page loads, crashes, or errors — capturing console/crash/targetCrashed.
// Usage: node tools/webview-diag.mjs "<extra-args>" [attempts]
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EXE = ["target/release/turntable.exe", "target/debug/turntable.exe"].find((p) => existsSync(p));
if (!EXE) { console.error("no exe"); process.exit(2); }
const extraArgs = process.argv[2] ?? "";
const attempts = Number(process.argv[3] ?? 3);
const BASE_PORT = 9400;

async function once(port) {
  const userData = mkdtempSync(join(tmpdir(), "lyra-webview-"));
  const configDir = mkdtempSync(join(tmpdir(), "lyra-config-"));
  const proc = spawn(EXE, [], {
    env: {
      ...process.env, LYRA_E2E: "1", LYRA_CONFIG_DIR: configDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} ${extraArgs}`.trim(),
      WEBVIEW2_USER_DATA_FOLDER: userData,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let procErr = "";
  proc.stderr.on("data", (d) => (procErr += d.toString()));
  const result = { loaded: false, crashed: false, url: "", console: [], error: "" };
  try {
    let browser = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !browser) {
      try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); } catch { await new Promise((r) => setTimeout(r, 400)); }
    }
    if (!browser) { result.error = "no CDP connect"; proc.kill(); return result; }
    // find app page
    let page = null;
    const dl2 = Date.now() + 10000;
    while (Date.now() < dl2 && !page) {
      for (const c of browser.contexts()) for (const p of c.pages()) { const u = p.url(); if (u && !u.startsWith("about:")) page = p; }
      if (!page) await new Promise((r) => setTimeout(r, 300));
    }
    page = page ?? browser.contexts()[0]?.pages()[0];
    if (!page) { result.error = "no page"; await browser.close().catch(() => {}); proc.kill(); return result; }
    page.on("crash", () => (result.crashed = true));
    page.on("console", (m) => result.console.push(`[${m.type()}] ${m.text()}`.slice(0, 120)));
    page.on("pageerror", (e) => result.console.push(`[pageerror] ${e.message}`.slice(0, 120)));
    await page.waitForTimeout(2000);
    result.url = page.url();
    try {
      const title = await page.evaluate(() => document.title + "|" + document.querySelectorAll("*").length + " nodes");
      result.loaded = true; result.probe = title;
      // Stress: resize + zoom + drag the knob a bit.
      await page.evaluate(() => { for (let i = 0; i < 5; i++) window.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, ctrlKey: true })); });
      await page.waitForTimeout(500);
      result.afterStress = await page.evaluate(() => document.querySelectorAll("*").length + " nodes");
    } catch (e) { result.error = String(e).slice(0, 160); }
    await browser.close().catch(() => {});
  } finally {
    proc.kill();
  }
  result.procErr = procErr.slice(0, 200);
  return result;
}

for (let i = 0; i < attempts; i++) {
  const r = await once(BASE_PORT + i);
  console.log(`ATTEMPT ${i + 1}: loaded=${r.loaded} crashed=${r.crashed} url=${r.url} probe=${r.probe ?? ""} afterStress=${r.afterStress ?? ""} error=${r.error}`);
  if (r.console.length) console.log("  console:", r.console.slice(0, 6).join(" | "));
  if (r.procErr) console.log("  procErr:", r.procErr);
  await new Promise((res) => setTimeout(res, 1000));
}
process.exit(0);
