// fix-ux-001 — real-app device-event tests (bug #5). The engine runs for real, so
// these prove the behaviour Hoai hit: a saved output device that is no longer
// present must NOT crash with a raw endpoint id. Instead the engine falls back to
// the current default device (the Windows default is never changed) and the UI
// shows a friendly, id-free message.
//
// Safety: launched with throwaway temp profiles (launch.ts). The bogus device id is
// never a real endpoint, so nothing opens a muted/loud stream; only the device
// resolution + fallback notice path runs.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchRealApp, findAppExe, type RealApp } from "./launch";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../../../docs/benchmarks/img/real-app");
mkdirSync(SHOTS, { recursive: true });

test.skip(!findAppExe(), "app exe not built — run `npm run tauri build` or `cargo build -p turntable` first");

// A plausible-looking but non-existent WASAPI endpoint id (the shape Hoai saw).
const BOGUS_ID = "{0.0.0.00000000}.{deadbeef-0000-0000-0000-000000000000}";

let app: RealApp;
let page: Page;
test.beforeAll(async () => {
  app = await launchRealApp({
    port: 9324,
    seedSettings: {
      backend: "native",
      deviceId: BOGUS_ID,
      deviceName: "Sony Audio",
      mode: "exclusive",
      dsdMode: "auto",
      dsdDevices: {},
      vuMeters: true,
    },
  });
  page = app.page;
});
test.afterAll(async () => { await app?.close(); });

test("saved device missing at startup → friendly fallback, no raw id", async () => {
  // Starting the engine (first transport command) resolves the saved device; since
  // the bogus id is absent it falls back to the default and emits the notice.
  await page.waitForTimeout(800);
  // Press Play (the deck key) → engine_send → ensure_started → device resolution →
  // DeviceFallback notice. Clicking the key avoids the Space focus-guard.
  // exact: the deck's Play transport button, not the "Playlists" menu entry (both
  // contain the substring "Play"; Playwright's name match is substring by default).
  const play = page.getByRole("button", { name: "Play", exact: true });
  if (await play.count()) await play.first().click({ force: true });
  else await page.keyboard.press(" ");

  const toast = page.locator(".toast");
  await expect(toast).toBeVisible({ timeout: 10_000 });
  const text = (await toast.textContent()) ?? "";

  // Friendly: names the saved device + where it's playing instead.
  expect(text).toContain("Sony Audio");
  expect(text).toMatch(/playing on/i);
  // Never a raw endpoint id.
  expect(text).not.toContain("{0.0.0");
  expect(text).not.toContain("deadbeef");
  expect(text).not.toContain("endpoint with id");

  await page.screenshot({ path: `${SHOTS}/device-missing-fallback.png` });
});

// Device removed DURING playback, and device returns (hot-plug): these need real
// hardware to unplug (the Walkman) or an IMMNotificationClient simulation and are
// run manually with the muted Senary endpoint. Documented in the skill + report;
// left as a skipped placeholder so the intent is visible in the suite.
test.skip("device removed during playback pauses with a friendly message (manual/hardware)", async () => {
  // 1. Pick the Senary endpoint, mute via lyra-probe, play a short test file.
  // 2. Unplug (or simulate removal). 3. Assert: engine pauses, friendly toast, no
  //    crash, no raw id. 4. Replug → auto-switch back when the saved device returns.
});
