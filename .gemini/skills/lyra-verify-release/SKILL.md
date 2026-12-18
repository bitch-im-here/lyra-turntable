---
name: lyra-verify-release
description: >-
  Run the full verification pipeline (TypeScript, Vite build, Vitest unit/smoke
  suites, Playwright E2E layout/accessibility audits, Cargo workspace tests, and
  optional NSIS Windows installer build) for Lyra Turntable.
---

# Verifying & Releasing Lyra Turntable

Use this workflow after code changes to verify correctness across frontend, layout, and Rust audio crates, or when building the Windows installer.

## Verification Steps (Windows / PowerShell)

1. **Frontend typecheck, build, and Vitest suites:**
   ```powershell
   npx tsc --noEmit
   npm run build
   npm run test:ui
   npm run test:ui:smoke
   ```
2. **Playwright E2E, accessibility (`axe-core`), and proportional layout audits**
   *(requires local Vite server binding; run outside restricted network sandbox)*:
   ```powershell
   npx playwright test --config tests/ui/e2e/playwright.config.ts
   ```
   Verify `controls.spec.ts`, `heuristic-audit.spec.ts`, `responsive.spec.ts`, `panels-menu.spec.ts`, `proportional.spec.ts`, `eq-screens.spec.ts`, and `stress.spec.ts` all pass.
3. **Rust workspace unit tests** *(initialize VS 2022 BuildTools environment so `link.exe` is on `PATH`)*:
   ```powershell
   cmd /c 'call "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" && cargo test --workspace'
   ```
4. **Refresh visual docs (when UI visuals change):**
   - Run screenshot-generating Playwright specs (`panels-menu.spec.ts`, `eq-screens.spec.ts`, `responsive.spec.ts`, `contact-shots.spec.ts`).
   - Rebuild contact sheet: `node tools/contact-sheet.mjs docs/benchmarks/img/ux-005`.
   - Inspect screenshots directly to confirm no clipping, overlap, or theme mismatches.
5. **Build Windows NSIS installer (when requested):**
   ```powershell
   cmd /c 'call "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" && npx tauri build --bundles nsis'
   ```
   Output installer lands at `target/release/bundle/nsis/Lyra Turntable_<version>_x64-setup.exe`.
