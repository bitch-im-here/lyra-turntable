# OpenSSF "passing" repo gaps — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the repo-side gaps for the OpenSSF Best Practices "passing" badge: security and contribution policies, two vulnerable Rust dependencies, static analysis in CI, and an accurate CHANGELOG/README.

**Architecture:** Docs at the repo root (SECURITY.md, CONTRIBUTING.md) linked from README; `zip` 2 -> 9 in `lyra-soulseek` with explicit rejection of symlink entries in the slskd unpacker; `serde_json` lockfile bump; a `cargo clippy` step in `release.yml`; CHANGELOG sections rebuilt from tags and `git log`.

**Tech Stack:** Rust 1.100 workspace (Tauri v2 app + crates), `zip` crate, cargo-audit, cargo clippy, GitHub Actions, bash release scripts.

**Spec:** `target/cc-runs/openssf-001/task.md` (run openssf-001), with drafts `target/cc-runs/openssf-001/SECURITY.md` and `CONTRIBUTING.md`.

## Global Constraints

- Work only in worktree `C:\Users\LENOVO\code\turntable-wt\chore-openssf-passing`, branch `chore/openssf-passing`. Never push, tag, release or merge.
- SECURITY.md promises stay exactly **14 days** (first reply) and **60 days** (medium+ fix after public); do not weaken or extend them.
- `zip` >= **9.0.5**; `serde_json` >= **1.0.157**. Keep other lockfile changes to the minimum. No blanket `cargo audit` ignores.
- CI: add `cargo clippy --workspace --locked -- -D warnings` after "Build web UI" and before "Rust tests". Actions stay pinned by SHA; `permissions` unchanged; release triggers unchanged.
- Clippy fixes must not change audio behaviour. Narrow `#[allow(clippy::x, reason = "...")]` only where the fix is wrong.
- Never invent a changelog entry; a release with no user-visible change says so.
- Next version comes from `.github/scripts/plan-release.sh` (tauri.conf.json 1.1.0 < last tag v1.1.5 => **1.1.6**).
- Small commits, UTF-8 safe edits (Edit tool), every real error logged in `docs/FIX-LOG.md`.
- Raw logs go to `target/cc-runs/openssf-001/logs/`.
- Out of scope: UI changes, vitest/npm major upgrades, new features, GitHub settings, code signing, the badge itself.

## Review Focus

1. A slskd zip with a **symlink entry** whose target points outside the install dir (relative `../..` or absolute) — expected: extract fails, nothing is created outside `install_dir`, no symlink is created anywhere.
2. A zip with a symlink entry **followed by a file entry routed through it** (`link/payload.exe`) — expected: extract fails before writing; nothing lands outside.
3. The real pinned asset `slskd-0.26.2-win-x64.zip` must still extract after the change (rejecting symlinks must not break enable) — expected: it has no symlink entries (checked once, read-only, in a fresh temp dir).
4. `release-notes.sh 1.1.6` must print the new CHANGELOG section (heading parsed by `$2 == version`, so `## 1.1.6` or `## 1.1.6 — …` both match; `## v1.1.6` does not).
5. CI runs clippy with the runner's stable Rust, which may be newer than local 1.100 — expected: local run is green; the risk is recorded in the report, not hidden.

---

### Task 1: cargo-audit baseline

**Files:** none in git; logs only.

- [ ] **Step 1:** Ensure `cargo audit --version` works (install with `cargo install cargo-audit --locked` if missing).
- [ ] **Step 2:** Run `cargo audit` and save to `target/cc-runs/openssf-001/logs/audit-before.log` (and `cargo audit --json` to `audit-before.json`). Expected: advisories for `zip` 2.6.1 (RUSTSEC-2026-0548, -0545, -0368, -0369, -0367, -0429) and `serde_json` 1.0.154 (RUSTSEC-2026-0650, -0659, -0649), plus unfixed ones.
- [ ] **Step 3:** For each advisory with no fixed version (chrono, paste, proc-macro-error, zbus_names, zvariant, zvariant_derive), run `cargo tree -i <crate> --target x86_64-pc-windows-msvc -e normal,build` and record whether it reaches the Windows build (and through which parent). Save to `logs/unfixed-advisories-tree.log`.

### Task 2: `zip` 2 -> 9 with symlink entries rejected

**Files:**
- Modify: `crates/lyra-soulseek/Cargo.toml:24`
- Modify: `crates/lyra-soulseek/src/install.rs` (`extract`, tests module)
- Modify: `Cargo.lock` (zip and only what it pulls in)

**Interfaces:**
- Produces: `pub fn extract(zip_path: &Path, install_dir: &Path) -> Result<PathBuf>` — unchanged signature; now returns `Err(Error::Io("zip entry <name> is a symbolic link"))` for any symlink entry, before writing that entry.

- [ ] **Step 1: Write the failing tests** in `install.rs` tests (zip 2.6.1 still in place):
  - `extract_rejects_symlink_entry_pointing_outside`: zip with `add_symlink("evil-link", "../../outside-target", opts)` and a normal `slskd.exe`; assert `extract(..)` is `Err`; assert `install/slskd-<ver>/evil-link` has no `symlink_metadata`; assert `dir/outside-target` does not exist.
  - `extract_rejects_absolute_symlink_target`: symlink entry whose target is the absolute path of a sibling `outside` dir; assert `Err`, `outside` stays empty, no link created.
  - `extract_symlink_then_file_through_it_writes_nothing_outside`: entries `sub` (symlink -> absolute `outside` dir) then `sub/payload.exe`; assert `Err`; assert `outside/payload.exe` does not exist and `outside` is empty.
  - Keep `extract_rejects_zip_slip` unchanged in intent.
- [ ] **Step 2:** `cargo test -p lyra-soulseek --locked install::` — expect the three new tests to FAIL (today a symlink entry is written as a plain file and extract returns `Ok`). Save output to `logs/zip-tdd-red.log`.
- [ ] **Step 3:** In `extract`, after the `enclosed_name` / `is_within` guards and before `is_dir`, return `Err(Error::Io(format!("zip entry {} is a symbolic link", rel.display())))` when `entry.is_symlink()`.
- [ ] **Step 4:** Same test command — PASS. Save `logs/zip-tdd-green-v2.log`.
- [ ] **Step 5:** Bump to `zip = { version = "9.0.5", default-features = false, features = ["deflate"] }`; run `cargo update -p zip` only; adapt the test helpers to the 9.x writer API (e.g. `zip::write::SimpleFileOptions`). Diff `Cargo.lock` and confirm only zip and its own new deps changed.
- [ ] **Step 6:** `cargo test -p lyra-soulseek --locked` — all PASS. Save `logs/zip-tests-v9.log`.
- [ ] **Step 7 (Review Focus 3):** In a new empty temp dir, download the pinned asset from `download_url()`, check SHA-256 = `WIN_X64_SHA256`, list entries and confirm none is a symlink (unix mode `0o120000` in external attributes) and `slskd.exe` is present; run `extract` on it via an `#[ignore]`d test or a throwaway check; delete the temp dir. Save `logs/slskd-real-asset-check.log`.
- [ ] **Step 8: Commit** `fix(soulseek): upgrade zip to 9.x and reject symlink entries in the slskd unpacker`.

### Task 3: `serde_json` >= 1.0.157

**Files:** Modify: `Cargo.lock`

- [ ] **Step 1:** `cargo update -p serde_json` (expect >= 1.0.157); diff `Cargo.lock`, revert any unrelated drift.
- [ ] **Step 2:** `cargo test -p lyra-soulseek -p turntable --locked` builds and passes (serde_json users). Save `logs/serde-json-tests.log`.
- [ ] **Step 3:** `cargo audit` — zip and serde_json advisories gone. Save `logs/audit-after.log` / `.json`.
- [ ] **Step 4: Commit** `fix(deps): update serde_json to 1.0.<n> (RUSTSEC-2026-0650, -0659, -0649)`.

### Task 4: clippy clean + CI step

**Files:**
- Modify: whatever files `cargo clippy --workspace --locked -- -D warnings` flags (baseline in `logs/before-clippy.log`)
- Modify: `.github/workflows/release.yml` (new step between "Build web UI" and "Rust tests")

- [ ] **Step 1:** Group baseline warnings by lint and crate (`logs/clippy-baseline-summary.txt`).
- [ ] **Step 2:** Fix them, one commit per crate or lint family. Behaviour-preserving rewrites only; anything in real-time/audio paths (`lyra-output`, `lyra-engine`, `lyra-dsd`, `lyra-decode`, `lyra-eq`, `lyra-crossfeed`) must keep identical arithmetic; where the suggested rewrite would change numeric results or the API, use `#[allow(clippy::<lint>, reason = "...")]` on the smallest item.
- [ ] **Step 3:** `cargo clippy --workspace --locked -- -D warnings` exits 0. Save `logs/after-clippy.log`.
- [ ] **Step 4:** `cargo test --workspace --locked` passes (flake rule: `coalesced_reloads_flush_and_reprime_once` up to 3 attempts). Save `logs/cargo-test.log`.
- [ ] **Step 5:** Add to `release.yml`:
  ```yaml
      - name: Static analysis (clippy)
        run: cargo clippy --workspace --locked -- -D warnings
  ```
  Check: `git diff` shows no change to `on:`, `permissions:` or any `uses:` SHA.
- [ ] **Step 6: Commit** (`chore(clippy): …` per fix group; `ci: run clippy with -D warnings before the Rust tests`).

### Task 5: SECURITY.md, CONTRIBUTING.md, README links

**Files:** Create `SECURITY.md`, `CONTRIBUTING.md`; Modify `README.md`.

- [ ] **Step 1:** Copy the drafts; verify each fact: repo URL (`git remote -v`), log folder `%APPDATA%\com.hoai.turntable\logs\` (identifier in `src-tauri/tauri.conf.json` + applog setup), every command (they must match `package.json` scripts and `release.yml`), Node version in README vs CI (22) vs `engines` of key deps, LICENSE is MIT, the corpus-skip claim.
- [ ] **Step 2:** SECURITY.md: private vulnerability reporting is **disabled** on the repo (`gh api repos/bitch-im-here/lyra-turntable/private-vulnerability-reporting` → `{"enabled":false}`, saved to `logs/pvr-status.json`). Keep the GitHub channel, add a fallback that does not leak details or personal contacts (a public issue that only asks for a private contact), and flag "enable private vulnerability reporting" as the first Next item. 14/60-day promises unchanged.
- [ ] **Step 3:** CONTRIBUTING.md keeps the test policy line ("major new functionality comes with automated tests").
- [ ] **Step 4:** README: link both files (a short "Contributing and security" section near the end, plus a mention under build-from-source).
- [ ] **Step 5: Commit** `docs: add SECURITY.md and CONTRIBUTING.md, link them from the README`.

### Task 6: CHANGELOG 1.1.1–1.1.6 and stale README version text

**Files:** Modify `CHANGELOG.md`, `README.md`.

- [ ] **Step 1:** For each range `v1.1.0..v1.1.1` … `v1.1.4..v1.1.5`, read `git log` and `git diff --stat` (and the diffs where needed) and save to `logs/release-ranges.log`. Dates from tags (local +07:00): 1.1.1 2026-12-18, 1.1.2 2026-12-18, 1.1.3 2026-12-18, 1.1.4 2026-12-19, 1.1.5 2026-12-20.
- [ ] **Step 2:** Fix `## 1.1.1 — unreleased` -> `## 1.1.1 — 2026-12-18`, keep only what is in `v1.1.0..v1.1.1` under it (slsk-polish R70–R73, Ponytail audit fixes, CI auto-release); move the `ui-enhance` block to `## 1.1.2 — 2026-12-18`.
- [ ] **Step 3:** Write `## 1.1.3`, `## 1.1.4`, `## 1.1.5` from their ranges; say plainly when a release had no user-visible change for the installer user.
- [ ] **Step 4:** Add `## 1.1.6` on top (no date, so it never goes stale; the GitHub release carries the date) listing: fixed advisories (zip, serde_json, with IDs), symlink rejection, clippy gate, SECURITY/CONTRIBUTING.
- [ ] **Step 5:** `bash .github/scripts/release-notes.sh 1.1.6 <dummy SHA256SUMS>` prints the 1.1.6 section; save `logs/release-notes-1.1.6.md`. Also `bash .github/scripts/plan-release.sh` -> `version=1.1.6`, save `logs/plan-release.log`.
- [ ] **Step 6:** README: replace "Current version: **1.0.1** …" with a pointer to the latest release + CHANGELOG; fix neighbouring stale items (installer file name `Lyra Turntable_1.0.1_x64-setup.exe`, the bundle output path) after checking them against `release.yml`. Keep Known issues unless the repo proves a fix.
- [ ] **Step 7: Commit** `docs(changelog): add 1.1.2–1.1.6, date 1.1.1; stop the README version going stale`.

### Task 7: FIX-LOG, full verification, review, report

- [ ] **Step 1:** `docs/FIX-LOG.md` entries for each real error found and fixed (vulnerable deps, symlink gap, clippy warnings, stale docs, any tooling failure). Commit.
- [ ] **Step 2:** Full verification, raw logs in `logs/`: `npm ci`, `npx tsc --noEmit`, `npm run test:ui`, `npm run test:ui:smoke`, `npm run build`, `cargo clippy --workspace --locked -- -D warnings`, `cargo test --workspace --locked` (flake up to 3), `cargo audit`.
- [ ] **Step 3:** superpowers:requesting-code-review on the branch diff; fix valid findings.
- [ ] **Step 4:** superpowers:verification-before-completion; then write `target/cc-runs/openssf-001/report.md` (contract + criterion→evidence table + skills invoked).
- [ ] **Step 5:** superpowers:finishing-a-development-branch → "keep the branch as is".
