# Rule 01 — Architecture & Feature-Sliced Design (FSD)

1. **Strict top-down frontend imports (`src/`):**
   - Dependency direction: `app -> features -> entities -> shared`.
   - Lower layers must **never** import from higher layers.
   - Always import a feature or entity through its public barrel `index.ts`; never reach into internal files/hooks of another feature.
   - Lift shared domain contracts/state into `src/entities/playback/` and reusable primitives/i18n/Tauri wrappers into `src/shared/`.
2. **Co-located domain CSS:**
   - Global tokens and base frame live in `src/app/styles/{tokens,base,index}.css`.
   - Shared DS primitives live in `src/shared/ui/ds.css`.
   - Feature styles are co-located (`src/features/<name>/<name>.css`) and imported in `src/app/styles/index.css`.
3. **Modular Rust layout (`src-tauri/src/` & `crates/`):**
   - Pure audio decoding, DSP, engine state, and SQLite stores belong in `crates/lyra-*`.
   - `src-tauri/src/` is the thin Tauri IPC/lifecycle/OS shell (`engine/`, `soulseek/`, `paths.rs`, `foobar.rs`, `window_aspect.rs`, and domain command modules).
   - Isolate Windows profile overrides through `crate::paths::config_dir` (honoring `LYRA_CONFIG_DIR`).
4. **Module size discipline:**
   - Keep TypeScript/React modules `<= 250-300` lines and Rust files `<= 400-500` lines where practical.
   - Split cohesive sub-responsibilities only when a file grows overly large; never introduce single-line pass-through wrappers.
