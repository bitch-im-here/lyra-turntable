#!/usr/bin/env bash
# Usage: release-notes.sh <version> <SHA256SUMS.txt>
# Prints the release notes: install steps, checksum, and the CHANGELOG section for
# this version when there is one. GitHub appends the list of merged pull requests.
set -euo pipefail
version=$1
sha=$(awk 'NR == 1 { print toupper($1) }' "$2")
file="Lyra-Turntable-$version-x64-setup.exe"

cat <<NOTES
## Install
1. Download **\`$file\`** below and run it. It upgrades older versions in place; close Lyra first.
2. The installer is **not code-signed yet**. If Windows SmartScreen shows *"Windows protected your PC"*, click **More info → Run anyway**.
3. Requires Windows 10/11 x64. WebView2 is installed automatically if missing.

SHA-256: \`$sha\`
Verify: \`Get-FileHash .\\$file\`

NOTES

awk -v version="$version" '
  /^## / { show = ($2 == version); if (show) print "## Changes"; next }
  show
' CHANGELOG.md
