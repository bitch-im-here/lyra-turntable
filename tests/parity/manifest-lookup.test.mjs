// node --test tests/parity/manifest-lookup.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { newestManifest } from "./manifest-lookup.mjs";

function dirWith(names, sub = "") {
  const root = mkdtempSync(path.join(tmpdir(), "lyra-manifests-"));
  const dir = path.join(root, sub);
  mkdirSync(dir, { recursive: true });
  for (const n of names) writeFileSync(path.join(dir, n), "{}");
  return { root, dir };
}

test("picks the golden manifest whose name sorts last (dates in the name)", () => {
  const { root, dir } = dirWith(["golden-2026-11-01.json", "golden-2026-12-03.json", "golden-2026-02-28.json"]);
  try {
    assert.equal(newestManifest(dir), path.join(dir, "golden-2026-12-03.json"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ignores files that are not golden-*.json", () => {
  const { root, dir } = dirWith(["golden-2026-01-01.json", "zzz.json", "golden-2027.txt", "golden-.json.bak"]);
  try {
    assert.equal(newestManifest(dir), path.join(dir, "golden-2026-01-01.json"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a folder name with spaces and shell characters is used as a plain path", () => {
  const { root, dir } = dirWith(["golden-1.json"], "a b & c %PATH% $(x)");
  try {
    assert.equal(newestManifest(dir), path.join(dir, "golden-1.json"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("no manifest gives a clear error instead of a broken path", () => {
  const { root, dir } = dirWith(["notes.txt"]);
  try {
    assert.throws(() => newestManifest(dir), /no golden-\*\.json manifest/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
