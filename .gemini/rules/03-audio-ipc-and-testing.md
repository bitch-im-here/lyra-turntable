# Rule 03 — Audio Path Integrity, Tauri IPC & Testing

1. **Never fake audio paths or bypass real Rust IPC:**
   - Every transport, playlist, EQ, Crossfeed, ReplayGain, Signal Path, Quality, Settings, and Soulseek control must wire to real Tauri commands (`src-tauri/src/lib.rs`) and `engine://event`.
   - Bit-perfect integrity is non-negotiable: metering, ReplayGain scans, Quality analysis, and Soulseek sharing must stay read-only on user audio files. Tag writes in ReplayGain require explicit user confirmation.
   - Whenever DSP alters samples (EQ, Crossfeed, digital ReplayGain, shared mode, DSD→PCM), reflect it honestly in the SignalBadge (`Processed · …`) and Signal Path.
2. **Logging & Settings persistence (`docs/APPLOG.md`, `src-tauri/src/settings.rs`):**
   - Use `applog!(level, TAG, id, ...)` with sequential numeric IDs per tag (`APP_*` / `CRT_*`) instead of `eprintln!` in app/crate code; **never log in the RT audio path** (feeder thread, ring buffer, EQ per-frame/sample — use `LYRA_DIAG` there) and **never log secrets** (Soulseek passwords/tokens).
   - In `src/`, never swallow errors with an empty `catch {}`; report them through `uiLog(level, event, detail)` (`src/uiLog.ts` → `uilog::ui_log`).
   - Persist settings via `settings::update` (`SettingsPatch` merge + atomic temp-file write + rename) rather than overwriting the full settings struct blindly across concurrent writers.
   - DSD DoP mode requires a passed `Test DoP` with `dop_restore` crash-safe volume recovery.
3. **Required verification before finishing changes:**
   - Frontend: `npx tsc --noEmit`, `npm run build`, `npm run test:ui`, `npm run test:ui:smoke`.
   - Layout/E2E: `npx playwright test --config tests/ui/e2e/playwright.config.ts` (run outside restricted localhost sandbox on Windows).
   - Backend: `cargo test --workspace` (under VS BuildTools `vcvars64.bat` on Windows — must keep `src-tauri/tests/applog_ids.rs` passing).
