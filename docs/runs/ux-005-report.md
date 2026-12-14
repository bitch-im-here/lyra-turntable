# ux-005 — device loss / return (Hoai's review-2 of ux-004)

**Status:** partial. Code, unit tests and browser tests are done and green. The real-exe spec
(`tests/ui/real-app/device-loss.spec.ts`) is written but was **skipped**: this laptop has no
VB-Audio CABLE endpoints, and installing the driver needs an admin/UAC prompt (Hoai).
Branch `fix/ux-005-device-loss`. Not pushed.

## Hoai's rules (ROADMAP 2026-12-14) → what Lyra does now

| # | Situation | Behaviour | Where |
|---|---|---|---|
| 1 | Device playing is unplugged | Engine paused. UI shows "Paused" (not "Stopped"). Place kept. Friendly "… was disconnected — playback paused." No error toast. Never moves to the speakers by itself, also when following the Windows default | `devicewatch::Policy` → `deviceLost`; `NativeBackend.markLost`; the engine's own "device lost" error is handled the same way |
| 2 | Play / Next / Prev / row pressed while it is still gone | `engine_start` on the saved settings → `resolve_device` falls back to what is present ("… isn't connected — playing on …"), then continues at the kept place | `NativeBackend.transport` / `play` + `resumePoint` |
| 3 | Chosen device (or new default headphones) plugged in | Switches now, keeps playing and position, also while playing on the speakers after rule 2 | `Policy` → `deviceReturned{resume:false}` → `reopenOutput` |
| 4 | Plugged back while paused because of the unplug | Switches and **resumes** at the kept place | `Policy` → `deviceReturned{resume:true}` |
| — | Device re-opens while the **user** had paused | Stays paused; Play continues at the same place (before, it started playing) | `reopenOutput` |

The Windows default device is never changed. "Playing on …" still comes from the endpoint the
engine actually opened (ux-004).

## Evidence

- Rust policy, fake notifier: `cargo test -p turntable devicewatch` → **23 passed**, plus
  `device_lost_only_counts_while_playing`. Covers
  rules 1–4 in pinned and default-follow modes, both Windows event orders (Gone→DefaultChanged
  and DefaultChanged first), engine-noticed-first, stale arrivals, and user-paused.
- Full workspace: `cargo test --workspace` → **412 passed, 0 failed**
  (`target/cc-runs/ux-005/cargo-test.log`). After the review fixes: `cargo test -p turntable` → 65/65.
- Ultrareview found 4 real bugs in the first version (a paused unplug armed auto-resume; open
  failures shown as "disconnected"; a racy `playing` snapshot cancelled the loss; a stale loss
  overrode a later user pause). All are fixed with regression tests; see FIX-LOG 2026-12-15.
- Browser (mocked IPC): `tests/ui/e2e/device-loss.spec.ts` → **12 passed** (after review 2: paused
  unplug, seek-while-lost, Next on the last track). Checks the exact IPC
  order (`start → setQueue → playAt → seek:42`), the "Paused" kicker, friendly toasts and a
  20-cycle unplug/replug stress run. Mutation check: dropping the "stopped → paused" mapping
  makes 2 tests fail, so the spec catches that bug.
- Full e2e suite → **127 passed** (`target/cc-runs/ux-005/e2e.log`; this run was before the
  review fixes). After the fixes: device-loss 9/9 and every `-g device` e2e test 14/14 (includes
  the stress "change device / mode / EQ while playing").
- Component `npm run test:ui` → 103/103. Smoke `npm run test:ui:smoke` → 24/24.
  `tsc --noEmit` → clean.

## Not verified

- Real exe on VB-CABLE: the spec exists but there are no CABLE endpoints on this laptop. To run it
  on a machine with ≥2 CABLE endpoints:
  `cargo build -p turntable` then
  `npx playwright test --config tests/ui/real-app/playwright.config.ts device-loss`.
- A physical unplug of real headphones or a DAC, including the order in which Windows sends the
  notifications on this hardware. This is a manual check.
- The full release gate (real-app matrix, visual review, exploratory) was not run. There is no UI
  layout change, only state and copy, so no design artifact was needed.

## Next

1. Install VB-CABLE (A+B) or run on Hoai's laptop → run `device-loss.spec.ts`.
2. Manual unplug/replug with real headphones in both modes (chosen device and "Default device").
