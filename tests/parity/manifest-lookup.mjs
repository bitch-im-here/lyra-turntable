// Finds the newest golden manifest for the parity harness (tests/parity/manifests/golden-*.json).
// Lists the folder with fs.readdirSync: no child process and no shell, so a repository path with
// spaces or shell characters is only ever treated as a path (CodeQL
// js/shell-command-injection-from-environment, silver-001).
import { readdirSync } from "node:fs";
import path from "node:path";

const GOLDEN = /^golden-.*\.json$/;

/** Returns the full path of the `golden-*.json` file whose name sorts last in `dir`. */
export function newestManifest(dir) {
  const files = readdirSync(dir).filter((f) => GOLDEN.test(f)).sort();
  if (files.length === 0) throw new Error(`no golden-*.json manifest in ${dir}`);
  return path.join(dir, files[files.length - 1]);
}
