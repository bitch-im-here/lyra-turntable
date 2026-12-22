// Rust line coverage summary for Lyra (task silver-001).
//
// Reads the JSON export written by `cargo llvm-cov report --json` (preferred: line counts equal
// llvm-cov's own, checked per file) or an lcov file, and prints per-crate and per-file tables
// in two flavours:
//   tool  - the line count `cargo llvm-cov` itself prints (llvm-cov summary: line counts summed
//           per function group). Inline `#[cfg(test)]` modules count here. JSON input only.
//   raw   - llvm-cov's per-line view (as `llvm-cov show` and the lcov export), test code included.
//   prod  - the same, minus lines inside `#[cfg(test)]` items: production code only.
// Files are grouped as "shipped" (src-tauri, crates/*) and "dev" (tools/*, developer-only
// binaries). Integration tests, examples and benches are left out, as cargo-llvm-cov does.
//
// Usage: node tools/coverage/summarize.mjs <coverage.json|lcov.info> <out.md> [out.json]
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function parseLcov(text) {
  const recs = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith("SF:")) cur = { file: raw.slice(3), lines: new Map() };
    else if (raw.startsWith("DA:") && cur) {
      const [ln, hits] = raw.slice(3).split(",");
      cur.lines.set(Number(ln), Number(hits));
    } else if (raw === "end_of_record" && cur) {
      recs.push(cur);
      cur = null;
    }
  }
  return recs;
}

// Per-line execution counts from llvm-cov export segments, using llvm-cov's own rule
// (llvm/lib/ProfileData/Coverage/CoverageMapping.cpp, LineCoverageStats/LineCoverageIterator),
// so totals equal the "lines" numbers `cargo llvm-cov` prints. Segment =
// [line, col, count, hasCount, isRegionEntry, isGapRegion]. Returns Map<line, count> of mapped lines.
export function lineStats(segments) {
  const out = new Map();
  if (!segments.length) return out;
  const isStart = (s) => !s[5] && s[3] && s[4];
  let next = 0;
  let wrapped = null;
  let prevSegs = [];
  for (let line = segments[0][0]; next < segments.length; line++) {
    if (prevSegs.length) wrapped = prevSegs[prevSegs.length - 1];
    const segs = [];
    while (next < segments.length && segments[next][0] === line) segs.push(segments[next++]);
    prevSegs = segs;
    const starts = segs.filter(isStart);
    const skipped = segs.length > 0 && !segs[0][3] && segs[0][4];
    const mapped = !skipped && ((wrapped && wrapped[3]) || starts.length > 0);
    if (!mapped) continue;
    let count = wrapped ? wrapped[2] : 0;
    for (const s of starts) count = Math.max(count, s[2]);
    out.set(line, count);
  }
  return out;
}

export function recordsFromJson(json) {
  return json.data[0].files.map((f) => ({ file: f.filename, lines: lineStats(f.segments), summary: f.summary?.lines }));
}

// Removes comments, string and char literal contents from one line so braces can be counted.
// Block comments and raw strings spanning lines are rare in this code base; `inBlock` carries
// the block-comment state from line to line.
function codeOnly(line, state) {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    const n = line[i + 1];
    if (state.inBlock) {
      if (c === "*" && n === "/") { state.inBlock = false; i++; }
      continue;
    }
    if (c === "/" && n === "/") break;
    if (c === "/" && n === "*") { state.inBlock = true; i++; continue; }
    if (c === '"') {
      i++;
      while (i < line.length && line[i] !== '"') { if (line[i] === "\\") i++; i++; }
      continue;
    }
    // char literal ('{', '\'', '\u{7b}'), not a lifetime ('a)
    if (c === "'") {
      const m = /^'(\\u\{[0-9a-fA-F]+\}|\\.|[^\\'])'/.exec(line.slice(i));
      if (m) { i += m[0].length - 1; continue; }
    }
    out += c;
  }
  return out;
}

// Returns [startLine, endLine] (1-based, inclusive) for every item marked `#[cfg(test)]`.
// The item ends at its matching `}` (fn, mod, impl, block), or, before any `{`, at a `;` or `,`
// outside parentheses/brackets (statement, field, enum variant, struct-literal field), or just
// before the parent's closing `}` (last variant or field without a comma).
export function testRanges(source) {
  const lines = source.split(/\r?\n/);
  const ranges = [];
  const isCfgTest = (t) => /^#\[cfg\((test|all\(test\b[^)]*\))\)\]$/.test(t);
  for (let i = 0; i < lines.length; i++) {
    if (!isCfgTest(lines[i].trim())) continue;
    const start = i + 1;
    let j = i + 1;
    while (j < lines.length && (lines[j].trim() === "" || lines[j].trim().startsWith("#["))) j++;
    let brace = 0;
    let nest = 0; // ( and [ depth
    let opened = false;
    const state = { inBlock: false };
    let end = lines.length;
    for (; j < lines.length; j++) {
      const code = codeOnly(lines[j], state);
      let done = false;
      let parentClose = -1;
      for (let k = 0; k < code.length && !done; k++) {
        const ch = code[k];
        if (ch === "(" || ch === "[") nest++;
        else if (ch === ")" || ch === "]") nest--;
        else if (ch === "{") { brace++; opened = true; }
        else if (ch === "}") {
          if (brace === 0) { parentClose = k; done = true; }
          else { brace--; if (opened && brace === 0) done = true; }
        } else if ((ch === ";" || ch === ",") && brace === 0 && nest === 0 && !opened) done = true;
      }
      if (done) {
        // The parent's `}` with nothing of the item before it on this line: the item ended above.
        end = parentClose >= 0 && code.slice(0, parentClose).trim() === "" ? j : j + 1;
        break;
      }
    }
    ranges.push([start, end]);
    i = end - 1;
  }
  return ranges;
}

// Files of out-of-line modules declared in `rel` (`mod name;`): only those marked `#[cfg(test)]`,
// or all of them with `all = true`. Returns both candidate paths (`name.rs` and `name/mod.rs`).
// `#[path = ...]` is not used in this code base and is not handled.
export function testModuleFiles(rel, source, all = false) {
  const p = rel.replace(/\\/g, "/");
  const dir = path.posix.dirname(p);
  const base = path.posix.basename(p, ".rs");
  const childDir = ["lib", "main", "mod"].includes(base) ? dir : `${dir}/${base}`;
  const out = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(pub(\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/.exec(lines[i]);
    if (!m) continue;
    let j = i - 1;
    let cfgTest = false;
    while (j >= 0 && lines[j].trim().startsWith("#[")) { if (/^#\[cfg\((test|all\(test\b[^)]*\))\)\]$/.test(lines[j].trim())) cfgTest = true; j--; }
    if (all || cfgTest) out.push(`${childDir}/${m[3]}.rs`, `${childDir}/${m[3]}/mod.rs`);
  }
  return out;
}

export function classify(rel) {
  const p = rel.replace(/\\/g, "/");
  if (/\/(tests|examples|benches)\//.test(p)) return null;
  let m = /^crates\/([^/]+)\/src\//.exec(p);
  if (m) return { group: "shipped", crate: m[1] };
  if (/^src-tauri\/src\//.test(p)) return { group: "shipped", crate: "turntable (src-tauri)" };
  m = /^tools\/([^/]+)\/src\//.exec(p);
  if (m) return { group: "dev", crate: m[1] };
  return null;
}

const empty = () => ({ covered: 0, total: 0 });
const add = (a, b) => { a.covered += b.covered; a.total += b.total; };
const KINDS = ["tool", "raw", "prod"];

// tool = llvm-cov's own summary line count for the file (what `cargo llvm-cov` prints; it sums
//        per-function line counts, inline test code included). Only present for JSON input.
// raw  = llvm-cov's per-line view (as in `llvm-cov show` / the lcov export).
// prod = raw minus the lines of `#[cfg(test)]` items.
export function summarize(records, repoRoot, readSource) {
  const root = path.resolve(repoRoot);
  const relOf = (r) => path.relative(root, path.resolve(r.file)).replace(/\\/g, "/");
  // Files that only exist for tests: out-of-line `#[cfg(test)] mod x;` modules and everything
  // they declare in turn. They stay in the tool number (llvm-cov counts them unless they are
  // named tests.rs / *_tests.rs) but are not production code.
  const testFiles = new Set();
  for (const r of records) for (const f of testModuleFiles(relOf(r), readSource(relOf(r)))) testFiles.add(f);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of records) {
      const rel = relOf(r);
      if (!testFiles.has(rel)) continue;
      for (const f of testModuleFiles(rel, readSource(rel), true)) if (!testFiles.has(f)) { testFiles.add(f); grew = true; }
    }
  }
  const files = [];
  for (const r of records) {
    const rel = relOf(r);
    const cls = classify(rel);
    if (!cls) continue;
    const testOnly = testFiles.has(rel);
    const ranges = testOnly ? [[1, Number.MAX_SAFE_INTEGER]] : testRanges(readSource(rel));
    const inTest = (ln) => ranges.some(([a, b]) => ln >= a && ln <= b);
    const raw = empty();
    const prod = empty();
    for (const [ln, hits] of r.lines) {
      raw.total++;
      if (hits > 0) raw.covered++;
      if (!inTest(ln)) { prod.total++; if (hits > 0) prod.covered++; }
    }
    const tool = r.summary ? { covered: r.summary.covered, total: r.summary.count } : empty();
    files.push({ file: rel, ...cls, tool, raw, prod });
  }
  const byCrate = new Map();
  for (const f of files) {
    const key = `${f.group}\u0000${f.crate}`;
    if (!byCrate.has(key)) byCrate.set(key, { group: f.group, crate: f.crate, tool: empty(), raw: empty(), prod: empty() });
    for (const k of KINDS) add(byCrate.get(key)[k], f[k]);
  }
  const groups = {};
  for (const g of ["shipped", "dev", "all"]) groups[g] = { tool: empty(), raw: empty(), prod: empty() };
  for (const c of byCrate.values()) for (const k of KINDS) { add(groups[c.group][k], c[k]); add(groups.all[k], c[k]); }
  files.sort((a, b) => a.file.localeCompare(b.file));
  const crates = [...byCrate.values()].sort((a, b) => a.group.localeCompare(b.group) || a.crate.localeCompare(b.crate));
  return { files, crates, groups };
}

const pct = (c) => (c.total ? ((100 * c.covered) / c.total).toFixed(2) + "%" : "-");
const cell = (c) => `${c.covered} / ${c.total} | ${pct(c)}`;

export function toMarkdown(s, title, provenance = "") {
  const out = [`# ${title}`, "", ...(provenance ? [provenance, ""] : []),
    "Line coverage from `cargo llvm-cov`. **tool** = the number `cargo llvm-cov` itself prints (llvm-cov summary;",
    "inline `#[cfg(test)]` code included). **prod** = production code only: llvm-cov's per-line view",
    "(same as `llvm-cov show` / lcov) with the lines of `#[cfg(test)]` items removed. Integration tests,",
    "examples and benches are not counted in either.", "",
    "## Totals", "", "| Scope | tool covered / total | tool % | raw % | prod covered / total | prod % | prod missed |", "|---|---|---|---|---|---|---|"];
  for (const [k, label] of [["shipped", "**Shipped** (src-tauri + crates/*)"], ["dev", "Developer tools (tools/*)"], ["all", "All Rust code"]]) {
    out.push(`| ${label} | ${cell(s.groups[k].tool)} | ${pct(s.groups[k].raw)} | ${cell(s.groups[k].prod)} | ${s.groups[k].prod.total - s.groups[k].prod.covered} |`);
  }
  out.push("", "## Per crate", "", "| Group | Crate | tool covered / total | tool % | raw % | prod covered / total | prod % | prod missed |", "|---|---|---|---|---|---|---|---|");
  for (const c of s.crates) out.push(`| ${c.group} | ${c.crate} | ${cell(c.tool)} | ${pct(c.raw)} | ${cell(c.prod)} | ${c.prod.total - c.prod.covered} |`);
  out.push("", "## Per file", "", "| File | tool covered / total | tool % | raw % | prod covered / total | prod % | prod missed |", "|---|---|---|---|---|---|---|");
  for (const f of s.files) out.push(`| ${f.file} | ${cell(f.tool)} | ${pct(f.raw)} | ${cell(f.prod)} | ${f.prod.total - f.prod.covered} |`);
  return out.join("\n") + "\n";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [inPath, mdPath, jsonPath] = process.argv.slice(2);
  if (!inPath || !mdPath) { console.error("usage: summarize.mjs <coverage.json|lcov.info> <out.md> [out.json]"); process.exit(2); }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const text = readFileSync(inPath, "utf8");
  const records = inPath.endsWith(".json") ? recordsFromJson(JSON.parse(text)) : parseLcov(text);
  // Self-check: when the lcov export of the same run sits next to the JSON, the per-line view
  // computed from JSON segments must equal it line for line.
  const lcovPath = path.join(path.dirname(inPath), "lcov.info");
  if (inPath.endsWith(".json") && existsSync(lcovPath)) {
    const lc = new Map(parseLcov(readFileSync(lcovPath, "utf8")).map((r) => [r.file, r.lines]));
    const key = (m) => [...m].map(([l, c]) => `${l}:${c > 0}`).join();
    const bad = records.filter((r) => !lc.has(r.file) || key(lc.get(r.file)) !== key(r.lines));
    if (bad.length) { for (const r of bad.slice(0, 10)) console.error(`per-line mismatch vs lcov: ${r.file}`); process.exit(1); }
    console.log(`self-check: per-line view equals lcov.info for ${records.length} files`);
  }
  const s = summarize(records, repoRoot, (rel) => {
    // A source that cannot be read would silently count its inline tests as production code.
    try { return readFileSync(path.join(repoRoot, rel), "utf8"); } catch (e) {
      if (classify(rel)) { console.error(`cannot read source ${rel}: ${e.message}`); process.exit(1); }
      return "";
    }
  });
  // Sources (for #[cfg(test)] ranges) are read from the working tree; record which state that was.
  const git = (...a) => { try { return execFileSync("git", a, { cwd: repoRoot, encoding: "utf8" }).replace(/\s+$/, ""); } catch { return "?"; } };
  const dirty = git("status", "--porcelain", "--", "src-tauri/src", "crates", "tools").split(/\r?\n/).filter((l) => l.endsWith(".rs")).join("\n");
  const provenance = `Sources read from the working tree at ${git("rev-parse", "--short", "HEAD")}` +
    (dirty ? ` with uncommitted changes in: ${dirty.split(/\r?\n/).map((l) => l.slice(3)).join(", ")}` : " (clean)") +
    ". They must match the sources of the coverage run.";
  if (dirty) console.error("warning: " + provenance);
  writeFileSync(mdPath, toMarkdown(s, `Rust coverage - ${path.basename(path.dirname(path.resolve(inPath)))}`, provenance));
  if (jsonPath) writeFileSync(jsonPath, JSON.stringify(s, null, 2));
  for (const k of ["shipped", "dev", "all"]) console.log(`${k.padEnd(8)} tool ${pct(s.groups[k].tool).padStart(7)}  prod ${pct(s.groups[k].prod).padStart(7)}  (prod ${s.groups[k].prod.covered}/${s.groups[k].prod.total}, missed ${s.groups[k].prod.total - s.groups[k].prod.covered})`);
}
