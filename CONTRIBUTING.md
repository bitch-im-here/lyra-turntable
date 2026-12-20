# Contributing to Lyra Turntable

Thanks for helping. Bug reports, ideas and pull requests are welcome, in English.

Please follow our [Code of Conduct](CODE_OF_CONDUCT.md). For how decisions are made and who
maintains the project, see [GOVERNANCE.md](GOVERNANCE.md). For project direction, design and
security expectations, see [docs/ROADMAP.md](docs/ROADMAP.md),
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and
[docs/SECURITY-DESIGN.md](docs/SECURITY-DESIGN.md).

## Report a bug or suggest a feature

Search the [existing issues](https://github.com/bitch-im-here/lyra-turntable/issues) first,
then open a new one. For a bug, include:

- the Lyra version and Windows version
- the output device and the file format (for example, FLAC 24/96)
- the steps to reproduce, what you expected, and what happened
- the relevant log lines from `%APPDATA%\com.hoai.turntable\logs\`, with personal paths removed

Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Set up and test

See **Installation** in the [README](README.md) for the build tools. Use Node 22.22.2 or newer
(or 24.15+; CI runs Node 22). Then run the same checks CI runs:

```sh
npm ci
npx tsc --noEmit
npm run test:ui
npm run test:ui:smoke
npm run build
cargo clippy --workspace --locked -- -D warnings
cargo test --workspace --locked
```

Tests that need the maintainer's music corpus skip themselves when it is absent.
The Rust test `coalesced_reloads_flush_and_reprime_once` is timing-sensitive and can
fail by chance; if it is the only failure, run it again before reporting it.

## Coding standards

**Rust**

- Format Rust code with `cargo fmt --all` before you commit (default `rustfmt` style; there is no
  `rustfmt.toml`). CI runs `cargo fmt --all -- --check` and fails on unformatted code.
- Keep code warning-free under `cargo clippy --workspace --all-targets --locked -- -D warnings`.
- Keep pure audio, DSP, decoding and database logic in `crates/lyra-*`, and keep `src-tauri/src/`
  as the thin Tauri IPC shell (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)).
- Follow [docs/APPLOG.md](docs/APPLOG.md) for logging: use `applog!` with sequential numeric IDs,
  never log in the real-time audio path, and never log secrets.

**TypeScript and React**

- Code under `src/` compiles with TypeScript `"strict": true` ([tsconfig.json](tsconfig.json)).
- Follow the Feature-Sliced Design import rules and module-size guidelines in
  [AGENTS.md](AGENTS.md) (`app -> features -> entities -> shared`, import features and entities
  through their `index.ts` barrel).
- Report caught errors through `uiLog` (`src/uiLog.ts`) instead of silently ignoring them.
- Keep edits UTF-8 safe.

**What CI checks automatically**

- CI ([`.github/workflows/release.yml`](.github/workflows/release.yml)) runs
  `npx tsc --noEmit` (covering `src/` only) and
  `cargo clippy --workspace --all-targets --locked -- -D warnings` (all targets, including tests).
- CI also runs `cargo fmt --all -- --check`. It does **not** run ESLint, Prettier or a check for `Signed-off-by` lines.

## Pull requests

1. For a large change, open an issue first so we can agree on the approach.
2. Branch from `main` and keep each pull request to one topic.
3. **Add automated tests for major new functionality.** A bug fix should include a test
   that fails without the fix.
4. Make sure every command above passes, with no new warnings.
5. Update the README and `CHANGELOG.md` when users will notice the change.
6. Sign off your commits (see below).

Two rules apply to all code:

- Never modify a user's audio files unless the user has explicitly agreed.
- Playback stays bit-perfect when no DSP is enabled.

## Sign your work (DCO)

We use the [Developer Certificate of Origin (DCO) 1.1](https://developercertificate.org/).
By adding a `Signed-off-by` line to a commit message, you certify that you wrote the change or
otherwise have the right to submit it under the project's license (MIT), and that you understand
your contribution is public.

Add the sign-off automatically with `git commit -s`:

```sh
git commit -s -m "Short description of the change"
```

Use your real name (or the name you contribute under consistently) and email address matching your
commit author. CI does **not** enforce DCO sign-off automatically; it is reviewed by hand.

## License

By contributing, you agree that your contribution is released under the [MIT License](LICENSE).
