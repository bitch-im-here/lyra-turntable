// ux-005 — device loss / return (Hoai's decision, docs/ROADMAP.md 2026-12-14), in the
// browser against the Vite build with mocked IPC. The engine + watcher are simulated by
// emitting the exact engine://event payloads the Rust side sends; every IPC call the
// webview makes is recorded on window.__ipc so we assert the ORDER of what it does:
//   1. device unplugged while playing → PAUSE (pause sent, UI paused, friendly notice,
//      no error toast) and the place is remembered;
//   2. Play while still gone → restart on what is available (engine_start) and continue
//      at the remembered place (setQueue → playAt → seek);
//   3. chosen device plugged in while playing → switch (engine_start) and keep playing
//      at the same place;
//   4. plugged back while paused because of the unplug → switch and RESUME.
// The Rust policy that decides 1/3/4 from real Windows notifications is unit-tested in
// src-tauri/src/devicewatch.rs (fake notifier); the real exe is driven in
// tests/ui/real-app/device-loss.spec.ts.
import { test, expect, type Page } from "@playwright/test";

const URL = "/tests/ui/e2e/index.html";
type Call = { cmd: string; args: Record<string, unknown> };
type Emit = (p: unknown) => void;
const emit = (page: Page, p: unknown) => page.evaluate((pp) => (window as unknown as { __emitEngine: Emit }).__emitEngine(pp), p);
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __ipc: Call[] }).__ipc.map((c) => ({ cmd: c.cmd, args: c.args })));
const clearIpc = (page: Page) => page.evaluate(() => ((window as unknown as { __ipc: Call[] }).__ipc.length = 0));
// Engine commands (engine_send) and restarts (engine_start) in order, as short strings.
async function engineLog(page: Page): Promise<string[]> {
  return (await calls(page))
    .filter((c) => c.cmd === "engine_send" || c.cmd === "engine_start")
    .map((c) => {
      if (c.cmd === "engine_start") return "start";
      const cmd = c.args.cmd as { type: string; index?: number; seconds?: number };
      if (cmd.type === "playAt") return `playAt:${cmd.index}`;
      if (cmd.type === "seek") return `seek:${cmd.seconds}`;
      return cmd.type;
    });
}
const playKey = (page: Page) => page.getByRole("button", { name: "Play", exact: true });
const pauseKey = (page: Page) => page.getByRole("button", { name: "Pause", exact: true });
// "Paused" (not "Stopped") — the record stays on the platter at the kept place.
const kicker = (page: Page) => page.locator("p.kicker").first();

// Mixtape (3 tracks) loaded; track 2 ("Bravo Song", index 1) playing at 42 s.
async function playingAt42(page: Page) {
  await page.setViewportSize({ width: 1040, height: 724 });
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
  await page.locator(".list > li").nth(1).dblclick();
  await emit(page, { kind: "track", path: "Bravo Song", title: "Bravo Song", durationSeconds: 123, source: "FLAC" });
  await emit(page, { kind: "state", state: "playing" });
  await emit(page, { kind: "position", frame: 42 * 44100, seconds: 42 });
  await expect(pauseKey(page)).toBeVisible();
  await clearIpc(page);
}

test.describe("ux-005 device loss / return", () => {
  test("rule 1: unplugged while playing → paused, place kept, friendly notice (no error)", async ({ page }) => {
    await playingAt42(page);
    await emit(page, { kind: "deviceLost", message: "Sony Audio was disconnected — playback paused." });
    // The engine reports "stopped" after a loss — the UI must still say paused.
    await emit(page, { kind: "state", state: "stopped" });
    await expect(playKey(page)).toBeVisible();
    await expect(kicker(page)).toHaveText("Paused");
    const toast = page.locator(".toast");
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("disconnected");
    await expect(toast).toContainText("paused");
    expect(await toast.textContent()).not.toMatch(/\{0\.0\.0|endpoint|error/i);
    expect(await engineLog(page)).toEqual(["pause"]);
  });

  test("rule 1 (engine noticed first): a device-lost error while playing pauses, not an error", async ({ page }) => {
    await playingAt42(page);
    await emit(page, { kind: "error", message: "device error: device lost" });
    await emit(page, { kind: "state", state: "stopped" });
    // …then the watcher's named notice arrives too: still one pause, still paused.
    await emit(page, { kind: "deviceLost", message: "Sony Audio was disconnected — playback paused." });
    await expect(playKey(page)).toBeVisible();
    await expect(kicker(page)).toHaveText("Paused");
    await expect(page.locator(".toast")).toContainText("disconnected");
    expect(await engineLog(page)).toEqual(["pause"]);
  });

  test("review: a mid-playback open failure is a real error, not an unplug", async ({ page }) => {
    await playingAt42(page);
    // Exclusive mode can't open the next track's format: device error, but the device is there.
    await emit(page, { kind: "error", message: "device error: device accepts no exclusive container for 24-bit audio at 352800 Hz without resampling" });
    await emit(page, { kind: "state", state: "stopped" });
    const toast = page.locator(".toast").first();
    await expect(toast).toBeVisible();
    await expect(toast).not.toContainText("disconnected");
    await expect(kicker(page)).toHaveText("Stopped");
    // No resume point: Play goes straight to the engine, no restart.
    await clearIpc(page);
    await playKey(page).click();
    await expect.poll(() => engineLog(page)).toContain("play");
    expect(await engineLog(page)).not.toContain("start");
  });

  test("rule 2: Play while the device is still gone → restart on what is available, continue at 42 s", async ({ page }) => {
    await playingAt42(page);
    await emit(page, { kind: "deviceLost", message: "Sony Audio was disconnected — playback paused." });
    await emit(page, { kind: "state", state: "stopped" });
    await clearIpc(page);
    await playKey(page).click();
    await expect.poll(() => engineLog(page)).toEqual(["start", "setQueue", "playAt:1", "seek:42"]);
    // The restart is on the SAVED settings (the Rust side falls back to what is present).
    const start = (await calls(page)).find((c) => c.cmd === "engine_start")!;
    expect((start.args.config as { deviceId: string }).deviceId).toBe("dev-xmos");
  });

  test("rule 2 + next: Next while gone also restarts first and plays the next track from 0", async ({ page }) => {
    await playingAt42(page);
    await emit(page, { kind: "deviceLost", message: "Sony Audio was disconnected — playback paused." });
    await clearIpc(page);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect.poll(() => engineLog(page)).toEqual(["start", "setQueue", "playAt:2"]);
  });

  test("rule 3: chosen device plugged in while playing → switch now, keep playing at the same place", async ({ page }) => {
    await playingAt42(page);
    await emit(page, { kind: "deviceReturned", message: "Sony Audio is back — switching to it.", resume: false });
    await expect(page.locator(".toast")).toContainText("is back");
    await expect.poll(() => engineLog(page)).toEqual(["start", "setQueue", "playAt:1", "seek:42"]);
  });

  test("rule 4: plugged back while paused by the unplug → switch and resume at 42 s", async ({ page }) => {
    await playingAt42(page);
    await emit(page, { kind: "deviceLost", message: "Sony Audio was disconnected — playback paused." });
    await emit(page, { kind: "state", state: "stopped" });
    await clearIpc(page);
    await emit(page, { kind: "deviceReturned", message: "Sony Audio is back — resuming playback.", resume: true });
    await expect(page.locator(".toast")).toContainText("resuming");
    await expect.poll(() => engineLog(page)).toEqual(["start", "setQueue", "playAt:1", "seek:42"]);
  });

  test("user-paused + device returns → switch but stay paused; Play continues at the same place", async ({ page }) => {
    await playingAt42(page);
    await pauseKey(page).click();
    await emit(page, { kind: "state", state: "paused" });
    await clearIpc(page);
    await emit(page, { kind: "deviceReturned", message: "Sony Audio is back — switching to it.", resume: false });
    await expect.poll(() => engineLog(page)).toEqual(["start"]);
    await emit(page, { kind: "state", state: "stopped" }); // the fresh engine is idle
    await expect(playKey(page)).toBeVisible();
    await expect(kicker(page)).toHaveText("Paused");
    await playKey(page).click();
    await expect.poll(() => engineLog(page)).toEqual(["start", "setQueue", "playAt:1", "seek:42"]);
  });

  test("review: unplug while the USER paused → stays Paused, no raw error; Play restarts first", async ({ page }) => {
    await playingAt42(page);
    await pauseKey(page).click();
    await emit(page, { kind: "state", state: "paused" });
    await clearIpc(page);
    // The render thread keeps running while paused, so the engine reports the loss.
    await emit(page, { kind: "error", message: "device error: device lost" });
    await emit(page, { kind: "state", state: "stopped" });
    await expect(kicker(page)).toHaveText("Paused");
    const toast = page.locator(".toast").first();
    await expect(toast).toContainText("disconnected");
    await expect(toast).not.toContainText("device error");
    await clearIpc(page);
    await playKey(page).click();
    await expect.poll(() => engineLog(page)).toEqual(["start", "setQueue", "playAt:1", "seek:42"]);
  });

  test("review: seek while paused by an unplug moves the resume point", async ({ page }) => {
    await playingAt42(page);
    await emit(page, { kind: "deviceLost", message: "Sony Audio was disconnected — playback paused." });
    await emit(page, { kind: "state", state: "stopped" });
    await clearIpc(page);
    const bar = page.locator(".np-bar");
    const box = (await bar.boundingBox())!;
    await bar.click({ position: { x: box.width * 0.65, y: box.height / 2 } });
    // No seek to the (dead) engine while paused by the unplug.
    expect(await engineLog(page)).toEqual([]);
    await playKey(page).click();
    await expect.poll(async () => (await engineLog(page)).length).toBe(4);
    const log = await engineLog(page);
    expect(log.slice(0, 3)).toEqual(["start", "setQueue", "playAt:1"]);
    const at = Number(log[3].replace("seek:", ""));
    expect(at, `resumes at the new spot (${log[3]}), not 42`).toBeGreaterThan(60);
  });

  test("review: Next on the last track after an unplug stays paused (no replay from 0)", async ({ page }) => {
    await page.setViewportSize({ width: 1040, height: 724 });
    await page.goto(URL, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".list > li")).toHaveCount(3, { timeout: 20_000 });
    await page.locator(".list > li").nth(2).dblclick();
    await emit(page, { kind: "track", path: "Charlie Tune", title: "Charlie Tune", durationSeconds: 123, source: "FLAC" });
    await emit(page, { kind: "state", state: "playing" });
    await emit(page, { kind: "position", frame: 42 * 44100, seconds: 42 });
    await emit(page, { kind: "deviceLost", message: "Sony Audio was disconnected — playback paused." });
    await clearIpc(page);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.waitForTimeout(400);
    expect(await engineLog(page)).toEqual([]);
    await expect(kicker(page)).toHaveText("Paused");
    // Play still continues the last track at 42 s.
    await playKey(page).click();
    await expect.poll(() => engineLog(page)).toEqual(["start", "setQueue", "playAt:2", "seek:42"]);
  });

  test("stress: 20 unplug/replug cycles never leave a stale state or a raw id", async ({ page }) => {
    await playingAt42(page);
    for (let i = 0; i < 20; i++) {
      await emit(page, { kind: "deviceLost", message: "Sony Audio was disconnected — playback paused." });
      await emit(page, { kind: "state", state: "stopped" });
      await emit(page, { kind: "deviceReturned", message: "Sony Audio is back — resuming playback.", resume: true });
    }
    // Every cycle ends with a resume at the same place; nothing plays a wrong track.
    await expect.poll(async () => (await engineLog(page)).filter((x) => x === "playAt:1").length, { timeout: 20_000 }).toBe(20);
    const log = await engineLog(page);
    expect(log.filter((x) => x.startsWith("playAt") && x !== "playAt:1")).toEqual([]);
    expect((await page.locator(".toast").textContent()) ?? "").not.toMatch(/\{0\.0\.0|endpoint/i);
  });
});
