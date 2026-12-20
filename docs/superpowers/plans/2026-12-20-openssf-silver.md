# OpenSSF Silver (technical part) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Signed (attested) releases, ≥80% Rust statement coverage measured honestly, a measured
answer on repeatable builds, and two small security fixes — on branch `chore/openssf-silver`.

**Architecture:** CI-only changes for signing and auditing (`.github/`), new unit tests next to the
code they test (no production behaviour change; small seam refactors only outside the real-time
audio path), and an evidence-driven reproducibility study (two clean builds, PE/NSIS diff).

**Tech Stack:** GitHub Actions (`actions/attest` v4.2.2, Sigstore keyless), Rust 1.100 /
cargo-llvm-cov 0.9.4, Tauri 2 + NSIS, Node 22 (`node:test`).

**Spec:** `target/cc-runs/silver-001/task.md` (task silver-001), plus `CLAUDE.md`.

## Global Constraints

- Work only in this worktree on `chore/openssf-silver`. Never touch `package.json`, `package-lock.json`,
  `tests/ui`, the `chore-vitest-5` worktree or `OneDrive\Desktop\learning_code\lyra_dev`.
- Never push, tag, merge, release, play audio aloud, or install over `%LOCALAPPDATA%\Lyra Turntable`.
- Actions pinned by full commit SHA with the version in a comment. Workflow default `permissions: contents: read`.
- `id-token: write` + `attestations: write` only on the job that signs; pull request runs never sign;
  if signing fails nothing is published.
- No audio behaviour change. Bit-perfect / parity tests keep passing.
- Coverage: one number for all shipped Rust code (`src-tauri` + `crates/*`), nothing excluded to reach 80%;
  dev tools (`tools/*`) listed separately with both numbers. No coverage gate in CI (propose only).
- A bug found by a new test: fix if small and clearly a bug (test + `docs/FIX-LOG.md` entry), else list it.
- Every tooling error / wrong assumption fixed gets a FIX-LOG entry, committed with the fix.
- Commit per crate for coverage work. UTF-8 safe edits only (Edit tool / node), never `Set-Content`.
- Keep ≥50 GB free on C:. Evidence and raw logs under `target/cc-runs/silver-001/`.

## Review Focus

1. A release run where the attest step fails or is skipped must not reach `gh release create`
   (step order + no `continue-on-error`; checked by reading the workflow and actionlint).
2. A pull request run (including from a fork) must not get `id-token: write` — the signing job's `if:`
   excludes `pull_request` and the build job keeps read-only permissions.
3. The attested subject must be the exact bytes uploaded — same path, after `sha256sum --check`, and a
   `gh attestation verify` of that path runs before publishing.
4. New tests must not depend on the developer's machine (music corpus, audio devices, network,
   `%APPDATA%`): use temp dirs and fakes so they pass on the CI runner too.
5. `p2_render.mjs` manifest lookup with no `golden-*.json` present must fail with a clear message, not
   `path.join(dir, undefined)`.

---

### Task 1: Attest the released installer (Part 1)

**Files:**
- Modify: `.github/workflows/release.yml` (job `release`: permissions + attest + verify steps before Publish)
- Modify: `.github/scripts/release-notes.sh` (verification + "not Authenticode" text)
- Modify: `README.md` (Download section)

**Interfaces:** Produces the published asset `out/Lyra-Turntable-$VERSION-x64-setup.exe` with a Sigstore
build-provenance attestation in the repo's attestation store.

- [ ] **Step 1:** In job `release`, set `permissions: { contents: write, id-token: write, attestations: write }`.
  After "Verify checksum", add step `id: attest` using
  `actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2` with
  `subject-path: out/Lyra-Turntable-${{ needs.plan.outputs.version }}-x64-setup.exe`, then a step that runs
  `gh attestation verify "out/Lyra-Turntable-$VERSION-x64-setup.exe" -R "$GH_REPO"`. No `continue-on-error`.
  Build job unchanged (read-only, runs on PRs, never signs).
- [ ] **Step 2:** `release-notes.sh`: add a "Verify" item with
  `gh attestation verify <file> -R $GITHUB_REPOSITORY` (default `bitch-im-here/lyra-turntable` when unset) and the
  sentence that this is a GitHub/Sigstore build attestation, **not** Windows Authenticode code signing, so
  SmartScreen can still warn.
- [ ] **Step 3:** Run `bash .github/scripts/release-notes.sh 1.1.7 <tmp SHA256SUMS>` locally; expected output
  contains `gh attestation verify Lyra-Turntable-1.1.7-x64-setup.exe -R bitch-im-here/lyra-turntable` and
  `not Windows Authenticode`.
- [ ] **Step 4:** README Download: verification command, the Authenticode/SmartScreen statement, and
  "from version 1.1.7" (report notes this becomes 1.1.8 if the Vitest branch releases first).
- [ ] **Step 5:** actionlint clean (Task 2 installs it). Commit `ci(release): attest the published installer (Sigstore)`.

### Task 2: Weekly dependency audit workflow + actionlint (Part 4b)

**Files:**
- Create: `.github/workflows/audit.yml`

- [ ] **Step 1:** Install actionlint (release binary from `rhysd/actionlint` via `gh release download`, checksum
  verified, into its own folder under `target/tools/`).
- [ ] **Step 2:** `audit.yml`: `on: schedule (weekly cron) + workflow_dispatch`; top-level `permissions: contents: read`;
  job `cargo-audit` (ubuntu, checkout pinned, `cargo install cargo-audit --locked --version 0.23.0`, `cargo audit`);
  job `npm-audit` (checkout + `actions/setup-node` pinned as in release.yml, `npm audit --omit=dev`). No
  `workflow_run`/`needs` link to release.yml, so it can never block a release. `persist-credentials: false`.
- [ ] **Step 3:** Run `actionlint` on both workflows → 0 findings; run `cargo audit` and `npm audit --omit=dev`
  locally, save logs. Commit `ci: weekly cargo/npm audit workflow`.

### Task 3: Fix CodeQL js/shell-command-injection-from-environment in p2_render.mjs (Part 4a)

**Files:**
- Create: `tests/parity/manifest-lookup.mjs` (export `newestManifest(dir: string): string`)
- Create: `tests/parity/manifest-lookup.test.mjs` (`node --test`)
- Modify: `tests/parity/p2_render.mjs:58-63` (use the module; `os.availableParallelism()` instead of `cmd /c echo %NUMBER_OF_PROCESSORS%` at :195)

- [ ] **Step 1:** Tests: newest `golden-*.json` by name wins; non-matching files ignored; a directory name with
  spaces and `&` works; empty dir throws `/no golden-\*\.json manifest/`.
- [ ] **Step 2:** Run `node --test tests/parity/manifest-lookup.test.mjs` → FAIL (module missing).
- [ ] **Step 3:** Implement with `readdirSync` + regex filter + sort (no child process, no shell).
- [ ] **Step 4:** Tests pass; `node --check tests/parity/p2_render.mjs`; grep shows no `execFileSync("cmd"`.
- [ ] **Step 5:** FIX-LOG entry; commit `fix(parity): list manifests without a shell (CodeQL js/shell-command-injection-from-environment)`.

### Task 4: Coverage baseline (Part 2.1)

**Files:**
- Create: `tools/coverage/summarize.mjs` (lcov → per-crate / per-file table, shipped vs dev-tools, with and
  without inline `#[cfg(test)]` modules)
- Output: `target/cc-runs/silver-001/coverage/baseline/{coverage.json,lcov.info,summary.txt,table.md}`

- [ ] **Step 1:** `cargo llvm-cov --workspace --locked --no-report --no-fail-fast`, then `report --json`, `--lcov`,
  `--summary-only`.
- [ ] **Step 2:** `summarize.mjs <lcov> <out.md>`: groups `src-tauri/**` and `crates/<name>/**` as **shipped**,
  `tools/<name>/**` as **dev**; drops files under `*/tests/*`, `*/examples/*`, `*/benches/*`; computes line
  coverage both raw (llvm-cov standard) and **production-only** (lines inside `#[cfg(test)] mod … { }` blocks removed).
- [x] **Step 3:** Append to this plan the per-crate coverage tasks (Tasks 5, 7–15), ordered by
  *user impact × uncovered lines* (library/playlists, decode, dsd, engine queue/transport, soulseek install/client,
  src-tauri commands first; Windows UI / COM last).

### Coverage task list (appended after the baseline, Task 4)

Baseline (`target/cc-runs/silver-001/coverage/baseline/table.md`): shipped **tool 70.43% / prod 60.79%**
(6,773 / 11,141 production lines, 4,368 missed). 80% prod needs ≥ 8,913 covered (+2,140). Every task follows
`.superpowers/sdd/2026-12-20-openssf-silver/coverage-rules.md` (copied into each brief by the controller).
Order = user impact × uncovered lines. Numbers below are baseline prod missed lines.

### Task 5: lyra-engine coverage
Files: `source.rs` (244 missed: resolve plain/cue/DSD, delivery choice, track info), `sink.rs` (106: offline sink),
`worker.rs` (87), `control.rs` (59), `engine.rs` (15), `config.rs` (3). Seams that exist: `RealSource`
(`real_source`), `offline_sink_factory`, `Engine::with_factories`, mocks in `src/tests.rs`. Synthetic WAV/FLAC/DSF
files written to a temp dir. `probe_caps` must not open a real device in tests (check how the offline path avoids it;
if it cannot, leave those lines uncovered). Target: crate prod ≥ 85%.

### Task 7: lyra-output coverage (no real-time path edits)
Files: `diag.rs` (131), `handle.rs` (39), `asio_mock.rs` (29), `mock.rs`, `ring.rs`, `tap.rs`, `stats.rs`, `types.rs`,
`mmcss.rs`; in `wasapi_backend.rs` only pure helpers (format/conversion/error mapping) — COM and device code stays
uncovered and is listed. Target: everything outside `wasapi_backend.rs` ≥ 85%.

### Task 8: lyra-soulseek coverage
Files: `supervisor.rs` (101), `credentials.rs` (61: `MemoryCredentialStore` and pure parts only; the Windows
Credential Manager store must not be written), `install.rs` (48), `client.rs` (25, loopback fake HTTP server in the
test), `error.rs` (16), plus small gaps. Target: crate prod ≥ 85%.

### Task 9: lyra-library coverage
Files: `albums.rs` (78), `playlists.rs` (55), `cue.rs` (43), `replaygain.rs` (19), `cache.rs` (18), `artwork.rs`,
`tags.rs`. Parsers and the SQLite store with temp DBs; file-safety rule (user audio files byte-identical) kept.
Target: crate prod ≥ 92%.

### Task 10: lyra-decode + lyra-dsd coverage (one commit per crate)
lyra-decode `backend.rs` (80), `flac_sanitize.rs`, `target.rs`, `lib.rs`; lyra-dsd `topcm.rs` (21), `dsf.rs` (19),
`dff.rs` (18), `convert.rs`, `util.rs`, `decoder.rs`. Malformed headers, truncated files, seek edges.
Target: each crate prod ≥ 90%.

### Task 11: lyra-analysis + lyra-eq + lyra-core + lyra-crossfeed coverage (one commit per crate)
lyra-analysis `lib.rs` (41), `cache.rs` (17), small gaps; lyra-eq (39); lyra-core (15); lyra-crossfeed (10).
Target: each crate prod ≥ 92%.

### Task 12: src-tauri seam + settings/library/albums/replaygain/quality/eq/crossfeed command tests
Seam (own commit, no behaviour change): `paths::config_dir` and the commands of these modules become generic over
`R: tauri::Runtime` (`AppHandle<R>`), `config_dir` first checks an optional managed `ConfigDirOverride(PathBuf)` state
(tests only manage it; production never does, so it falls through to `LYRA_CONFIG_DIR` / `app_config_dir()` exactly
as before). `[dev-dependencies] tauri = { version = "2", features = ["test"] }`. Tests build
`tauri::test::mock_builder().build(tauri::test::mock_context(tauri::test::noop_assets()))`, manage the override with a
temp dir plus the module's state, and call the real command functions. Files: `library.rs` (192), `replaygain.rs`
(181), `quality.rs` (109), `albums.rs` (64), `settings.rs` (59), `eq.rs` (17), `crossfeed.rs` (21), `paths.rs`,
`audio_files.rs`, `dop_restore.rs` (16), `uilog.rs`, `logging.rs`. `generate_handler!` in `lib.rs` must still compile
for the Wry runtime; `cargo build -p turntable --release` must succeed. Target: these files prod ≥ 75%.

### Task 13: src-tauri engine commands + events + devices + DSD test
`engine/mod.rs` (216), `engine/events.rs` (141), `engine/devices.rs` (37), `dsd_test.rs` (18), `window_aspect.rs`
(52, pure geometry), `devicewatch.rs` (pure parts). Engine started on an offline/mock output (no device). Same seam style as Task 12. Target: these files prod ≥ 65%.

### Task 14: src-tauri Soulseek commands with a fake slskd
`soulseek/mod.rs` (447), `soulseek/pollers.rs` (144), `soulseek/models.rs` (61). A loopback fake slskd HTTP server in
the test (std `TcpListener`), `MemoryCredentialStore`; never spawn real slskd, never download. Target: these files
prod ≥ 65%.

### Task 15: src-tauri foobar2000 backend with a fake Beefweb + remaining gaps
`foobar.rs` (180) against a loopback fake Beefweb; never start foobar2000. Then re-measure the workspace and close
the remaining gap to 80% wherever it is cheapest, or stop and report what blocks it.

### Task 6: Repeatable build study (Part 3)

**Files:**
- Create: `tools/repro/build-clean.sh` (clean build + hashes). Done: PE fields were diffed with LLVM's own
  `llvm-readobj` and `cmp -l` instead of a new `pe-diff.mjs` (no new tool needed).
- Output: `target/cc-runs/silver-001/repro/…`, doc `docs/benchmarks/2026-12-20-repeatable-build.md`

- [ ] **Step 1:** Build A: `npx tauri build --ci -- --locked` with `CARGO_TARGET_DIR=<repro>\a`; copy `lyra.exe` +
  NSIS installer + hashes. Build B: same at `<repro>\b` (both from clean). Also B′ at the same path as A after
  deleting it, to separate path effects from time effects.
- [ ] **Step 2:** Diff: SHA-256, `pe-diff.mjs` (COFF TimeDateStamp, optional-header CheckSum, debug directory
  entries: CodeView GUID/age/PDB path, POGO, repro), first differing offsets; for NSIS, unpack header data with
  7-Zip if available, else byte-region diff.
- [ ] **Step 3:** Try fixes one at a time (`/Brepro` via `src-tauri/build.rs` `cargo:rustc-link-arg-bins`,
  `--remap-path-prefix`, `SOURCE_DATE_EPOCH`, NSIS file times). Keep a fix only if a rebuild pair proves it and the
  app behaviour is unchanged (`cargo test -p turntable`); record everything in the benchmark doc.
- [ ] **Step 4:** Commit kept fixes + doc + FIX-LOG entries.

### Task 16: Verify and finish

- [ ] `cargo clippy --workspace --locked -- -D warnings`, `cargo test --workspace --locked`, final coverage run,
  `cargo audit`, actionlint — logs in `target/cc-runs/silver-001/logs/`.
- [ ] CHANGELOG `## 1.1.7` section (note Vitest may take 1.1.7). Code review (requesting-code-review).
- [ ] `target/cc-runs/silver-001/report.md` per the report contract, including the proposed CI coverage gate.
