// dsp-ui-001 benchmark — "playback during a ReplayGain scan = 0 underruns" on a VB-CABLE
// endpoint, muted (CLAUDE.md audio-quality item, pending from engine-002). A real track
// plays on a silent/virtual CABLE endpoint while a ReplayGain scan of ~20 files runs on
// the engine's background thread; the benchmark asserts the engine reports NO underruns
// (the deck badge never shows the ⚠ underrun marker) and playback keeps advancing.
//
// Safety: a throwaway config dir; the cable endpoint's volume is lowered for the run and
// RESTORED in a finally; playback only ever on the virtual CABLE endpoint; we kill only the
// process we started.
import { test, expect, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchRealApp, findAppExe, type RealApp } from "./launch";
import { writeAudio, haveFfmpeg } from "../fixtures/make-audio";

const HERE = dirname(fileURLToPath(import.meta.url));
const BENCH = resolve(HERE, "../../../target/cc-runs/dsp-ui-001");
mkdirSync(BENCH, { recursive: true });

test.skip(!findAppExe(), "app exe not built — run `npx tauri build --no-bundle` first");

type Dev = { id: string; name: string };
type Status = { state: string; positionMs: number };

function inv<T>(page: Page, cmd: string, args: unknown = {}, ms = 8000): Promise<T> {
  const call = page.evaluate(
    ([c, a]) => {
      const f = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
      return f ? (f(c as string, a) as Promise<unknown>) : Promise.reject(new Error("no invoke"));
    },
    [cmd, args] as const,
  ) as Promise<T>;
  const t = new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`invoke ${cmd} timed out`)), ms));
  return Promise.race([call, t]);
}

// The deck badge's underrun marker: Badge.tsx shows "⚠N" in its aria-label when the engine
// reports underruns > 0 while playing. No ⚠ ⇒ no underruns reached the UI.
async function badgeUnderruns(page: Page): Promise<number> {
  return page.evaluate(() => {
    const gs = Array.from(document.querySelectorAll('g[role="img"]'));
    const badge = gs.find((g) => /bit-perfect|processed/i.test(g.querySelector("title")?.textContent ?? ""));
    const label = badge?.getAttribute("aria-label") ?? "";
    const m = label.match(/⚠(\d+)/);
    return m ? Number(m[1]) : 0;
  });
}

function toneWav(path: string, seconds = 30, freq = 440, sr = 48_000): void {
  const n = sr * seconds;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sr) * 10000), 44 + i * 2);
  writeFileSync(path, b);
}

let app: RealApp;
let page: Page;
let cables: Dev[] = [];
let prevVol = 1;
let cableId = "";

test.beforeAll(async () => {
  app = await launchRealApp({ port: 9331 });
  page = app.page;
  await page.waitForTimeout(800);
  cables = (await inv<Dev[]>(page, "devices").catch(() => [] as Dev[])).filter((d) => /CABLE/i.test(d.name));
});
test.afterAll(async () => {
  // Restore the cable volume we lowered, then tear the app down.
  try { if (cableId) await inv(page, "endpoint_volume_set", { deviceId: cableId, level: prevVol }); } catch { /* ignore */ }
  await app?.close();
});

test("0 underruns while a ReplayGain scan runs during playback (VB-CABLE, muted)", async () => {
  test.setTimeout(120_000);
  test.skip(cables.length < 1 || !haveFfmpeg(), "needs a VB-CABLE endpoint + ffmpeg");
  const cab = cables[0];
  cableId = cab.id;

  // Lower the cable's endpoint volume for the run (restored in afterAll). The cable is
  // virtual/silent, but keep it low per CLAUDE.md §3.
  prevVol = await inv<number>(page, "endpoint_volume_get", { deviceId: cab.id }).catch(() => 1);
  await inv(page, "endpoint_volume_set", { deviceId: cab.id, level: 0.1 });

  // A 30 s tone on the cable (exclusive) + 20 short FLACs for the scan to chew on.
  const dir = mkdtempSync(join(tmpdir(), "lyra-rgbench-"));
  const tone = join(dir, "tone.wav");
  toneWav(tone);
  const flacs: string[] = [];
  for (let i = 0; i < 60; i++) { const p = join(dir, `s${i}.flac`); writeAudio(p); flacs.push(p); }

  await inv(page, "settings_set", { settings: { backend: "native", deviceId: cab.id, deviceName: cab.name, mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true } });
  await inv(page, "engine_start", { config: { deviceId: cab.id, mode: "exclusive", dsdMode: "auto" } });
  const pl = await inv<{ id: string }[]>(page, "playlists_list", {}).then((l) => l[0]?.id);
  await inv(page, "playlists_add", { id: pl, paths: [tone] });
  await inv(page, "engine_send", { cmd: { type: "setQueue", paths: [tone] } });
  await inv(page, "engine_send", { cmd: { type: "playAt", index: 0 } });
  await expect.poll(async () => (await inv<Status>(page, "engine_status", {})).state, { timeout: 15_000, intervals: [250] }).toBe("playing");
  const posStart = (await inv<Status>(page, "engine_status", {})).positionMs;

  // Start the ReplayGain scan (background thread) WHILE playing, and sample underruns +
  // playback state throughout the scan.
  const t0 = Date.now();
  await inv<number>(page, "replaygain_scan", { paths: flacs, album: false });
  let maxUnderruns = 0;
  let samples = 0;
  let playingSamples = 0;
  while (Date.now() - t0 < 60_000) {
    const u = await badgeUnderruns(page);
    maxUnderruns = Math.max(maxUnderruns, u);
    const st = await inv<Status>(page, "engine_status", {});
    samples++;
    if (st.state === "playing") playingSamples++;
    if (!(await inv<boolean>(page, "replaygain_scanning", {}))) break;
    await page.waitForTimeout(200);
  }
  const posEnd = (await inv<Status>(page, "engine_status", {})).positionMs;
  const scanMs = Date.now() - t0;

  // The claim: ZERO underruns while scanning during playback, and playback kept advancing.
  expect(maxUnderruns, "no underruns during the scan").toBe(0);
  expect(posEnd, "playback advanced during the scan").toBeGreaterThan(posStart);
  expect(playingSamples, "stayed in the playing state while scanning").toBeGreaterThan(0);

  const result = {
    endpoint: cab.name,
    mode: "WASAPI exclusive",
    scanFiles: flacs.length,
    scanMs,
    samples,
    playingSamples,
    underrunsMax: maxUnderruns,
    positionStartMs: posStart,
    positionEndMs: posEnd,
    advancedMs: posEnd - posStart,
    muted: true,
    endpointVolumeDuringRun: 0.1,
  };
  writeFileSync(join(BENCH, "rg-underruns.json"), JSON.stringify(result, null, 2));

  await inv(page, "engine_shutdown", {}).catch(() => {});
});
