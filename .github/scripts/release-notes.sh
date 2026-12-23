#!/usr/bin/env bash
# Usage: release-notes.sh <version> <SHA256SUMS.txt>
# Prints the release notes: install steps, checksum, and the CHANGELOG section for
# this version when there is one. GitHub appends the list of merged pull requests.
set -euo pipefail
version=$1
sha=$(awk 'NR == 1 { print toupper($1) }' "$2")
file="Lyra-Turntable-$version-x64-setup.exe"
repo=${GITHUB_REPOSITORY:-bitch-im-here/lyra-turntable}
# First release built with the attest step (keep in sync with README "Download", step 4).
attested_since=1.1.9

cat <<NOTES
## Install
1. Download **\`$file\`** below and run it. It upgrades older versions in place; close Lyra first.
2. The installer is **not Windows Authenticode code-signed yet**. If Windows SmartScreen shows *"Windows protected your PC"*, click **More info → Run anyway**.
3. Requires Windows 10/11 x64. WebView2 is installed automatically if missing.

Code signing: Lyra has applied to [SignPath Foundation](https://signpath.org) for free Authenticode signing,
with the service provided by [SignPath.io](https://about.signpath.io). See the
[code signing policy](https://github.com/$repo#code-signing-policy).

SHA-256: \`$sha\`
Verify the checksum: \`Get-FileHash .\\$file\`

## Verify the build (signed attestation)
This installer has a signed GitHub artifact attestation (Sigstore, keyless). It proves the file was
built and published by this repository's release workflow and was not changed afterwards. Check it
with the [GitHub CLI](https://cli.github.com/):

\`\`\`
gh attestation verify $file -R $repo
\`\`\`

This is **not** Windows Authenticode code signing: Windows does not read it, so SmartScreen can still warn.
Release installers have this attestation from version $attested_since on; older releases do not.

NOTES

awk -v version="$version" '
  /^## / { show = ($2 == version); if (show) print "## Changes"; next }
  show
' CHANGELOG.md
