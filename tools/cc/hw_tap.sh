#!/usr/bin/env bash
# hw-001 device-tap bit-perfect proof: render a file to a device with --tap,
# then compare the exact bytes sent (tap) to the golden decode. Proves Lyra's
# WASAPI-exclusive render is bit-perfect independent of any virtual cable.
# Usage: hw_tap.sh <label> <file> <bpf> <seconds> <render_dev> [extra lyra-play args...]
set -u
LABEL="$1"; FILE="$2"; BPF="$3"; SECS="$4"; RDEV="$5"; shift 5
ROOT="target/cc-runs/hw-001"
PLAY=./target/release/lyra-play.exe
TAP="$ROOT/cap/tap_${LABEL}.raw"
GOLD="$ROOT/golden/${LABEL}.raw"
echo "[tap:$LABEL] render -> device (max ${SECS}s) $*"
"$PLAY" --device "$RDEV" --tap "$TAP" --max-seconds "$SECS" "$@" "$FILE" > "$ROOT/logs/taponly_${LABEL}.log" 2>&1
echo "[tap:$LABEL] tap bytes: $(stat -c%s "$TAP" 2>/dev/null); last engine line:"
tail -1 "$ROOT/logs/taponly_${LABEL}.log"
node tools/cc/loop_compare.mjs "$GOLD" "$TAP" "$BPF" | tee "$ROOT/logs/tapcmp_${LABEL}.json"
