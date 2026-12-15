// fix-ux-001 — launch the REAL built Tauri app and drive it over CDP.
//
// Why this exists: the old UI gate ran the Vite build in Edge at ONE fixed size
// (1040×724) with a mocked engine, so it never caught the resize / zoom / device
// bugs Hoai hit in the real window. This harness launches the actual release (or
// debug) exe with WebView2's remote-debugging port open and connects Playwright to
// it, so tests exercise the real window, the real engine and real WASAPI devices.
//
// Safety (CLAUDE.md §3): the app is launched with THROWAWAY profile dirs — a temp
// WebView2 user-data folder and temp APPDATA/LOCALAPPDATA — so it never reads or
// writes Hoai's installed app, its settings, or the foobar2000 profile. We only kill
// the process we started, by handle.
import { chromium, type Browser, type Page } from "@playwright/test";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, "../../..");

/** Tauri identifier (tauri.conf.json) — the app config dir is APPDATA/<identifier>. */
export const APP_IDENTIFIER = "com.hoai.turntable";

/** Locate the built app exe (release preferred, then debug). Null if not built. */
export function findAppExe(): string | null {
  const names = ["lyra.exe", "turntable.exe", "Lyra Turntable.exe"];
  const dirs = [
    join(ROOT, "target/release"),
    join(ROOT, "target/debug"),
    join(ROOT, "src-tauri/target/release"),
    join(ROOT, "src-tauri/target/debug"),
  ];
  for (const d of dirs) for (const n of names) { const p = join(d, n); if (existsSync(p)) return p; }
  return null;
}

export type SeedSettings = Record<string, unknown>;

export type RealApp = {
  browser: Browser;
  page: Page;
  proc: ChildProcess;
  vite: ChildProcess | null;
  appData: string;
  /** The LYRA_CONFIG_DIR used (settings.json + playlists.sqlite live here). Reuse it in a
   *  second launch, or read it directly, to test that added tracks persist across a restart. */
  configDir: string;
  close: () => Promise<void>;
};

/** The exe loads its frontend from the dev URL (http://localhost:1420) in a
 *  `cargo`/`cargo --release` build (only `tauri build` embeds the frontend). So the
 *  real-app harness serves the frontend on 1420 first; otherwise the webview shows a
 *  `chrome-error://` ERR_CONNECTION_REFUSED page (THIS was the "WebView2 crash" — it
 *  was never a crash or a transparency issue). Returns the Vite process (or null if a
 *  server is already answering on 1420). */
/** Fail loudly if the server already on `port` belongs to a DIFFERENT worktree.
 *  Windows-only (the real-app harness is WebView2/Windows); best-effort elsewhere. */
function foreignServerGuard(port: number): void {
  if (process.platform !== "win32") return;
  let cmdline = "";
  try {
    const ps =
      `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1;` +
      `if ($c) { (Get-CimInstance Win32_Process -Filter ("ProcessId=" + $c.OwningProcess)).CommandLine }`;
    cmdline = execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8" }).trim();
  } catch { return; /* can't introspect — don't block */ }
  if (!cmdline) return;
  const norm = (s: string) => s.replace(/\\/g, "/").toLowerCase();
  if (!norm(cmdline).includes(norm(ROOT))) {
    throw new Error(
      `A dev server is already on :${port} but it belongs to another worktree, not this one:\n` +
        `  this worktree: ${ROOT}\n` +
        `  server cmd:    ${cmdline}\n` +
        `It would serve the WRONG branch's frontend into the real window. Free :${port} ` +
        `(stop that worktree's \`npm run dev\`/vite) and re-run, or run this suite from the ` +
        `worktree that owns :${port}.`,
    );
  }
}

async function ensureFrontend(port = 1420): Promise<ChildProcess | null> {
  const ok = async () => {
    try { const r = await fetch(`http://localhost:${port}/`); return r.ok; } catch { return false; }
  };
  if (await ok()) {
    // A server is already answering on :1420. In a multi-worktree checkout this can
    // be ANOTHER worktree's vite (the port is shared), which would silently serve a
    // DIFFERENT branch's frontend into our real window — the real-app suite would
    // then "pass" against the wrong UI and overwrite our screenshots with it. Guard:
    // the listening process's command line must reference THIS worktree root; else
    // fail loudly so the operator frees :1420 (we never kill a process we didn't start).
    foreignServerGuard(port);
    return null;
  }
  const vite = spawn(process.platform === "win32" ? "npx.cmd" : "npx", ["vite", "--port", String(port), "--strictPort"], {
    cwd: ROOT, stdio: "ignore", shell: process.platform === "win32",
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await ok()) return vite;
    await new Promise((r) => setTimeout(r, 400));
  }
  try { vite.kill(); } catch { /* ignore */ }
  throw new Error("Vite dev server did not come up on :1420 for the real-app suite.");
}

/**
 * Launch the app over CDP. `seedSettings`, if given, is written to the temp app
 * config dir as settings.json BEFORE launch — used to reproduce "the saved output
 * device is missing at startup" (a bogus deviceId) without touching real settings.
 */
export async function launchRealApp(opts: { port?: number; seedSettings?: SeedSettings; configDir?: string; embeddedFrontend?: boolean } = {}): Promise<RealApp> {
  const port = opts.port ?? 9323;
  const exe = findAppExe();
  if (!exe) {
    throw new Error(
      "No built app exe found. Build it first:\n" +
        "  production (embeds the frontend, no :1420 needed):  npx tauri build --no-bundle   (then target/release/lyra.exe)\n" +
        "  dev (loads the dev URL :1420):                       cargo build -p turntable   (then target/debug/turntable.exe)",
    );
  }
  // A production `tauri build` EMBEDS the frontend (loads it via `tauri://`), so it does
  // NOT need a dev server on :1420 — only a plain `cargo build` loads the dev URL. When the
  // exe is a production build, skip the :1420 serve + foreign-server guard entirely (this is
  // what lets the suite run while another worktree owns :1420). Opt in via the option or the
  // LYRA_REALAPP_EMBEDDED=1 env (set when the suite is run against a `tauri build` exe).
  const embedded = opts.embeddedFrontend ?? process.env.LYRA_REALAPP_EMBEDDED === "1";
  const vite = embedded ? null : await ensureFrontend(1420);
  const userData = mkdtempSync(join(tmpdir(), "lyra-webview-"));
  const appData = mkdtempSync(join(tmpdir(), "lyra-appdata-"));
  const localData = mkdtempSync(join(tmpdir(), "lyra-localappdata-"));
  // LYRA_CONFIG_DIR fully isolates settings.json + playlists.sqlite from the real
  // profile (APPDATA env alone does NOT redirect Tauri's config dir on Windows).
  const configDir = opts.configDir ?? mkdtempSync(join(tmpdir(), "lyra-config-"));
  mkdirSync(configDir, { recursive: true });
  if (opts.seedSettings) {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "settings.json"), JSON.stringify(opts.seedSettings, null, 2), "utf8");
  }
  const proc = spawn(exe, [], {
    env: {
      ...process.env,
      // Tell the app it is under test: skip the HKCU "Open with" registration so the
      // suite never touches the real machine's file associations.
      LYRA_E2E: "1",
      LYRA_CONFIG_DIR: configDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
      WEBVIEW2_USER_DATA_FOLDER: userData,
      APPDATA: appData,
      LOCALAPPDATA: localData,
    },
    stdio: "ignore",
    windowsHide: false,
  });

  const deadline = Date.now() + 30_000;
  let browser: Browser | null = null;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); break; }
    catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 500)); }
  }
  if (!browser) {
    try { proc.kill(); } catch { /* already gone */ }
    throw new Error(`Could not connect to the app CDP endpoint on :${port} (is WebView2 remote debugging allowed here?): ${String(lastErr)}`);
  }

  // Find the app's own webview page (not an about:blank / devtools / error target).
  // WebView2 can expose several targets; poll briefly for the real app page.
  const isAppPage = (u: string) => !!u && !u.startsWith("about:") && !u.startsWith("chrome-error:") && !u.startsWith("devtools:");
  let page: Page | null = null;
  const findDeadline = Date.now() + 15_000;
  while (Date.now() < findDeadline && !page) {
    for (const ctx of browser.contexts())
      for (const p of ctx.pages())
        if (isAppPage(p.url())) { page = p; break; }
    if (!page) await new Promise((r) => setTimeout(r, 400));
  }
  if (!page) page = browser.contexts()[0]?.pages()[0] ?? (await browser.contexts()[0].waitForEvent("page"));
  await page.waitForLoadState("domcontentloaded").catch(() => {});

  const close = async () => {
    try { await browser!.close(); } catch { /* ignore */ }
    // FULLY tear down the app before returning. The app is single-instance, so a
    // restart test (persistence) that launches the next instance on the same config
    // dir before this one is gone would forward-and-attach to the OLD instance — the
    // "fresh start" never happens and the test reads stale state (flaky). A bare
    // proc.kill() kills only turntable.exe, not its WebView2 child tree, and a lingering
    // child can keep the --remote-debugging-port alive so the next instance's CDP attaches
    // to the old window. On Windows kill the whole PROCESS TREE and wait for exit.
    await new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      proc.once("exit", finish);
      try {
        if (process.platform === "win32" && proc.pid) {
          execFileSync("taskkill", ["/T", "/F", "/PID", String(proc.pid)], { stdio: "ignore" });
        } else {
          proc.kill();
        }
      } catch { /* already gone / race with exit event */ }
      setTimeout(finish, 8000); // fallback: never hang the suite
    });
    try { vite?.kill(); } catch { /* ignore */ }
  };
  return { browser, page, proc, vite, appData, configDir, close };
}

/** Resize the real OS window from a test via Tauri's internal window IPC (bare module
 *  specifiers don't resolve inside page.evaluate). Returns false if unavailable (then
 *  the browser e2e covers the size matrix). */
export async function setWindowSize(page: Page, width: number, height: number): Promise<boolean> {
  const ok = await page.evaluate(({ width, height }) => {
    const inv = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
    if (!inv) return Promise.resolve(false);
    // Size enum serializes as { Logical: { width, height } }; label is the window label.
    return inv("plugin:window|set_size", { label: "main", value: { Logical: { width, height } } })
      .then(() => true)
      .catch(() => false);
  }, { width, height });
  return ok;
}
