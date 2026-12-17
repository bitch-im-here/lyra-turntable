// fix-ux-002 Round 5 — playlist persistence (controller High): adding tracks must
// survive a restart. Two checks against the REAL production exe with a temp
// LYRA_CONFIG_DIR: (1) after adding via the same IPC the UI uses, the rows are on disk
// in playlists.sqlite (read directly); (2) a fresh instance on the same config dir still
// shows them. The app is single-instance, so the restart waits for the first process to
// fully exit before launching the second.
import { test, expect } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { launchRealApp, findAppExe, type RealApp } from "./launch";

test.skip(!findAppExe(), "app exe not built — build the release/debug exe first");

const NAMES = ["01 Alpha", "02 Bravo", "03 Charlie", "04 Delta", "05 Echo", "06 Foxtrot"];

/** Minimal valid silent WAV so the native library can read it as a real track. */
function wav(path: string, seconds = 2): void {
  const sr = 8000, dataLen = sr * 2 * seconds;
  const b = Buffer.alloc(44 + dataLen);
  b.write("RIFF", 0); b.writeUInt32LE(36 + dataLen, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(dataLen, 40);
  writeFileSync(path, b);
}

/** Add paths to the first playlist. `keep` mirrors what the UI's manual "Add files"
 *  does — mark the Default Playlist as user-kept (persisted in settings.json) — vs the
 *  transient "Open with" flow, which does not. */
async function addTracks(app: RealApp, paths: string[], keep: boolean): Promise<number> {
  await app.page.waitForSelector(".plhead .dd-btn", { timeout: 15_000 }).catch(() => {});
  return app.page.evaluate(async ({ paths, keep }: { paths: string[]; keep: boolean }) => {
    const inv = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
    if (!inv) return -1;
    let lists = (await inv("playlists_list")) as Array<{ id: string }>;
    if (!lists.length) { await inv("playlists_create", { title: "My Playlist" }); lists = (await inv("playlists_list")) as Array<{ id: string }>; }
    await inv("playlists_add", { id: lists[0].id, paths });
    if (keep) await inv("default_touched_set", { touched: true });
    return ((await inv("playlists_items", { id: lists[0].id })) as unknown[]).length;
  }, { paths, keep });
}

test("Albums and ReplayGain use the isolated config directory", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "lyra-cache-profile-"));
  const seedDir = mkdtempSync(join(tmpdir(), "lyra-cache-wav-"));
  const path = join(seedDir, "track.wav");
  wav(path);
  const app = await launchRealApp({ configDir });
  try {
    await app.page.waitForFunction(() => "__TAURI_INTERNALS__" in window);
    const albums = await app.page.evaluate(async ({ root, path }) => {
      const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
      const count = await invoke("albums_build", { roots: [root] });
      await invoke("replaygain_scan", { paths: [path], album: false });
      return count;
    }, { root: seedDir, path });
    expect(albums).toBe(1);
    await expect.poll(() => ["tags.sqlite", "analysis.sqlite", "replaygain.sqlite"]
      .filter((name) => !existsSync(join(configDir, name)))).toEqual([]);
  } finally {
    await app.close();
  }
});

test("manually-added tracks persist to disk and survive an app restart", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "lyra-persist-"));
  const seedDir = mkdtempSync(join(tmpdir(), "lyra-persist-wav-"));
  mkdirSync(seedDir, { recursive: true });
  const paths = NAMES.map((n) => { const p = join(seedDir, `${n}.wav`); wav(p); return p; });

  // --- 1. add via IPC, confirm the live count, then read the DB file directly.
  const app1 = await launchRealApp({ configDir });
  let liveCount = -1;
  try {
    liveCount = await addTracks(app1, paths, /* keep (manual add) */ true);
  } finally {
    await app1.close();
  }
  expect(liveCount, "live item count right after adding").toBe(paths.length);

  const dbPath = join(configDir, "playlists.sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare("SELECT COUNT(*) AS n FROM playlist_items").get() as { n: number };
  db.close();
  expect(rows.n, "rows committed to playlists.sqlite on disk").toBe(paths.length);

  // --- 2. restart (fresh instance, same config dir): the tracks are still there.
  const app2 = await launchRealApp({ configDir });
  let afterRestart = -1;
  try {
    afterRestart = await maxItemCount(app2);
  } finally {
    await app2.close();
  }
  expect(afterRestart, "item count after a fresh restart (same config dir)").toBe(paths.length);
});

/** Read the largest playlist item count the running app reports. The scratch-clear on
 *  a fresh start is async (a startup effect reads default_touched then clears), so read
 *  AFTER the count has settled — poll until two reads 600 ms apart agree — otherwise we
 *  can read the persisted rows before the clear runs (flaky under full-suite load). */
async function maxItemCount(app: RealApp): Promise<number> {
  await app.page.waitForSelector(".plhead .dd-btn", { timeout: 15_000 }).catch(() => {});
  const read = () => app.page.evaluate(async () => {
    const inv = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
    if (!inv) return -1;
    const lists = (await inv("playlists_list")) as Array<{ itemCount: number }>;
    return lists.reduce((m, l) => Math.max(m, l.itemCount), 0);
  });
  let prev = await read();
  for (let i = 0; i < 12; i++) {
    await app.page.waitForTimeout(600);
    const cur = await read();
    if (cur === prev) return cur; // settled
    prev = cur;
  }
  return prev;
}

test("a transient (untouched) Default Playlist is still cleared on the next start", async () => {
  // The scratch behaviour (Open-with lands in a clean Default) is preserved: tracks
  // added WITHOUT the keep flag are cleared on the next start — so the persist fix does
  // not accidentally make every opened file stick forever.
  const configDir = mkdtempSync(join(tmpdir(), "lyra-scratch-"));
  const seedDir = mkdtempSync(join(tmpdir(), "lyra-scratch-wav-"));
  mkdirSync(seedDir, { recursive: true });
  const paths = NAMES.slice(0, 3).map((n) => { const p = join(seedDir, `${n}.wav`); wav(p); return p; });

  const app1 = await launchRealApp({ configDir });
  try {
    expect(await addTracks(app1, paths, /* keep */ false)).toBe(paths.length);
  } finally {
    await app1.close();
  }

  const app2 = await launchRealApp({ configDir });
  let afterRestart = -1;
  try {
    afterRestart = await maxItemCount(app2);
  } finally {
    await app2.close();
  }
  expect(afterRestart, "an untouched scratch Default Playlist is cleared on restart").toBe(0);
});
