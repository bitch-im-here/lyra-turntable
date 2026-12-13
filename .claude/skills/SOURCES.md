# External skills — sources, pins, and safety review (fix-ux-001, 2026-12-13)

Each external skill was READ in full and checked before install: no network calls to unknown
hosts, no credential access, no writes outside the repo/target, no deletes. Commits are pinned.

| Skill | Source | Commit | Licence | Safety check | Status |
|---|---|---|---|---|---|
| `webapp-testing` | github.com/anthropics/skills — `skills/webapp-testing` | `c82f95bc9d46711013adb11f692bcd915f559ce0` | Apache-2.0 (`LICENSE.txt` kept) | Read SKILL.md + `scripts/with_server.py` + 3 examples. `with_server.py` only starts LOCAL servers, polls localhost ports, runs a command, cleans up its own processes. Examples are small Playwright snippets. No unknown-host network, no credentials, no outside writes, no deletes. | **Installed** (SKILL.md, LICENSE.txt, examples/, scripts/) |
| `exploratory-test` | github.com/tobihagemann/turbo — `claude/skills/exploratory-test` | `e5c890951d599f50b6d8c28325883295aba2f98d` | repo LICENSE (MIT) at the pinned commit | Single SKILL.md, instructions only — no scripts, no network, no file ops. It references sibling turbo skills (`/user-experience`, `/test-run-rules`, `/create-test-plan`, `/agent-browser`) that are NOT part of this project. | **Installed as a condensed reference** keeping the reusable escalating-level + UX-lens + report format; the turbo-specific plumbing was dropped because those sibling skills do not exist here. `lyra-user-test` is the entry point. |
| `qa-agent-claude` | github.com/PramodDutta/qaskills — `seed-skills/qa-agent-claude` | `880116f8d846643248643dd2828b4bc26ceaeb7b` | MIT (declared in SKILL frontmatter) | Single SKILL.md, instructions only. Strong guardrails (no destructive/financial actions on prod, don't bypass auth/CAPTCHA, escalate real bugs, never weaken a test to green). No scripts, no network, no file ops. | **Installed** |
| `test-and-break` | rohunj/test-and-break | — | — | `github.com/rohunj/test-and-break` returns 404 and the user has no such repo. | **Skipped — not reachable** (task said "if reachable"). The adversarial "break-it" idea is already covered by exploratory-test Level 3 + the Round 2 checklist in `lyra-user-test`. |
| `ui-test` | github.com/browserbase/skills — `ui-test` | — | — | Per the addendum: requires Browserbase cloud browsers (external paid service). | **Not installed by instruction.** Its adversarial "Round 2" checklist idea was copied into `lyra-user-test` instead. |

| `web-design-guidelines` | github.com/vercel-labs/agent-skills — `skills/web-design-guidelines` | `18e8440f8e9eebe072fe1617bf19af957e942a97` | (repo) | SKILL.md + references/command.md (the Web Interface Guidelines rules, pinned to upstream 434b7f9, SHA-256 d246b026… verified). Instructions only; the skill says "Do not fetch rules from the network". No scripts, no credentials, no file ops. | **Installed** (Round 3); audit run on `src/`, violations fixed (a11y: roles, labels, contrast, focus). |

`lyra-user-test` (this project's own skill) is the entry point and points at the external skills:
`webapp-testing` for general Python-Playwright patterns, `exploratory-test` for the escalating
levels + UX lens, `qa-agent-claude` for the explore→generate→run→triage→heal loop.
