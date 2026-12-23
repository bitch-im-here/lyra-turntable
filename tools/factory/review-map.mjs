// Tells the reviewer of a pull request what to read first, and fails when there is too much to read.
//
//   node tools/factory/review-map.mjs <base> <head>
//
// Prints Markdown. Exit code 1 = more than MAX_LINES changed lines need human reading.
// ALLOW_LARGE=true reports the size but does not fail (the `large-pr-ok` label in CI).
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const MAX_LINES = 800;

// First match wins. "risk" and "code" count towards the limit; the other groups do not.
const RULES = [
  ["generated", /(^|\/)(package-lock\.json|Cargo\.lock)$|\.(png|jpe?g|gif|webp|ico|icns|woff2?|snap)$/i],
  // Can break sound, hearing safety, user files, the installer, the release or the rules agents follow.
  ["risk", /^\.github\/|^tools\/(factory|cc)\/|^\.(claude|agents|gemini)\/|^(CLAUDE|AGENTS|GEMINI)\.md$/],
  ["tests", /(^|\/)tests?\/|(^|\/)tests?\.rs$|\.(test|spec)\.[cm]?[jt]sx?$|^fuzz\//],
  ["risk", /^crates\/lyra-(engine|output|dsd|decode|core)\/|^src-tauri\/|^packaging\//],
  ["docs", /^docs\/|\.md$/],
];

export function classify(path) {
  return RULES.find(([, pattern]) => pattern.test(path))?.[0] ?? "code";
}

/** Parses `git diff --numstat -z --no-renames`. Binary files have "-" counts and count as 0 lines. */
export function parseNumstat(text) {
  return text
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const [added, deleted, ...path] = row.split("\t");
      const file = path.join("\t");
      return { path: file, lines: (Number(added) || 0) + (Number(deleted) || 0), group: classify(file) };
    });
}

export function report(files, { max = MAX_LINES, allowLarge = false } = {}) {
  const inGroup = (group) => files.filter((f) => f.group === group).sort((a, b) => b.lines - a.lines);
  const sum = (group) => inGroup(group).reduce((total, f) => total + f.lines, 0);
  const toRead = sum("risk") + sum("code");
  const tooLarge = toRead > max;
  // File names come from the pull request, so keep them from breaking out of the code span.
  const list = (group) =>
    inGroup(group)
      .map((f) => `- \`${f.path.replace(/[`\r\n<>]/g, "?")}\` (${f.lines})`)
      .join("\n") || "- none";

  let verdict = `**${toRead} changed lines to read** (limit ${max}).`;
  if (tooLarge && allowLarge) verdict += " Over the limit, allowed by the `large-pr-ok` label.";
  else if (tooLarge) verdict += " Too large to review well: split it, or a maintainer adds the `large-pr-ok` label.";

  const markdown = `## Review map

${verdict}

| Group | Files | Lines |
|---|---:|---:|
${["risk", "code", "tests", "docs", "generated"].map((g) => `| ${g} | ${inGroup(g).length} | ${sum(g)} |`).join("\n")}

### Read these first (risk)

${list("risk")}

### Then these (code)

${list("code")}
`;
  return { markdown, toRead, ok: !tooLarge || allowLarge };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) {
    console.error("usage: node tools/factory/review-map.mjs <base> <head>");
    process.exit(2);
  }
  const diff = execFileSync(
    "git",
    ["diff", "--numstat", "-z", "--no-renames", "--end-of-options", `${base}...${head}`],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const result = report(parseNumstat(diff), { allowLarge: process.env.ALLOW_LARGE === "true" });
  console.log(result.markdown);
  process.exitCode = result.ok ? 0 : 1;
}
