#!/usr/bin/env bash
# Decides whether the app changed since the last release, and which version comes next.
# Prints `changed=true|false` and `version=X.Y.Z`.
#
# Version rule: use the version in tauri.conf.json when it is newer than the last release
# (bump it there for a minor or major release); otherwise last release + 1 patch.
set -euo pipefail

# Everything that ends up inside the installer. Docs and tests alone do not make a release.
app_paths=(src src-tauri crates index.html package.json package-lock.json vite.config.ts Cargo.toml Cargo.lock)

configured=$(jq -r .version src-tauri/tauri.conf.json)
last=$(git tag --list 'v*' | sed -nE 's/^v([0-9]+\.[0-9]+\.[0-9]+)$/\1/p' | sort -V | tail -n 1)

changed=true
version=$configured
if [[ -n $last ]]; then
  if git diff --quiet "v$last" HEAD -- "${app_paths[@]}"; then changed=false; fi
  newest=$(printf '%s\n' "$last" "$configured" | sort -V | tail -n 1)
  if [[ $newest == "$last" ]]; then version="${last%.*}.$((${last##*.} + 1))"; fi
fi

echo "changed=$changed"
echo "version=$version"
