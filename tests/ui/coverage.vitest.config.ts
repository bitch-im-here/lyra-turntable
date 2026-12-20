// Statement coverage of the shipped UI TypeScript in src/ (OpenSSF silver criterion
// test_statement_coverage80, run silver-ui-001).
//
// Runs BOTH device-free Vitest suites as projects so the number reflects every
// automatic UI test: the component layer (tests/ui/component) and the app smoke
// harness (tests/parity/ui). No audio device, network or real app is needed.
//
// Run from the repo root:  npm run test:ui:coverage
// Reports: target/coverage/ui (text summary on stdout, coverage-summary.json,
// coverage-final.json, html, lcov).
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { extends: "./tests/ui/component/vitest.config.ts", test: { name: "component", root: "." } },
      { extends: "./tests/parity/ui/vitest.config.ts", test: { name: "smoke", root: "." } },
    ],
    coverage: {
      provider: "v8",
      // Every shipped TS/TSX file in src/, including files no test imports
      // (they show up at 0% instead of silently disappearing).
      include: ["src/**/*.{ts,tsx}"],
      // Only type-only declaration files are excluded (no runtime code):
      //   src/vite-env.d.ts - `/// <reference types="vite/client" />`
      exclude: ["src/**/*.d.ts"],
      reporter: ["text", "text-summary", "json-summary", "json", "html", "lcov"],
      reportsDirectory: "target/coverage/ui",
    },
  },
});
