// fix-ux-001 — Playwright config for the REAL-APP user-behaviour suite. Unlike the
// browser e2e (tests/ui/e2e), these specs do NOT use Playwright's own browser or a
// webServer: each spec launches the built Tauri exe itself (see launch.ts) and
// connects over CDP. So there is no `use.browserName` / `webServer` here.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // Launching the real window + connecting over CDP is slower than a page.goto.
  timeout: 120_000,
  reporter: [
    ["list"],
    ["html", { outputFolder: "../../../target/ui/real-app-report", open: "never" }],
  ],
  outputDir: "../../../target/ui/real-app-artifacts",
});
