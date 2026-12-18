---
name: lyra-feature-extend
description: >-
  Guide and checklist for adding or extending UI features, bottom-dock panels,
  deck skins, or Tauri/Rust commands in Lyra Turntable while preserving FSD
  boundaries, bit-perfect invariants, and test contracts.
---

# Extending Lyra Turntable Features

Use this runbook whenever adding a new panel, control, backend setting, or engine command to Lyra.

## Before Editing

1. Read [AGENTS.md](../../../AGENTS.md) and [.gemini/features/README.md](../../features/README.md) plus the matching `.gemini/features/<topic>.md` doc.
2. Confirm layer ownership:
   - Shared UI / CSS primitives / Tauri wrappers / i18n: `src/shared/`
   - Playback/queue/engine types and hooks: `src/entities/playback/`
   - Domain panels & co-located styles: `src/features/<feature>/` (exported cleanly via `index.ts`)
   - Window shell & app wiring: `src/app/`
   - Tauri IPC commands: `src-tauri/src/<module>/` registered in `src-tauri/src/lib.rs`
   - Pure audio/SQLite/DSP logic: `crates/lyra-*`

## Implementation Checklist

1. **Maintain FSD direction (`app -> features -> entities -> shared`):** never import from a sibling feature directly without going through `index.ts` or lifting shared contracts to `entities/` / `shared/`.
2. **Scoped SVGs & themes:** if adding SVG `<defs>` inside any deck or reusable meter, prefix every gradient/clip ID with React `useId()`; style via CSS variables from `src/app/styles/tokens.css` so both Light and Dark Walnut work seamlessly.
3. **Honest signal reporting:** if a feature modifies audio samples, reflect it in the Signal Path and deck `Badge` (`Processed · …`); never mutate user audio files silently.
4. **Mocks & tests:**
   - Mirror new Tauri commands in `tests/ui/e2e/install-mocks.ts` and component test mocks (`tests/ui/component/*.test.tsx`).
   - If adding a bottom-dock panel, add its entry to `src/features/feature-dock/features.ts` and verify `tests/ui/e2e/panels-menu.spec.ts` + `proportional.spec.ts` (collapse/dock clearance + footer visibility).
5. **Verification:** activate `lyra-verify-release` before reporting work complete.
