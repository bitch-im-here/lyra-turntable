#!/usr/bin/env bash
# Builds the release app and NSIS installer from a clean target directory and copies the
# results out, for the repeatable-build check (docs/benchmarks/2026-12-20-repeatable-build.md).
#
# Usage: tools/repro/build-clean.sh <target-dir> <out-dir>
# Builds what CI builds ("Build installer" step in .github/workflows/release.yml):
#   RUSTFLAGS=--remap-path-prefix=<CARGO_HOME>=/cargo
#   npx tauri build --ci --config {"version":...} -- --locked
# Set REPRO_REMAP=0 to build without the path remap (as before silver-001).
# Never installs anything; the installer is only copied.
set -euo pipefail
target_dir=$1
out_dir=$2
version=${REPRO_VERSION:-1.1.7}

if [[ ${REPRO_REMAP:-1} == 1 ]]; then
  cargo_home=$(cygpath -w "${CARGO_HOME:-$HOME/.cargo}")
  export RUSTFLAGS="--remap-path-prefix=$cargo_home=/cargo"
fi

rm -rf "$target_dir"
mkdir -p "$out_dir"
export CARGO_TARGET_DIR=$target_dir
start=$(date +%s)
npx tauri build --ci --config "{\"version\":\"$version\"}" -- --locked > "$out_dir/build.log" 2>&1
end=$(date +%s)
cp "$target_dir/release/lyra.exe" "$out_dir/"
cp "$target_dir/release/bundle/nsis/Lyra Turntable_${version}_x64-setup.exe" "$out_dir/setup.exe"
{
  echo "commit $(git rev-parse HEAD)"
  echo "dirty $(git status --porcelain --untracked-files=no | wc -l)"
  echo "target_dir $target_dir"
  echo "seconds $((end - start))"
  echo "CARGO_HOME ${CARGO_HOME:-}"
  echo "RUSTFLAGS ${RUSTFLAGS:-}"
  rustc -V
  (cd "$out_dir" && sha256sum lyra.exe setup.exe)
} > "$out_dir/info.txt"
cat "$out_dir/info.txt"
