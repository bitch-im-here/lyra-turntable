# Third-party notice — Soulseek plugin (slskd)

This notice covers the **optional Soulseek integration** (S10 / ADR-014). The
`lyra-soulseek` Rust crate **is included** in the default build of Lyra Turntable
(`default = ["soulseek"]` in `src-tauri/Cargo.toml`), and excluded from builds
compiled with `--no-default-features` (such as Microsoft Store MSIX builds). The
feature itself is **off by default at runtime** (`soulseek_enabled = false` in
`src-tauri/src/settings.rs`) and downloads nothing until a user explicitly enables
it.

Permissive and file-level copyleft notices for all linked Rust crates, runtime npm
packages, and bundled web fonts are in [`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md).

## slskd — AGPL-3.0-or-later

When enabled, the Soulseek feature searches and downloads from the Soulseek network
by running **slskd**, a self-hosted Soulseek client/daemon, as a **separate child
process** that Lyra supervises and talks to over its loopback HTTP REST API.

- **Program:** slskd
- **Upstream:** <https://github.com/slskd/slskd>
- **Licence:** **GNU Affero General Public License, version 3 or later (AGPL-3.0-or-later)**
  — <https://github.com/slskd/slskd/blob/0.26.2/LICENSE>
  *(The full AGPL-3.0 text is not vendored in this repository because `slskd` is not
  bundled in the installer.)*
- **Pinned version:** **0.26.2** (`SLSKD_VERSION` in `crates/lyra-soulseek/src/config.rs`)
- **Exact source tag:** <https://github.com/slskd/slskd/tree/0.26.2>
- **Binary Lyra downloads (Windows x64):** `slskd-0.26.2-win-x64.zip`
  from <https://github.com/slskd/slskd/releases/download/0.26.2/slskd-0.26.2-win-x64.zip>
- **SHA-256 (verified on download):**
  `ffe186ecbedce15bf19b6a690c6213c669f34acc793ef53aa92390a5cd9c48f0`

### How Lyra uses slskd (AGPL compliance)

- Lyra runs the **unmodified** slskd release binary as a **separate process**.
  Lyra's own code is **not** a derivative of slskd and does **not** link,
  statically or dynamically, against slskd. The two communicate only over slskd's
  HTTP REST API on `127.0.0.1` (`http://127.0.0.1:<port>`).
- slskd is **not bundled** in the Lyra installer and is **not committed** to this
  repository. On first *enable*, Lyra downloads the pinned release archive over
  HTTPS, verifies its SHA-256 before extraction (refusing and deleting the file on
  mismatch), rejects path-escaping and symlink entries before writing any file, and
  extracts `slskd.exe` under Lyra's per-user data folder.
- On Windows, Lyra launches slskd inside a private Job Object with fresh per-launch
  local web credentials passed through environment variables (not written to disk in
  slskd's YAML config), and stops the child process when Lyra exits.
- This notice provides the upstream AGPL-3.0 licence reference and a link to the
  **exact source tag** (0.26.2) above so a user who obtains the slskd binary through
  Lyra can obtain its corresponding source.
- The AGPL's network-use clause (section 13) concerns offering modified slskd
  functionality to users over a network. Lyra downloads slskd **unmodified** and runs
  it privately on the user's own machine, bound to loopback only; Lyra does not
  expose slskd to third parties.

### Soulseek.NET (transitive, within slskd)

Upstream slskd is built on **Soulseek.NET** (<https://github.com/jpdillingham/Soulseek.NET>,
MIT). It is a component **of slskd's** build, not a dependency of Lyra (`Cargo.lock`
and `package-lock.json` do not contain it), and is listed here only for context.
