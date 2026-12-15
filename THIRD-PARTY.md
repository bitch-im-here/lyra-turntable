# Third-party notice — Soulseek plugin (slskd)

This notice covers the **optional Soulseek plugin** (S10 / ADR-014), which is a
separate, off-by-default feature on the `feature/p9-soulseek` branch. It is **not**
part of the Lyra Turntable 1.0 standalone build; the permissive-licence notices for
the shipped app are in [`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md).

## slskd — AGPL-3.0-or-later

The Soulseek plugin searches and downloads from the Soulseek network by running
**slskd**, a self-hosted Soulseek client/daemon (built on the Soulseek.NET
library), as a **separate child process** that Lyra supervises and talks to over
its loopback REST API.

- **Program:** slskd
- **Upstream:** <https://github.com/slskd/slskd>
- **Licence:** **GNU Affero General Public License, version 3 (AGPL-3.0-or-later)**
  — <https://github.com/slskd/slskd/blob/0.26.2/LICENSE>
- **Pinned version:** **0.26.2**
- **Exact source tag:** <https://github.com/slskd/slskd/tree/0.26.2>
- **Binary Lyra downloads (Windows x64):** `slskd-0.26.2-win-x64.zip`
  from <https://github.com/slskd/slskd/releases/tag/0.26.2>
- **SHA-256 (verified on download):**
  `ffe186ecbedce15bf19b6a690c6213c669f34acc793ef53aa92390a5cd9c48f0`

### How Lyra uses slskd (AGPL compliance)

- Lyra runs the **unmodified** slskd release binary as a **separate process**.
  Lyra's own code is **not** a derivative of slskd and does **not** link,
  statically or dynamically, against slskd or Soulseek.NET. The two communicate
  only over slskd's HTTP REST API on `127.0.0.1`.
- slskd is **not bundled** in the Lyra installer and is **not** committed to this
  repository. On first *enable*, Lyra downloads the pinned release from slskd's
  official GitHub releases and verifies its SHA-256 before use (a mismatch is
  refused and the download deleted). The binary is stored under Lyra's per-user
  data folder.
- This notice ships the AGPL-3.0 licence reference and a link to the **exact
  source tag** (0.26.2) above, so a user who receives the slskd binary through
  Lyra can obtain its corresponding source.
- The AGPL's network-use clause (section 13) concerns offering modified slskd
  functionality to users over a network. Lyra ships slskd **unmodified** and runs
  it privately on the user's own machine, bound to loopback only; Lyra does not
  expose slskd to third parties.

### Soulseek.NET (transitive, within slskd)

slskd is built on **Soulseek.NET** (<https://github.com/jpdillingham/Soulseek.NET>,
MIT). It is a component **of slskd's** build, not a dependency of Lyra, and is
listed here only for completeness.

## Scope / redistribution note

Because this plugin pulls in an AGPL-3.0 component at runtime, it is kept a
**separately-enabled, off-by-default** feature on its own branch and is not merged
into `main` without an explicit decision (ADR-014). Distributing Lyra with this
feature enabled has licence implications for the publisher; see
`docs/BACKLOG-polish.md` / ADR-014 for the standing decision.
