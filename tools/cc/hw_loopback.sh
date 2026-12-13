#!/usr/bin/env bash
# hw-001 loopback runner: render a file to a VB-CABLE render endpoint while
# capturing the CABLE Output endpoint, then compare the capture to a golden.
# Usage: hw_loopback.sh <label> <file> <rate> <fmt s16|s24> <bits> <bpf> <seconds> <render_dev>
set -u
LABEL="$1"; FILE="$2"; RATE="$3"; FMT="$4"; BITS="$5"; BPF="$6"; SECS="$7"; RDEV="$8"
CAP_OUT="{0.0.1.00000000}.{b12ce184-6854-481c-8ecd-4972b6ed854a}"
ROOT="target/cc-runs/hw-001"
PROBE=./target/release/lyra-probe.exe
PLAY=./target/release/lyra-play.exe
CAP="$ROOT/cap/${LABEL}.raw"
GOLD="$ROOT/golden/${LABEL}.raw"
FRAMES=$(( RATE * SECS ))
echo "[loop:$LABEL] capture $CAP rate=$RATE fmt=$FMT bits=$BITS frames=$FRAMES"
"$PROBE" capture --device "$CAP_OUT" --out "$CAP" --rate "$RATE" --format "$FMT" --bits "$BITS" --frames "$FRAMES" > "$ROOT/logs/cap_${LABEL}.log" 2>&1 &
CAPPID=$!
sleep 1
echo "[loop:$LABEL] play -> render dev, max $(( SECS + 4 ))s"
"$PLAY" --device "$RDEV" --max-seconds $(( SECS + 4 )) "$FILE" > "$ROOT/logs/play_${LABEL}.log" 2>&1
wait $CAPPID
echo "[loop:$LABEL] capture bytes: $(stat -c%s "$CAP" 2>/dev/null)"
echo "[loop:$LABEL] compare:"
node tools/cc/loop_compare.mjs "$GOLD" "$CAP" "$BPF" | tee "$ROOT/logs/cmp_${LABEL}.json"
echo "[loop:$LABEL] diag (ncc):"
node tools/cc/loop_diag.mjs "$GOLD" "$CAP" | tee "$ROOT/logs/diag_${LABEL}.json"
