// dsp-ui-001 — the DSP panels in the REAL packaged exe over CDP (not the mocked
// browser layer). Proves the behaviours the controller asked for against the real
// engine:
//   1. Crossfeed toggle flips the signal path (Crossfeed step off→processed) AND the
//      bit-perfect flag (badge green→amber), and back — read from `signal_path_get`
//      (what the badge renders) while a real track plays on a silent VB-CABLE endpoint.
//      The Signal-path Device step names the endpoint the engine actually opened
//      (`engine_status.openDeviceName`).
//   2. A ReplayGain scan leaves the audio file BYTE-IDENTICAL (sha256 before == after),
//      and "Write tags to files…" changes the file ONLY after the confirmation dialog —
//      never implicit. Operates on a throwaway temp FLAC copy, never the corpus.
//
// Safety (CLAUDE.md §3): a throwaway config dir; playback only ever on a virtual
// VB-CABLE endpoint (silent); we kill only the process we started.
import { test, expect, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchRealApp, setWindowSize, findAppExe, type RealApp } from "./launch";
import { writeAudio, haveFfmpeg } from "../fixtures/make-audio";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img/real-app");

test.skip(!findAppExe(), "app exe not built — run `npx tauri build --no-bundle` first");

type Dev = { id: string; name: string; isDefault: boolean };
type Stage = { name: string; format: string | null; detail: string | null; quality: string };
type SigPath = { stages: Stage[]; bitPerfect: boolean };
type Status = { running: boolean; openDeviceId: string; openDeviceName: string; state: string; positionMs: number };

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

const sha256 = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const stage = (sp: SigPath, name: string) => sp.stages.find((s) => s.name === name);

// A real 20 s tone WAV at the cable's fixed 48 kHz (bit-perfect in exclusive). Silent
// to the user — it only ever plays on a virtual VB-CABLE endpoint.
function toneWav(path: string, seconds = 20, freq = 440, sr = 48_000): void {
  const n = sr * seconds;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sr) * 12000), 44 + i * 2);
  writeFileSync(path, b);
}

let app: RealApp;
let page: Page;
let cables: Dev[] = [];

test.beforeAll(async () => {
  app = await launchRealApp({ port: 9329 });
  page = app.page;
  await page.waitForTimeout(800);
  const devs = await inv<Dev[]>(page, "devices").catch(() => [] as Dev[]);
  cables = devs.filter((d) => /CABLE/i.test(d.name));
});
test.afterAll(async () => { await app?.close(); });

test("Crossfeed toggle flips the signal path + bit-perfect badge, and back (real exe)", async () => {
  test.setTimeout(90_000);
  test.skip(cables.length < 1, "needs a VB-Audio CABLE endpoint to play silently");
  const cab = cables[0];

  // Make the cable the active output (exclusive = bit-perfect at its native 48 kHz) and
  // reload so the app's DSP panels track this device, then play a tone on it.
  await inv(page, "settings_set", { settings: { backend: "native", deviceId: cab.id, deviceName: cab.name, mode: "exclusive", dsdMode: "auto", dsdDevices: {}, vuMeters: true } });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1000);

  const dir = mkdtempSync(join(tmpdir(), "lyra-cf-"));
  const file = join(dir, "tone.wav");
  toneWav(file);
  await inv(page, "engine_start", { config: { deviceId: cab.id, mode: "exclusive", dsdMode: "auto" } });
  const pl = await inv<{ id: string }[]>(page, "playlists_list", {}).then((l) => l[0]?.id);
  await inv(page, "playlists_add", { id: pl, paths: [file] });
  await inv(page, "engine_send", { cmd: { type: "setQueue", paths: [file] } });
  await inv(page, "engine_send", { cmd: { type: "playAt", index: 0 } });
  await expect.poll(async () => (await inv<Status>(page, "engine_status", {})).state, { timeout: 15_000, intervals: [250] }).toBe("playing");

  // Open the Crossfeed panel (real UI) and make sure crossfeed is OFF for this device.
  await page.getByRole("button", { name: /Crossfeed/ }).first().click();
  await expect(page.getByRole("region", { name: "Crossfeed" })).toBeVisible();
  // Read state from the (1px, visually-hidden) checkbox, but CLICK the visible label — the
  // hidden input's position under the stage's CSS `zoom` is unreliable for Playwright clicks.
  const toggle = page.locator('input[aria-label="Crossfeed on"]');
  const toggleLabel = page.locator("label.cf-toggle");
  if (await toggle.isChecked()) { await toggleLabel.click(); await page.waitForTimeout(400); }

  // Baseline: the path is bit-perfect and the Crossfeed step is OFF; the badge is green.
  await expect.poll(async () => (await inv<SigPath>(page, "signal_path_get", {})).bitPerfect, { timeout: 10_000, intervals: [250] }).toBe(true);
  let sp = await inv<SigPath>(page, "signal_path_get", {});
  expect(stage(sp, "Crossfeed")?.quality, "crossfeed off").toBe("off");
  // The Device step names the endpoint the engine actually opened.
  const status = await inv<Status>(page, "engine_status", {});
  expect(stage(sp, "Device")?.detail, "signal path names the open device").toContain(status.openDeviceName.slice(0, 6));
  expect(await badgeFill(page), "badge green when bit-perfect").toBe("#2f6b3a");

  // Toggle crossfeed ON via the real toggle → path becomes processed, badge amber.
  await toggleLabel.click();
  await expect.poll(async () => (await inv<SigPath>(page, "signal_path_get", {})).bitPerfect, { timeout: 10_000, intervals: [250] }).toBe(false);
  sp = await inv<SigPath>(page, "signal_path_get", {});
  expect(stage(sp, "Crossfeed")?.quality, "crossfeed processed when on").toBe("processed");
  await expect.poll(() => badgeFill(page), { timeout: 8_000, intervals: [250] }).toBe("#9c6a1e");
  await page.screenshot({ path: `${SHOTS}/dsp-crossfeed-on.png` });

  // Toggle OFF → back to bit-perfect (green), crossfeed step off.
  await toggleLabel.click();
  await expect.poll(async () => (await inv<SigPath>(page, "signal_path_get", {})).bitPerfect, { timeout: 10_000, intervals: [250] }).toBe(true);
  expect(stage(await inv<SigPath>(page, "signal_path_get", {}), "Crossfeed")?.quality).toBe("off");

  // Option B (Hoai 2026-12-15): turning ReplayGain on makes the signal path's ReplayGain
  // step DIGITAL (amber) — never "via volume" — and the whole path not bit-perfect.
  await page.getByRole("button", { name: /ReplayGain/ }).first().click();
  await expect(page.getByRole("region", { name: "ReplayGain" })).toBeVisible();
  await page.getByRole("tab", { name: "Track" }).click({ force: true });
  await expect.poll(async () => stage(await inv<SigPath>(page, "signal_path_get", {}), "ReplayGain")?.quality, { timeout: 10_000, intervals: [250] }).toBe("processed");
  const rgPath = await inv<SigPath>(page, "signal_path_get", {});
  expect(stage(rgPath, "ReplayGain")?.detail ?? "", "RG step is digital, never via volume").toMatch(/digital/i);
  expect(stage(rgPath, "ReplayGain")?.detail ?? "").not.toMatch(/via (device )?volume/i);
  await page.getByRole("tab", { name: "Off" }).click({ force: true }); // restore

  await inv(page, "engine_shutdown", {}).catch(() => {}); // leave no cable streaming
  await inv(page, "crossfeed_set", { deviceId: cab.id, crossfeed: { enabled: false, preset: "natural", cutFreqHz: 700, feedDb: -4 } }).catch(() => {});
});

// ux-006 #1b (R49) — honesty is the product. Opened in WASAPI SHARED mode, the Output
// stage and the whole-path verdict must NEVER say bit-perfect / exclusive / no-dither:
// the Windows mixer owns the samples. The deck badge must not be green either.
test("shared-mode Output is never bit-perfect / exclusive (real exe)", async () => {
  test.setTimeout(90_000);
  test.skip(cables.length < 1, "needs a VB-Audio CABLE endpoint to play silently");
  const cab = cables[0];
  await inv(page, "settings_set", { settings: { backend: "native", deviceId: cab.id, deviceName: cab.name, mode: "shared", dsdMode: "auto", dsdDevices: {}, vuMeters: true } });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1000);
  const dir = mkdtempSync(join(tmpdir(), "lyra-shared-"));
  const file = join(dir, "tone.wav");
  toneWav(file);
  await inv(page, "engine_start", { config: { deviceId: cab.id, mode: "shared", dsdMode: "auto" } });
  const pl = await inv<{ id: string }[]>(page, "playlists_list", {}).then((l) => l[0]?.id);
  await inv(page, "playlists_add", { id: pl, paths: [file] });
  await inv(page, "engine_send", { cmd: { type: "setQueue", paths: [file] } });
  await inv(page, "engine_send", { cmd: { type: "playAt", index: 0 } });
  await expect.poll(async () => (await inv<Status>(page, "engine_status", {})).state, { timeout: 15_000, intervals: [250] }).toBe("playing");

  const sp = await inv<SigPath>(page, "signal_path_get", {});
  expect(sp.bitPerfect, "shared mode is never bit-perfect").toBe(false);
  const out = stage(sp, "Output");
  expect(out?.quality, "Output stage is processed in shared mode").toBe("processed");
  const detail = (out?.detail ?? "").toLowerCase();
  expect(detail, "Output names shared / the mixer").toMatch(/shared|mixer/);
  expect(detail, "Output never claims exclusive in shared mode").not.toMatch(/exclusive/);
  expect(detail, "Output never claims no-dither in shared mode").not.toMatch(/no dither/);
  // The Signal-path panel (real UI) shows the honest verdict, not "Bit-perfect".
  await page.getByRole("button", { name: /Signal path/ }).first().click();
  await expect(page.getByRole("region", { name: "Signal path" })).toBeVisible();
  await expect(page.getByText(/Processed · not bit-identical/)).toBeVisible();
  await expect(page.getByText("Bit-perfect to the DAC")).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/dsp-shared-output.png` });

  await inv(page, "engine_shutdown", {}).catch(() => {});
});

test("ReplayGain scan is byte-identical; Write tags writes only after the confirmation", async () => {
  test.setTimeout(90_000);
  test.skip(!haveFfmpeg(), "needs ffmpeg to make a real FLAC fixture");
  const dir = mkdtempSync(join(tmpdir(), "lyra-rg-"));
  const flac = join(dir, "rg-fixture.flac");
  writeAudio(flac);
  const h0 = sha256(flac);
  expect(readFileSync(flac).length, "a real FLAC fixture was produced").toBeGreaterThan(200);

  // Seed the shown playlist with the fixture (keep it across the reload) and open the panel.
  const pls = await inv<{ id: string; title: string }[]>(page, "playlists_list", {});
  const pl = pls[0];
  await inv(page, "playlists_add", { id: pl.id, paths: [flac] });
  await inv(page, "default_touched_set", { touched: true });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1000);
  await page.getByRole("button", { name: /ReplayGain/ }).first().click();
  await expect(page.getByRole("region", { name: "ReplayGain" })).toBeVisible();
  await page.getByRole("tab", { name: "Track" }).click({ force: true }); // a non-Off mode

  // SCAN (read-only): stores loudness in Lyra's library, never the file.
  await page.getByRole("button", { name: /Scan missing ReplayGain tags/ }).click({ force: true });
  await expect.poll(async () => inv<boolean>(page, "replaygain_scanning", {}), { timeout: 40_000, intervals: [400] }).toBe(false);
  expect(sha256(flac), "scan leaves the file byte-identical").toBe(h0);

  // review-4 #1: after the scan the per-track table shows the MEASURED gain + peak for an
  // audible track (not "—"), without reopening. Poll — the table re-resolves asynchronously.
  await expect.poll(async () => page.evaluate(() =>
    Array.from(document.querySelectorAll(".rg-level-t tbody tr")).some((row) =>
      /-?\d+(\.\d+)? dB/.test(row.querySelectorAll("td")[2]?.textContent?.trim() ?? "")),
  ), { timeout: 15_000, intervals: [400] }).toBe(true);

  // review-5 (HEARING SAFETY): the near-silent rg-fixture must NEVER be applied as a huge
  // boost. The engine's resolved gain for it is ≤ +12 dB, and it is flagged silent or capped.
  const applied = await inv<{ gainDb: number; capped: boolean; silent: boolean }>(page, "replaygain_apply", { path: flac, isAlbumInOrder: false, deviceVolumeAvailable: false });
  expect(applied.gainDb, `rg-fixture must not be boosted past +12 dB (got ${applied.gainDb})`).toBeLessThanOrEqual(12.001);
  expect(applied.silent || applied.capped, "rg-fixture is flagged silent or capped").toBe(true);
  const fixtureRow = await page.evaluate(() => {
    const row = Array.from(document.querySelectorAll(".rg-level-t tbody tr")).find((r) => (r.textContent ?? "").includes("rg-fixture"));
    if (!row) return null;
    const tds = Array.from(row.querySelectorAll("td")).map((td) => (td.textContent ?? "").trim());
    return { gain: tds[2], applied: tds[4] };
  });
  expect(fixtureRow, "the rg-fixture row is present").not.toBeNull();
  expect(fixtureRow!.gain === "silent" || /capped|silent/.test(fixtureRow!.applied),
    `rg-fixture shown safely (gain=${fixtureRow?.gain}, applied=${fixtureRow?.applied})`).toBe(true);
  await page.screenshot({ path: `${SHOTS}/dsp-replaygain.png` }); // evidence: the populated + safe table

  // WRITE TAGS requires the confirmation dialog — nothing is written on open or Cancel.
  await page.getByRole("button", { name: /Write tags to files/ }).click({ force: true });
  await expect(page.getByRole("alertdialog", { name: /Write ReplayGain tags/ })).toBeVisible();
  expect(sha256(flac), "no write before confirming").toBe(h0);
  await page.getByRole("button", { name: "Cancel" }).click({ force: true });
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(sha256(flac), "no write after Cancel").toBe(h0);

  // Confirm → the file IS changed (REPLAYGAIN_* tags written).
  await page.getByRole("button", { name: /Write tags to files/ }).click({ force: true });
  await expect(page.getByRole("alertdialog", { name: /Write ReplayGain tags/ })).toBeVisible();
  await page.getByRole("button", { name: "Write tags", exact: true }).click({ force: true });
  await expect.poll(() => sha256(flac), { timeout: 15_000, intervals: [400] }).not.toBe(h0);
});

test("Crossfeed per-output name is readable at min size — wraps, never clipped to a letter (R44)", async () => {
  test.setTimeout(60_000);
  await setWindowSize(page, 800, 680); // min window — the case that truncated to "X…"
  await page.waitForTimeout(400);
  await page.getByRole("button", { name: /Crossfeed/ }).first().click();
  await expect(page.getByRole("region", { name: "Crossfeed" })).toBeVisible();
  // The per-output list loads async (devices() + per-device crossfeed_get); wait for a row.
  await page.waitForSelector(".cf-output-name", { timeout: 10_000 });
  // The row with the LONGEST device name (a VB-CABLE name is long) is where truncation bit.
  const info = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll(".cf-output-name")) as HTMLElement[];
    let best: HTMLElement | null = null;
    for (const el of els) if (!best || (el.textContent ?? "").length > (best.textContent ?? "").length) best = el;
    if (!best) return null;
    const cs = getComputedStyle(best);
    const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    // Visible chars ≈ the first line's rendered width ÷ the per-char advance. Measure the
    // advance from a 20-char probe in the same computed font, so this is font-size agnostic.
    const probe = document.createElement("span");
    probe.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font:${cs.font}`;
    probe.textContent = "MMMMMMMMMMMMMMMMMMMM"; // 20 chars
    best.appendChild(probe);
    const perChar = probe.getBoundingClientRect().width / 20;
    const nameWidth = best.getBoundingClientRect().width;
    best.removeChild(probe);
    const lines = Math.min(2, Math.max(1, Math.round(best.clientHeight / (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3))));
    return {
      len: (best.textContent ?? "").length,
      whiteSpace: cs.whiteSpace,
      lines,
      visibleChars: perChar > 0 ? Math.floor((nameWidth / perChar) * lines) : 0,
      unscaledWidth: nameWidth / scale,
    };
  });
  expect(info, "a crossfeed per-output row is present").not.toBeNull();
  expect(info!.whiteSpace, "name is NOT single-line nowrap (would truncate to a letter)").not.toBe("nowrap");
  expect(info!.len, "the full long device name is the element text").toBeGreaterThanOrEqual(12);
  // The visible name (across up to two wrapped lines) shows far more than a single letter —
  // ≥ ~12 chars — so a long device name is readable at min size, not clipped to "X…".
  expect(info!.visibleChars, `name shows ≥ 12 chars (fits ${info!.visibleChars})`).toBeGreaterThanOrEqual(12);
  await setWindowSize(page, 1180, 760); // restore for later tests
});

// The deck badge's fill colour (green = bit-perfect, amber = processed). The badge is an
// SVG <g role="img"> with a <title> naming the bit-perfect state (Badge.tsx).
async function badgeFill(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const gs = Array.from(document.querySelectorAll('g[role="img"]'));
    const badge = gs.find((g) => /bit-perfect|processed/i.test(g.querySelector("title")?.textContent ?? ""));
    return badge?.querySelector("rect")?.getAttribute("fill") ?? null;
  });
}
