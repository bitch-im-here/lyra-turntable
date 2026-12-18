# Lyra Turntable — Gemini / Antigravity Workspace Guide

Welcome to **Lyra Turntable** (Tauri v2 + Rust audio engine + React 18 TypeScript Feature-Sliced UI).

- **Architecture & Module Map:** [AGENTS.md](./AGENTS.md)
- **Project Rules:**
  - @[Architecture & FSD Rules](.gemini/rules/01-architecture-fsd.md)
  - @[UI, Themes & Window Shell Rules](.gemini/rules/02-ui-and-window-shell.md)
  - @[Audio IPC & Testing Rules](.gemini/rules/03-audio-ipc-and-testing.md)
- **Flows & Features Guide (for onboarding & extending features):** [.gemini/features/README.md](./.gemini/features/README.md)
- **Workspace Skills:** `.gemini/skills/` (discovered automatically via `.agents/skills.json`):
  - `lyra-feature-extend` — step-by-step guide to adding or enhancing features safely
  - `lyra-verify-release` — full test & Windows NSIS release verification workflow
