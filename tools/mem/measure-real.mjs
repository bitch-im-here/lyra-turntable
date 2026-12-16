// mem-001 — measure the REAL Lyra WebView2 renderer working set across scenarios.
//
// Launches the built release exe (embedded frontend) with throwaway profile dirs and
// WebView2 remote-debugging on, drives it over CDP, and samples the working set of the
// renderer / GPU / browser WebView2 processes (by walking the launched PID's descendant
// tree — never by name, so Hoai's own Lyra is never touched). Also reads the JS heap.
//
// The Soulseek search is synthetic (LYRA_SLSK_MEMTEST_FILES): the real UI runs a real
// search that streams N fake files over the real IPC path — NO network / slskd / creds.
//
// Env:
//   CAP   -> LYRA_SLSK_EMIT_CAP (0 = uncapped "before"; unset/2000 = capped "after")
//   FILES -> fake files per search (default 15600)
//   LABEL -> label for the output JSON (default from CAP)
//   PORT  -> CDP port (default 9344; Hoai's slskd uses 5030 — unrelated)
//
// Usage:
//   LYRA_SLSK_EMIT_CAP=0 LABEL=before node tools/mem/measure-real.mjs
//   LABEL=after            node tools/mem/measure-real.mjs
import { chromium } from "@playwright/test";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
const EXE = [
  "target/release/lyra.exe", "target/release/turntable.exe",
].map((p) => join(ROOT, p)).find(existsSync);
if (!EXE) { console.error("No release exe — run: npx tauri build --no-bundle"); process.exit(2); }

const PORT = Number(process.env.PORT) || 9344;
const FILES = Number(process.env.FILES) || 15600;
const CAP = process.env.LYRA_SLSK_EMIT_CAP; // may be undefined
const LABEL = process.env.LABEL || (CAP === "0" ? "before-uncapped" : "after-capped");
const OUT = join(ROOT, "target/cc-runs/mem-001");
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = (b) => +(b / 1024 / 1024).toFixed(1);

// --- WebView2 process-tree working set (by descendant PID, classified by --type) ----
function treeWorkingSet(rootPid) {
  // One PowerShell call: all processes with ppid/cmdline/ws, then we build the tree here.
  const ps =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,CommandLine | ConvertTo-Json -Compress -Depth 2";
  let rows;
  try {
    const out = execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    rows = JSON.parse(out);
  } catch (e) { return { error: String(e) }; }
  const byParent = new Map();
  const byId = new Map();
  for (const r of rows) { byId.set(r.ProcessId, r); if (!byParent.has(r.ParentProcessId)) byParent.set(r.ParentProcessId, []); byParent.get(r.ParentProcessId).push(r); }
  // Descendants of rootPid (BFS).
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  const tree = [];
  while (queue.length) {
    const pid = queue.shift();
    for (const c of byParent.get(pid) || []) {
      if (seen.has(c.ProcessId)) continue;
      seen.add(c.ProcessId); queue.push(c.ProcessId); tree.push(c);
    }
  }
  const root = byId.get(rootPid);
  const classify = (r) => {
    const n = (r.Name || "").toLowerCase();
    if (!n.includes("webview2") && !n.includes("msedge")) return n.includes("lyra") || n.includes("turntable") ? "host" : "other";
    const m = /--type=([a-z-]+)/.exec(r.CommandLine || "");
    if (!m) return "webview2-browser";
    if (m[1] === "renderer") return "renderer";
    if (m[1] === "gpu-process") return "gpu";
    if (m[1] === "utility") return "utility";
    return "wv-" + m[1];
  };
  const buckets = {};
  const add = (k, ws) => { buckets[k] = (buckets[k] || 0) + (ws || 0); };
  if (root) add("host", root.WorkingSetSize);
  for (const r of tree) add(classify(r), r.WorkingSetSize);
  const totalWv = Object.entries(buckets).filter(([k]) => k !== "host" && k !== "other").reduce((a, [, v]) => a + v, 0);
  return {
    rendererMB: MB(buckets.renderer || 0),
    gpuMB: MB(buckets.gpu || 0),
    browserMB: MB(buckets["webview2-browser"] || 0),
    utilityMB: MB(buckets.utility || 0),
    hostMB: MB(buckets.host || 0),
    webview2TotalMB: MB(totalWv),
    groupMB: MB((buckets.host || 0) + totalWv),
    rendererProcs: tree.filter((r) => classify(r) === "renderer").length,
  };
}

async function main() {
  const userData = mkdtempSync(join(tmpdir(), "lyra-mem-wv-"));
  const appData = mkdtempSync(join(tmpdir(), "lyra-mem-ad-"));
  const localData = mkdtempSync(join(tmpdir(), "lyra-mem-la-"));
  const configDir = mkdtempSync(join(tmpdir(), "lyra-mem-cfg-"));
  const env = {
    ...process.env,
    LYRA_E2E: "1",
    LYRA_CONFIG_DIR: configDir,
    LYRA_SLSK_MEMTEST_FILES: String(FILES),
    LYRA_SLSK_MEMTEST_TICKS: "20",
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
    WEBVIEW2_USER_DATA_FOLDER: userData,
    APPDATA: appData,
    LOCALAPPDATA: localData,
  };
  if (CAP !== undefined) env.LYRA_SLSK_EMIT_CAP = CAP;

  const proc = spawn(EXE, [], { env, stdio: "ignore", windowsHide: false });
  const rootPid = proc.pid;
  const samples = [];
  // RAW sample: read the renderer working set WITHOUT forcing a GC, so it reflects the
  // natural steady state a user sees (the 966 MB symptom is un-GC'd). `gc:true` adds a
  // forced-GC reading too (what survives collection).
  const sample = async (stage, page, client, { gc = true } = {}) => {
    const raw = treeWorkingSet(rootPid);
    let heapMB = 0, heapAfterGcMB = 0, nodes = 0, listeners = 0, rendererAfterGcMB = raw.rendererMB;
    try {
      const { metrics: m0 } = await client.send("Performance.getMetrics");
      const g0 = (n) => m0.find((m) => m.name === n)?.value ?? 0;
      heapMB = MB(g0("JSHeapUsedSize")); nodes = g0("Nodes"); listeners = g0("JSEventListeners");
      if (gc) {
        await client.send("HeapProfiler.collectGarbage");
        await client.send("HeapProfiler.collectGarbage");
        await sleep(300);
        const { metrics: m1 } = await client.send("Performance.getMetrics");
        heapAfterGcMB = MB(m1.find((m) => m.name === "JSHeapUsedSize")?.value ?? 0);
        rendererAfterGcMB = treeWorkingSet(rootPid).rendererMB;
      }
    } catch { /* ignore */ }
    const row = { stage, rendererMB: raw.rendererMB, rendererAfterGcMB, gpuMB: raw.gpuMB, groupMB: raw.groupMB, browserMB: raw.browserMB, utilityMB: raw.utilityMB, heapMB, heapAfterGcMB, nodes, listeners, rendererProcs: raw.rendererProcs };
    samples.push(row);
    console.log(`${stage.padEnd(30)} renderer=${row.rendererMB}MB (gc→${rendererAfterGcMB}) gpu=${row.gpuMB} group=${row.groupMB} heap=${heapMB}(gc→${heapAfterGcMB})`);
    return row;
  };
  // Poll the renderer working set WITHOUT any GC for `ms`, return the peak row.
  const peakDuring = async (label, ms, action) => {
    let peak = { rendererMB: 0 };
    let stop = false;
    const poll = (async () => {
      while (!stop) {
        const ws = treeWorkingSet(rootPid);
        if ((ws.rendererMB || 0) > (peak.rendererMB || 0)) peak = ws;
        await sleep(600);
      }
    })();
    const deadline = Date.now() + ms;
    await action();
    while (Date.now() < deadline) await sleep(300);
    stop = true; await poll;
    const row = { stage: label, rendererMB: peak.rendererMB, rendererAfterGcMB: peak.rendererMB, gpuMB: peak.gpuMB, groupMB: peak.groupMB, browserMB: peak.browserMB, utilityMB: peak.utilityMB, heapMB: 0, heapAfterGcMB: 0, nodes: 0, listeners: 0, rendererProcs: peak.rendererProcs };
    samples.push(row);
    console.log(`${label.padEnd(30)} PEAK renderer=${row.rendererMB}MB gpu=${row.gpuMB} group=${row.groupMB}`);
    return row;
  };

  let browser;
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`); break; }
    catch { await sleep(600); }
  }
  if (!browser) { try { proc.kill(); } catch {} throw new Error("CDP connect failed"); }

  const isApp = (u) => u && !u.startsWith("about:") && !u.startsWith("chrome-error:") && !u.startsWith("devtools:");
  let page = null;
  const fd = Date.now() + 15000;
  while (Date.now() < fd && !page) {
    for (const ctx of browser.contexts()) for (const p of ctx.pages()) if (isApp(p.url())) { page = p; break; }
    if (!page) await sleep(400);
  }
  if (!page) throw new Error("app page not found");
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  const client = await page.context().newCDPSession(page);
  await client.send("HeapProfiler.enable").catch(() => {});
  await client.send("Performance.enable").catch(() => {});

  try {
    // (a) idle
    await sleep(12000);
    await sample("a. idle (~12s after start)", page, client);

    // (b) open every feature panel twice
    const openPanels = async () => {
      const nav = page.getByRole("navigation", { name: "Features" });
      const btns = await nav.getByRole("button").all();
      for (const b of btns) {
        await b.click().catch(() => {});
        await sleep(250);
        await page.keyboard.press("Escape").catch(() => {});
        await sleep(150);
      }
    };
    await openPanels(); await openPanels();
    await sample("b. opened all panels x2", page, client);

    // Open Soulseek search tab (stays open across the searches).
    const openSearch = async () => {
      await page.getByRole("navigation", { name: "Features" }).getByRole("button", { name: /Soulseek/ }).click();
      await page.getByRole("tab", { name: "Search" }).waitFor({ timeout: 8000 });
    };
    const fireSearch = async () => {
      await page.getByLabel("Search").fill("hi-res jazz flac " + Math.random().toString(36).slice(2, 6));
      await page.getByRole("button", { name: "Search" }).click();
    };
    await openSearch();

    // (e) one big search — track the PEAK renderer working set during the burst (no GC).
    await peakDuring("e. PEAK during 1 search (15.6k)", 20000, fireSearch);
    await sample("e2. after 1 search (settled+GC)", page, client);

    // (f) 10 repeated searches back-to-back — peak over the whole run, then settled.
    await peakDuring("f. PEAK during 10 searches", 90000, async () => {
      for (let i = 0; i < 10; i++) {
        await fireSearch();
        await page.getByText(/search complete/).waitFor({ timeout: 30000 }).catch(() => {});
        await sleep(300);
      }
    });
    await sample("f1. after 10 searches (settled+GC)", page, client);

    // (g) toggle the FLAC chip 20× during a search (mem-002). Each toggle calls
    // soulseek_set_search_filters → the backend re-filters the WHOLE 15.6k set and
    // re-emits BEFORE the 2000 cap, so the per-toggle payload stays < 1 MB. Peak
    // renderer must stay bounded (≤ ~250 MB) through the churn.
    await peakDuring("g. PEAK toggling FLAC 20x during search", 45000, async () => {
      await fireSearch();
      await sleep(1500); // let results start streaming
      for (let i = 0; i < 20; i++) {
        await page.getByRole("button", { name: "FLAC" }).click().catch(() => {});
        await sleep(400);
      }
    });
    await sample("g1. after FLAC toggles (settled+GC)", page, client);

    // settle: close panel, idle, GC
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(5000);
    await sample("f2. settled (panel closed)", page, client);
  } finally {
    try { await browser.close(); } catch {}
    await new Promise((resolve) => {
      if (proc.exitCode !== null) return resolve();
      proc.once("exit", resolve);
      try { execFileSync("taskkill", ["/T", "/F", "/PID", String(rootPid)], { stdio: "ignore" }); } catch {}
      setTimeout(resolve, 8000);
    });
  }

  const report = { label: LABEL, exe: EXE, files: FILES, cap: CAP ?? "default(2000)", date: new Date().toISOString(), samples };
  writeFileSync(join(OUT, `real-mem-${LABEL}.json`), JSON.stringify(report, null, 2));
  const table = [
    `# real renderer memory — ${LABEL} (files=${FILES}, cap=${report.cap})`, "",
    "stage | renderer MB | renderer(gc) | gpu MB | group MB | heap MB | heap(gc) | nodes",
    "---|---|---|---|---|---|---|---",
    ...samples.map((s) => `${s.stage} | ${s.rendererMB} | ${s.rendererAfterGcMB} | ${s.gpuMB} | ${s.groupMB} | ${s.heapMB} | ${s.heapAfterGcMB} | ${s.nodes}`),
  ].join("\n");
  writeFileSync(join(OUT, `real-mem-${LABEL}.md`), table);
  console.log("\n" + table + "\n→ " + join(OUT, `real-mem-${LABEL}.md`));
}
main().catch((e) => { console.error(e); process.exit(1); });
