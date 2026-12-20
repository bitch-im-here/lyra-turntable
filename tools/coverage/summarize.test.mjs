// node --test tools/coverage/summarize.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLcov, testRanges, classify, summarize, lineStats, recordsFromJson, testModuleFiles } from "./summarize.mjs";

// Segment = [line, col, count, hasCount, isRegionEntry, isGapRegion] (llvm-cov export format).
test("lineStats follows llvm-cov: wrapped regions map continuation lines, gaps and skipped lines do not", () => {
  const segs = [
    [1, 1, 5, true, true, false], // fn starts line 1, count 5
    [3, 5, 0, true, true, false], // a branch on line 3 never runs
    [3, 20, 5, true, false, false], // back to the outer region, same line
    [5, 1, 0, true, true, true], // gap region: line 5 not a region start
    [6, 1, 0, false, true, false], // skipped region (#[cfg] off) starts on 6
    [7, 1, 0, false, false, false], // end
  ];
  const m = lineStats(segs);
  assert.equal(m.get(1), 5);
  assert.equal(m.get(2), 5); // wrapped from line 1
  assert.equal(m.get(3), 5); // max of starts on the line (0, 5 is not an entry) -> wrapped 5 vs entry 0
  assert.equal(m.get(4), 5); // wrapped: last segment of line 3 has count 5
  assert.equal(m.get(5), 5); // gap start is not a region start, wrapped count 5 still maps it
  assert.equal(m.has(6), false); // start of a skipped region
  assert.equal(m.has(7), false); // wrapped segment (line 6) has no count, no region start on 7
});

test("recordsFromJson turns an llvm-cov JSON export into per-file line maps", () => {
  const json = { data: [{ files: [{ filename: "/r/crates/a/src/lib.rs", segments: [[1, 1, 2, true, true, false], [2, 2, 0, false, false, false]] }] }] };
  const recs = recordsFromJson(json);
  assert.equal(recs.length, 1);
  assert.deepEqual([...recs[0].lines], [[1, 2], [2, 2]]);
});

test("parseLcov reads one record per source file with per-line hit counts", () => {
  const recs = parseLcov(
    "SF:C:\\repo\\crates\\lyra-dsd\\src\\dop.rs\nFN:1,f\nDA:1,3\nDA:2,0\nLF:2\nLH:1\nend_of_record\n" +
      "SF:C:\\repo\\src-tauri\\src\\lib.rs\nDA:7,0\nend_of_record\n",
  );
  assert.equal(recs.length, 2);
  assert.equal(recs[0].file, "C:\\repo\\crates\\lyra-dsd\\src\\dop.rs");
  assert.deepEqual([...recs[0].lines], [[1, 3], [2, 0]]);
  assert.deepEqual([...recs[1].lines], [[7, 0]]);
});

test("testRanges finds #[cfg(test)] modules with nested braces, strings and comments", () => {
  const src = [
    "fn real() { let s = \"}\"; }", // 1
    "", // 2
    "#[cfg(test)]", // 3
    "#[allow(clippy::x)]", // 4
    "mod tests {", // 5
    "    // a } in a comment", // 6
    "    fn t() { assert_eq!(\"{\", \"{\"); }", // 7
    "}", // 8
    "fn after() {}", // 9
    "#[cfg(test)]", // 10
    "mod external;", // 11
    "#[cfg(test)]", // 12
    "fn helper() -> u8 {", // 13
    "    1", // 14
    "}", // 15
  ].join("\n");
  assert.deepEqual(testRanges(src), [[3, 8], [10, 11], [12, 15]]);
});

test("testRanges stops at the end of a cfg(test) enum variant and does not swallow later items", () => {
  const src = [
    "enum Cmd {", // 1
    "    A,", // 2
    "    #[cfg(test)]", // 3
    "    Sync(u8),", // 4
    "    B { x: u8 },", // 5
    "}", // 6
    "fn prod() { let a = 1; }", // 7
    "fn prod2() {}", // 8
  ].join("\n");
  assert.deepEqual(testRanges(src), [[3, 4]]);
});

test("testRanges handles a last enum variant without a comma (parent brace ends it)", () => {
  const src = ["enum E {", "    A,", "    #[cfg(test)]", "    T(u8)", "}", "fn prod() {}"].join("\n");
  assert.deepEqual(testRanges(src), [[3, 4]]);
});

test("testRanges stops at a cfg(test) struct field and a struct-literal field", () => {
  const src = [
    "struct S {", // 1
    "    a: u8,", // 2
    "    #[cfg(test)]", // 3
    "    probe: Vec<u8>,", // 4
    "}", // 5
    "impl S {", // 6
    "    fn new() -> Self { S { a: 1,", // 7
    "        #[cfg(test)]", // 8
    "        probe: vec![1, 2],", // 9
    "    } }", // 10
    "}", // 11
  ].join("\n");
  assert.deepEqual(testRanges(src), [[3, 4], [8, 9]]);
});

test("testRanges does not end a cfg(test) fn at a ';' inside an array type", () => {
  const src = ["#[cfg(test)]", "fn h(x: [u8; 4]) -> u8 {", "    x[0]", "}", "fn prod() {}"].join("\n");
  assert.deepEqual(testRanges(src), [[1, 4]]);
});

test("testRanges ignores cfg(not(test)) and keeps code after a char literal brace", () => {
  const src = ["#[cfg(not(test))]", "fn a() { let c = '{'; }", "fn b() {}"].join("\n");
  assert.deepEqual(testRanges(src), []);
});

test("classify maps paths to shipped crates and developer tools", () => {
  assert.deepEqual(classify("crates/lyra-engine/src/worker.rs"), { group: "shipped", crate: "lyra-engine" });
  assert.deepEqual(classify("src-tauri/src/engine/mod.rs"), { group: "shipped", crate: "turntable (src-tauri)" });
  assert.deepEqual(classify("tools/lyra-probe/src/main.rs"), { group: "dev", crate: "lyra-probe" });
  assert.equal(classify("crates/lyra-dsd/tests/dff.rs"), null);
  assert.equal(classify("crates/lyra-analysis/examples/validate.rs"), null);
  assert.equal(classify("C:/Users/x/.cargo/registry/src/a/lib.rs"), null);
});

test("testModuleFiles resolves out-of-line #[cfg(test)] modules to their files", () => {
  const files = testModuleFiles("crates/a/src/lib.rs", "#[cfg(test)]\nmod fixtures;\nmod real;\n#[cfg(test)]\npub(crate) mod helpers;\n");
  assert.deepEqual(files.sort(), ["crates/a/src/fixtures.rs", "crates/a/src/fixtures/mod.rs", "crates/a/src/helpers.rs", "crates/a/src/helpers/mod.rs"]);
  // a non-root file's children live in a folder named after it
  assert.deepEqual(testModuleFiles("crates/a/src/sink.rs", "#[cfg(test)]\nmod offline;\n").sort(), ["crates/a/src/sink/offline.rs", "crates/a/src/sink/offline/mod.rs"]);
});

test("summarize leaves files of #[cfg(test)] modules out of prod but keeps them in tool", () => {
  const recs = [
    { file: "/r/crates/a/src/lib.rs", lines: new Map([[1, 1], [2, 0]]), summary: { count: 2, covered: 1 } },
    { file: "/r/crates/a/src/fixtures.rs", lines: new Map([[1, 1], [2, 1], [3, 1]]), summary: { count: 3, covered: 3 } },
  ];
  const sources = { "crates/a/src/lib.rs": "fn x() {}\n#[cfg(test)]\nmod fixtures;\n" };
  const s = summarize(recs, "/r", (rel) => sources[rel] ?? "");
  const a = s.crates.find((c) => c.crate === "a");
  assert.deepEqual([a.prod.covered, a.prod.total], [1, 1]); // lib.rs line 2 is the `#[cfg(test)]` item itself
  assert.deepEqual([a.tool.covered, a.tool.total], [4, 5]);
});

test("summarize reports raw and production-only coverage per crate and group", () => {
  const recs = [
    { file: "/r/crates/a/src/lib.rs", lines: new Map([[1, 1], [2, 0], [5, 1], [6, 1]]) },
    { file: "/r/tools/t/src/main.rs", lines: new Map([[1, 0]]) },
  ];
  const sources = { "crates/a/src/lib.rs": "fn x() {}\nfn y() {}\n\n#[cfg(test)]\nmod tests {\n  fn z() {}\n}\n" };
  const s = summarize(recs, "/r", (rel) => sources[rel] ?? "");
  const a = s.crates.find((c) => c.crate === "a");
  assert.deepEqual([a.raw.covered, a.raw.total], [3, 4]);
  assert.deepEqual([a.prod.covered, a.prod.total], [1, 2]); // lines 5-6 are inside the test module
  assert.deepEqual([s.groups.shipped.prod.covered, s.groups.shipped.prod.total], [1, 2]);
  assert.deepEqual([s.groups.dev.raw.covered, s.groups.dev.raw.total], [0, 1]);
});
