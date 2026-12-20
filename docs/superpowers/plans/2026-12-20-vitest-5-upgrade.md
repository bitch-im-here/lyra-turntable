# Vitest 5 upgrade (vitest-001) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring `npm audit` from 6 advisories (3 critical, 3 moderate, all dev-only) to 0 by upgrading `vitest` 2.1.9 → 5.1.2, without changing the shipped UI.

**Architecture:** Vitest 2 ships its own nested `vite@5.4.21` (+ `esbuild@0.21.5`), `vite-node` and `tinypool`; all six advisories live there. Vitest 5 has none of those: `vite` is a peer dependency (the top-level `vite@6.4.6`, outside the advisory range ≤6.4.5, satisfies `^6.4.0`), `vite-node` and `tinypool` are gone. So the fix is one `devDependencies` bump; the top-level `vite`, React and Tauri stay.

**Tech Stack:** npm 11.17, Node 24.19 locally / 22 in CI, Vite 6.4.6, Vitest 5.1.2, jsdom 31, @vitejs/plugin-react 4.7.0, React 18.

**Spec:** `target/cc-runs/vitest-001/task.md`

## Global Constraints

- No `npm audit fix --force`. Lockfile change limited to what the vitest bump needs.
- Do not upgrade React, Tauri, or top-level `vite` (Vitest 5 accepts `vite ^6.4.0`; 6.4.6 has no advisory).
- Never delete, skip or weaken a test. Counts must stay: **221** component tests (`npm run test:ui`), **24** smoke tests (`npm run test:ui:smoke`).
- Node floor: Vitest 5 needs `^22.12.0 || ^24.0.0 || >=26.0.0`; jsdom 31 already needs `^22.22.2 || ^24.15.0 || >=26.0.0` (README/CONTRIBUTING say "22.22.2 or newer (or 24.15+)"; CI `node-version: 22`). The floor does not move → no README/CONTRIBUTING/CI Node edits.
- CHANGELOG `## 1.1.7` (from `plan-release.sh`: `version=1.1.7`). Badge in a separate commit.
- Never push, tag, merge or release. Raw logs in `target/cc-runs/vitest-001/`.

## Migration-guide findings that apply here (v2→3→4→5)

Read: https://v3.vitest.dev/guide/migration, https://v4.vitest.dev/guide/migration, https://vitest.dev/guide/migration.
Checked against the 19 test files (`tests/ui/component/*`, `tests/parity/ui/*`):

| Change | Version | This repo |
|---|---|---|
| `vi.mock`/`vi.hoisted` inside a block throws | 5 | All 28 calls (7 files) are top level → no change |
| `clearMocks` defaults to `true` | 5 | May change call history seen by tests; run both ways (Task 1 step 5) |
| `test.each` titles via pretty-format (`$name` no longer quoted) | 5 | `badge.test.tsx` titles change text; count unchanged |
| Unawaited `resolves`/`rejects` fail | 5 | Not used |
| `.vitest/` artifact dir | 5 | Only for json/junit/html/blob reporters; check `git status` |
| Mocks called with `new` need `function`/`class` | 4 | No mocked constructors |
| `invocationCallOrder` starts at 1 | 4 | `settings-panel.test.tsx:218` compares two values → unaffected |
| `restoreAllMocks`/`mockReset` semantics | 3/4 | Not used; `vi.spyOn(...).mockRestore()` still restores |
| Fake-timer defaults, error equality, 3rd-arg options | 3 | Not used |
| `module` export condition off on Vite 6 | 3 | Possible resolution change; covered by the test run |
| default `exclude` narrowed | 4 | Both configs use explicit `include` → no change |

## Review Focus

1. A package resolved differently under Vite 6 (no `module` condition) → tests import a different build; expect identical pass counts.
2. `clearMocks: true` hides a leaked-call bug → prove the suites also pass with `--clearMocks=false`.
3. The lockfile bump drags unrelated packages → diff the lockfile's package set; only vitest-tree packages may change.
4. Shipped `dist/` changes → before/after sha256 per file must match (top-level vite untouched).
5. Playwright e2e config imports something vitest-related → `--list` must still report 124 tests in 18 files.

---

### Task 1: Upgrade vitest to 5.1.2 (lockfile + any test/config fixes)

**Files:**
- Modify: `package.json` (`"vitest": "^2.1.9"` → `"^5.1.2"`), `package-lock.json`
- Modify only if a run fails for a real API change: `tests/ui/component/vitest.config.ts`, `tests/parity/ui/vitest.config.ts`, the failing test file
- Evidence: `target/cc-runs/vitest-001/after/*`

- [ ] **Step 1:** Baseline already recorded in `target/cc-runs/vitest-001/before/` (npm-audit 6 vulns, tsc 0, 221/221, 24/24, build file list + sha256, playwright list 124/18).
- [ ] **Step 2:** `npm install -D vitest@5.1.2` → `package.json` gets `^5.1.2`.
- [ ] **Step 3:** Lockfile scope check: list packages added/removed/changed in `package-lock.json` (node script over `packages`); every change must be in vitest's own tree (vitest, @vitest/*, its deps, nested vite/esbuild/vite-node/tinypool removed). Unrelated bumps → revert them.
- [ ] **Step 4:** `npm ci`, `npx tsc --noEmit`, `npm run test:ui` (expect 221 passed), `npm run test:ui:smoke` (expect 24 passed). Failures → `systematic-debugging`, fix the config/test for the real API change, FIX-LOG entry.
- [ ] **Step 5:** Re-run both suites with `--clearMocks=false` (Vitest ≤4 semantics) → also 221/24, proving the new default hides nothing.
- [ ] **Step 6:** `npm audit` and `npm audit --omit=dev` → `found 0 vulnerabilities`.
- [ ] **Step 7:** `npm run build`; compare file list, sizes and sha256 with `before/` → expect identical.
- [ ] **Step 8:** `npx playwright test --config tests/ui/e2e/playwright.config.ts --list` → `Total: 124 tests in 18 files`.
- [ ] **Step 9:** `git status` clean apart from intended files (no `.vitest/`, no regenerated `src-tauri/gen/schemas`). Commit `chore(deps): upgrade vitest 2.1.9 -> 5.1.2 (clears 6 dev-only npm advisories)`.

### Task 2: CHANGELOG 1.1.7 + FIX-LOG

**Files:** Modify `CHANGELOG.md` (new `## 1.1.7` on top), `docs/FIX-LOG.md` (entry on top)

- [ ] **Step 1:** `bash .github/scripts/plan-release.sh` (PATH incl. jq) → `changed=true`, `version=1.1.7`.
- [ ] **Step 2:** CHANGELOG `## 1.1.7`: "Test tools only, no change to the app" (true only if Task 1 step 7 showed identical `dist/`), the 6 advisories by GHSA id, vitest 2.1.9 → 5.1.2, nested vite/esbuild/vite-node/tinypool gone, Node floor unchanged.
- [ ] **Step 3:** FIX-LOG entry for the advisories (+ any real error found in Task 1).
- [ ] **Step 4:** Commit `docs: changelog 1.1.7 and fix-log for the vitest 5 upgrade`.

### Task 3: OpenSSF badge (separate commit)

**Files:** Modify `README.md` (below the title block, which is HTML `<p align="center">`)

- [ ] **Step 1:** The title block is HTML, so use `<a href="https://www.bestpractices.dev/projects/18421"><img src="https://www.bestpractices.dev/projects/18421/badge" alt="OpenSSF Best Practices"></a>` in its own centered `<p>` after the tagline paragraph.
- [ ] **Step 2:** Commit `docs(readme): add OpenSSF Best Practices badge`.

### Task 4: Review, verify, report

- [ ] **Step 1:** `requesting-code-review` on the branch diff; fix what is real.
- [ ] **Step 2:** `verification-before-completion`: re-run the full Verify list on the final commit, logs in `after/`.
- [ ] **Step 3:** Write `target/cc-runs/vitest-001/report.md` (report contract). Keep the branch; no push.
