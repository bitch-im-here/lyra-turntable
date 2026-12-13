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
import { spawn, type ChildProcess } from "node:child_process";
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
  appData: string;
  close: () => Promise<void>;
};

/**
 * Launch the app over CDP. `seedSettings`, if given, is written to the temp app
 * config dir as settings.json BEFORE launch — used to reproduce "the saved output
 * device is missing at startup" (a bogus deviceId) without touching real settings.
 */
export async function launchRealApp(opts: { port?: number; seedSettings?: SeedSettings } = {}): Promise<RealApp> {
  const port = opts.port ?? 9323;
  const exe = findAppExe();
  if (!exe) {
    throw new Error(
      "No built app exe found. Build it first:\n" +
        "  release:  npm run tauri build   (then target/release/*.exe)\n" +
        "  debug:    cargo build -p turntable   (then target/debug/turntable.exe)",
    );
  }
  const userData = mkdtempSync(join(tmpdir(), "lyra-webview-"));
  const appData = mkdtempSync(join(tmpdir(), "lyra-appdata-"));
  const localData = mkdtempSync(join(tmpdir(), "lyra-localappdata-"));
  // LYRA_CONFIG_DIR fully isolates settings.json + playlists.sqlite from the real
  // profile (APPDATA env alone does NOT redirect Tauri's config dir on Windows).
  const configDir = mkdtempSync(join(tmpdir(), "lyra-config-"));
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
    try { proc.kill(); } catch { /* ignore */ }
  };
  return { browser, page, proc, appData, close };
}

/** Resize the real OS window from a test via the Tauri window plugin IPC. Returns
 *  false if the IPC is unavailable (then the browser e2e covers the size matrix). */
export async function setWindowSize(page: Page, width: number, height: number): Promise<boolean> {
  return page.evaluate(async ({ width, height }) => {
    try {
      const api = await import("@tauri-apps/api/window");
      const { getCurrentWindow, LogicalSize } = api as typeof import("@tauri-apps/api/window");
      await getCurrentWindow().setSize(new LogicalSize(width, height));
      return true;
    } catch {
      return false;
    }
  }, { width, height });
}
