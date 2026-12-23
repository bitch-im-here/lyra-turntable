// node --test tools/factory/factory.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { BLANK, READY, checkIssue, issueFile, taskFile } from "./issue-to-task.mjs";
import { classify, parseNumstat, report } from "./review-map.mjs";

test("files land in the right review group", () => {
  const expected = {
    "crates/lyra-engine/src/worker.rs": "risk",
    "crates/lyra-engine/tests/seek.rs": "tests",
    "crates/lyra-engine/Cargo.toml": "risk",
    "src-tauri/nsis/installer-hooks.nsh": "risk",
    ".github/workflows/release.yml": "risk",
    ".claude/settings.json": "risk",
    ".claude/skills/webapp-testing/tests/x.py": "risk",
    "tools/factory/factory.test.mjs": "risk",
    "CLAUDE.md": "risk",
    "src/features/playlist/PlaylistPanel.tsx": "code",
    "tests/ui/component/playlist.test.tsx": "tests",
    "docs/FIX-LOG.md": "docs",
    "Cargo.lock": "generated",
    "src-tauri/icons/icon.png": "generated",
  };
  for (const [path, group] of Object.entries(expected)) assert.equal(classify(path), group, path);
});

test("numstat: binary files count 0, odd names survive", () => {
  const files = parseNumstat("10\t5\tsrc/a b.ts\0-\t-\tsrc/blob.bin\0");
  assert.deepEqual(files.map((f) => [f.path, f.lines]), [["src/a b.ts", 15], ["src/blob.bin", 0]]);
});

test("only risk and code count towards the limit", () => {
  const files = parseNumstat("5000\t0\ttests/ui/a.test.ts\0" + "800\t0\tsrc/a.ts\0");
  assert.equal(report(files).ok, true);
  const larger = [...files, ...parseNumstat("1\t0\tcrates/lyra-output/src/lib.rs\0")];
  assert.equal(report(larger).ok, false);
  assert.equal(report(larger, { allowLarge: true }).ok, true);
});

test("a file name cannot inject Markdown", () => {
  const { markdown } = report(parseNumstat("1\t0\tsrc/a`\n# hi <b>.ts\0"));
  assert.ok(markdown.includes("`src/a??# hi ?b?.ts`"));
});

const issue = {
  number: 7, state: "open", title: "EVIL TITLE", body: "EVIL BODY", updated_at: "2026-12-23",
  user: { login: "stranger" }, labels: [{ name: READY }],
};

test("only open, approved issues become tasks", () => {
  checkIssue(issue);
  assert.throws(() => checkIssue({ ...issue, labels: [{ name: "bug" }] }), /not approved/);
  assert.throws(() => checkIssue({ ...issue, state: "closed" }), /closed/);
  assert.throws(() => checkIssue({ ...issue, pull_request: {} }), /pull request/);
});

test("the reporter's text reaches the controller file but never the task", () => {
  assert.match(issueFile(issue), /EVIL BODY/);
  assert.doesNotMatch(taskFile(issue.number), /EVIL|stranger/);
  assert.ok(taskFile(issue.number).includes(BLANK));
});
