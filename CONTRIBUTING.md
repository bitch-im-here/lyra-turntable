# Contributing to Lyra Turntable

Thanks for helping. Bug reports, ideas and pull requests are welcome, in English.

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

## Pull requests

1. For a large change, open an issue first so we can agree on the approach.
2. Branch from `main` and keep each pull request to one topic.
3. **Add automated tests for major new functionality.** A bug fix should include a test
   that fails without the fix.
4. Make sure every command above passes, with no new warnings.
5. Update the README and `CHANGELOG.md` when users will notice the change.

Two rules apply to all code:

- Never modify a user's audio files unless the user has explicitly agreed.
- Playback stays bit-perfect when no DSP is enabled.

## License

By contributing, you agree that your contribution is released under the [MIT License](LICENSE).
