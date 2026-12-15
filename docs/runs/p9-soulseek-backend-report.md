# p9-soulseek — Soulseek BACKEND — report

**Status:** `done` (backend only; UI is tomorrow by Hoai, as scoped). Branch
`feature/p9-soulseek`, 1 commit on top of main `27def9a`. **Not pushed** (controller pushes).

Backend-only run per the task. The plugin is **off by default** and does nothing until enabled.
slskd is **never merged into main without Hoai** (ADR-014).

---

## What changed

New crate **`crates/lyra-soulseek`** (engine-only) + Tauri seam + notices. One commit:

- `2be36e2` feat(soulseek): slskd sidecar backend — crate, Tauri commands, tests (S10/ADR-014)

Files:
- `crates/lyra-soulseek/` — `error, redact, sanitize, models, client, config, credentials, install,
  supervisor, import, lib` + `tests/{common,contract,smoke_real}`.
- `src-tauri/src/soulseek.rs` — Tauri commands + events; registered in `src-tauri/src/lib.rs`
  (module, managed state, 7 commands, exit-time shutdown).
- `THIRD-PARTY.md` — slskd AGPL-3.0 notice + exact source tag + pinned hash.
- `docs/FIX-LOG.md` — 2 entries (config-comment test trip; slskd rejects `..` paths).
- `Cargo.toml` (workspace member), `src-tauri/Cargo.toml` (dep), `Cargo.lock`.

### Decisions taken (unattended; most reasonable reading of the spec)
1. **slskd pinned to 0.26.2** (latest stable at run time), asset `slskd-0.26.2-win-x64.zip`,
   **SHA-256 `ffe186ecbedce15bf19b6a690c6213c669f34acc793ef53aa92390a5cd9c48f0`** (GitHub asset digest;
   independently re-verified by the smoke test downloading and hashing the real file).
2. **HTTP client = `reqwest` (blocking)**, not a new dep — reqwest/sha2/hex were already in the tree.
   Loopback HTTP for the API; HTTPS only for the one-time GitHub download.
3. **Secrets never on disk.** Soulseek username/password and the generated API key live in the
   **Windows Credential Manager** and are passed to slskd as **environment variables**
   (`SLSKD_SLSK_USERNAME`, `SLSKD_SLSK_PASSWORD`, `SLSKD_API_KEY=role=administrator;cidr=127.0.0.1/32;<key>`).
   The generated `lyra-slskd.yml` contains **no** secrets.
4. **Loopback-only bind** via `web.ip_address: 127.0.0.1` (+ `SLSKD_HTTP_IP_ADDRESS=127.0.0.1`), HTTPS
   off, API key restricted to CIDR `127.0.0.1/32` as defence-in-depth.
5. **No shares by default** (`shares.directories: []`) — a `TODO(S10 share UI)` is in the generated
   config and surfaced below for the UI.
6. **Import hook resolves the local path by scanning the downloads dir** (basename + size) instead of
   mirroring slskd's internal destination-pattern math — version-independent and safe (slskd's `Transfer`
   DTO does not report a local path).
7. **`soulseek_cancel(id)`** keeps the single-id spec signature; the owning username is resolved from the
   live downloads list.
8. **Contract tests use a real in-process mock slskd HTTP server** (threaded `std::net`), exercising the
   real client over a socket — not a mocked transport.

---

## Evidence

All commands run in this worktree.

| Check | Command | Result |
|---|---|---|
| Crate unit tests | `cargo test -p lyra-soulseek` (lib) | **44 passed**, 0 failed |
| Contract tests (mock slskd) | `cargo test -p lyra-soulseek --test contract` | **11 passed**, 0 failed |
| App compiles w/ plugin | `cargo check -p turntable` | **exit 0**, no warnings (2m00s) |
| Lints | `cargo clippy -p lyra-soulseek --all-targets` | **clean** (0 warnings) |
| Real slskd smoke (opt-in) | `cargo test -p lyra-soulseek --test smoke_real -- --ignored` | **1 passed** |

Raw logs/artefacts:
- Generated config proving loopback + no secrets:
  `target/soulseek-tmp/data/slskd/lyra-slskd.yml` (shows `ip_address: 127.0.0.1`, `https: disabled: true`,
  `directories: []`, no key/password).
- slskd child log (redacted): `target/soulseek-tmp/data/slskd/slskd.log`
  — `grep -c smoketestapikey` → **0** (API key not in log).
- Smoke-test stdout (captured in this run): slskd **0.26.2** downloaded + hash-verified, booted, replied
  `application.server.state="None"` (not logged in — no creds), `version="0.26.2.0"` on `127.0.0.1:5030`,
  then stopped. `tasklist | grep slskd` after → **none running**.

### Test coverage (what the tests prove)
- **Search lifecycle & incremental results:** create → poll1 (1 peer) → poll2 (2 peers, completed);
  flag-string states parsed (`"Completed, TimedOut"`); `includeResponses` query sent.
- **Filters & grouping:** FLAC-only drops MP3; min 24-bit/96 kHz keeps only the hi-res file; grouped by
  user→folder with slot/queue/speed.
- **Downloads:** enqueue body shape; queued→in-progress→completed polling; error state → `failed()`;
  cancel sends `remove=true`.
- **Errors:** 401 → `Unauthorized` (wrong key), 429 (search conflict) and 404 surface as `Http{status}`;
  anonymous `session/enabled` works even with a wrong key.
- **Supervisor:** start/stop; crash → backoff → restart; gives up after the budget; backoff schedule
  exponential + capped; `claim_port` skips a busy port; spawn failure propagates; config written has no secrets.
- **Install:** SHA-256 vectors; mismatch refused **and file deleted**; zip-slip rejected; extract finds exe.
- **Sanitize:** traversal/absolute/UNC stripped; reserved names escaped; illegal chars scrubbed; trailing
  dots/spaces trimmed; length capped; empty → error.
- **Credentials/redact/import:** memory store round-trip; API key created-once; debug redacts; log redaction;
  completed-path resolver prefers exact size match.

### Not verified
- **Live Soulseek network** (H9.2 parity, H9.3 real FLAC/DSD download→play): out of scope for an
  unattended run (needs a real account + network; the task forbids logging in). The smoke test only boots
  slskd without credentials.
- **Real end-to-end `soulseek_enable` through Tauri** (the command downloads slskd + spawns it): the
  install→supervise→REST pipeline it calls is proven by the smoke test, but the command itself was not
  driven through a running Tauri app (no UI this run). `cargo check -p turntable` confirms it compiles.
- **Credential Manager round-trip on the real OS vault**: the trait is unit-tested via the in-memory store;
  the `WindowsCredentialStore` (CredWrite/Read/DeleteW) compiles but was not exercised against the live
  vault in this run (it is exercised when `soulseek_set_credentials` runs in the app).

---

## FRONTEND — what tomorrow's UI needs (most important section)

All commands are `@tauri-apps/api` `invoke(name, args)`; all events are `listen(channel, cb)`.
The plugin is **off by default**: call `soulseek_status` on mount; show an enable flow if `!enabled`.

### Commands

| Command | Args | Returns | Notes |
|---|---|---|---|
| `soulseek_status` | — | `SoulseekStatus` | safe anytime; poll for `running`/`serverState` |
| `soulseek_enable` | `{ cfg?: EnableConfig }` | `SoulseekStatus` | **slow on first call** (downloads ~55 MB slskd, verifies, boots). Show a spinner. Rejects with a string on failure. |
| `soulseek_disable` | — | `void` | stops sidecar + threads |
| `soulseek_set_credentials` | `{ username, password }` | `void` | stores in Credential Manager; restarts slskd if running. Never echo the password back. |
| `soulseek_search` | `{ query, filters?: SearchFilters }` | `searchId: string` | results stream on `soulseek://search/{searchId}` |
| `soulseek_download` | `{ user, files: {filename,size}[] }` | `transferIds: string[]` | progress on `soulseek://transfer` |
| `soulseek_cancel` | `{ id }` | `void` | `id` = a slskd transfer id from a snapshot |

> Tauri arg casing: invoke with camelCase keys exactly as above (e.g. `invoke('soulseek_search', { query, filters })`).

### Payload shapes (camelCase as emitted)

```ts
type SoulseekStatus = {
  enabled: boolean;          // plugin on (sidecar supervised)
  running: boolean;          // slskd answered an authed request
  slskdVersion: string;      // "0.26.2"
  serverState: string | null;// e.g. "Connected, LoggedIn" | "None" (no creds)
  hasCredentials: boolean;
  downloadsDir: string | null;
  pid: number | null;
};

type EnableConfig = {        // all optional
  webPort?: number;          // default 5030 (auto-bumps if busy)
  listenPort?: number;       // default random high port
  downloadsDir?: string;     // default <appConfig>/soulseek/downloads
  shares?: string[];         // default [] — no sharing (see TODO below)
};

type SearchFilters = {       // all optional; omit = no filtering
  formats?: string[];        // e.g. ["flac","dsf","dff"] (lowercase, no dot)
  losslessOnly?: boolean;
  minBitDepth?: number;      // e.g. 24
  minSampleRate?: number;    // Hz, e.g. 96000
};
```

**Event `soulseek://search/{searchId}`** — fires repeatedly (~1 s) until `finished`:
```ts
type SearchUpdate = {
  id: string; state: string; isComplete: boolean;
  responseCount: number; fileCount: number;
  finished: boolean;         // true on the terminal emit — stop the spinner
  groups: ResultGroup[];     // already filtered + grouped, replace your list each tick
};
type ResultGroup = {
  username: string; hasFreeUploadSlot: boolean; queueLength: number;
  uploadSpeed: number; fileCount: number; folders: ResultFolder[];
};
type ResultFolder = { folder: string; files: ResultFile[] };
type ResultFile = {
  filename: string;          // FULL remote path — pass THIS back to soulseek_download
  name: string;              // basename for display
  format: string;            // "FLAC" / "DSF" / ...
  size: number;
  bitRate?: number; bitDepth?: number; sampleRate?: number;
  length?: number;           // seconds
  isVariableBitRate?: boolean;
};
```
To download from a result: `soulseek_download({ user: group.username, files: [{ filename: f.filename, size: f.size }] })`.

**Event `soulseek://transfer`** — a full snapshot (~1 s) while the plugin is enabled:
```ts
type TransferSnapshot = { transfers: Transfer[] };
type Transfer = {
  id: string; username: string; filename: string;
  size: number; bytesTransferred: number; bytesRemaining: number;
  percentComplete: number;   // 0..100
  averageSpeed: number;      // bytes/s
  state: string;             // flag string, e.g. "InProgress", "Completed, Succeeded", "Completed, Errored"
  direction: string;         // "Download"
  placeInQueue?: number;
  exception?: string;        // set on failure
  enqueuedAt?: string; startedAt?: string; endedAt?: string;
};
```
State helpers (do these in the UI): complete = `state.includes("Completed")`; success = complete &&
`state.includes("Succeeded")`; failure = complete && !success. Cancel with `soulseek_cancel({ id })`.

**Event `soulseek://import`** — once per successfully completed file:
```ts
type ImportItem = { path: string; username: string; filename: string };
```
`path` is the local file on disk (ready for the S06 library scan / a "play when done" action).

### UI TODOs the backend is waiting on
- **Credentials wizard** → `soulseek_set_credentials`. First-run: `status.hasCredentials === false`.
- **Enable/disable toggle** (off by default) → `soulseek_enable`/`soulseek_disable`, long enable spinner.
- **Share-folder picker** (currently none; `EnableConfig.shares`). Add the "the network expects sharing"
  note (S10). Default read-only library roots were left to the UI.
- **Search filters UI** (FLAC / DSD / lossless / min bit depth / min sample rate) → `SearchFilters`.
- **Settings**: port, downloads dir, (later) upload slots/speed limit — backend accepts `webPort`,
  `listenPort`, `downloadsDir` now; slot/speed limits not wired yet (slskd supports them; add when the UI exists).

---

## Next (≤3)
1. **UI** (Hoai, tomorrow): build `src/features/soulseek/` from the shapes above; design-first per CLAUDE.md.
2. **`soulseek_enable` real-app test**: drive the command through the Tauri harness once a desktop session
   is available (download+boot+status), and a `WindowsCredentialStore` round-trip test on the real vault.
3. **Live-network human tests** (H9.2 parity, H9.3 FLAC+DSD download→play) with a real account — needs Hoai.
