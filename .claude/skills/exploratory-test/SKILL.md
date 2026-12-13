---
name: exploratory-test
description: "Run multi-level exploratory testing of the app, deeper than a smoke test, with usability notes. Use when the user asks to \"exploratory test\", \"test thoroughly\", \"test edge cases\", or \"break it\"."
---

# Exploratory Test

Execute multi-level exploratory testing that goes beyond smoke testing to actively find bugs through escalating test scenarios. (Reference copy installed for fix-ux-001; some steps reference sibling turbo skills — /user-experience, /test-run-rules, /create-test-plan, /agent-browser — that are not installed here. Use `lyra-user-test` as the entry point and borrow the escalating-level + UX-lens ideas below.)

## Level progression (the core idea to reuse)

1. **Level 1: Basic Functionality** — every control works once. If a Level 1 test fails, stop and report; the feature may be too broken for deeper testing.
2. **Level 2: Complex Operations** — multi-step flows; edit state while playing; the size x zoom matrix. Execute all regardless of individual failures.
3. **Level 3: Adversarial Testing** — rapid/continuous input, missing device, huge playlist, odd/long titles, keyboard-only. Failures here are expected and valuable.
4. **Level 4: Cross-Cutting Scenarios** — combinations (resize while playing while dragging an EQ fader).

### Execution loop (per test)

1. Set up the preconditions.
2. Perform the exact steps.
3. Capture the result (screenshot, output, or state observation).
4. Compare against the expected outcome.
5. Record **PASS**, **FAIL**, or **PARTIAL** with details.
6. Note any usability observation (UX lens) separately from the verdict.

Record a blocked/inconclusive scenario as **PARTIAL**, naming what is unproven and why. PARTIAL counts as not passed wherever a verdict is tallied or gated.

## Report format

```
## Level 1: Basic Functionality (X/Y passed)
- [PASS] name: description
- [FAIL] name: description — what went wrong
- [PARTIAL] name: description — what is unproven, and why
## Level 2 … ## Level 3 … ## Level 4 …
Overall: X/Y passed across all levels

## Usability Observations
- [UX] <observation> — the context it touches and the friction it creates
```

For each failure include the relevant screenshot/output/state. Escalate real bugs; never weaken a test to make it green.
