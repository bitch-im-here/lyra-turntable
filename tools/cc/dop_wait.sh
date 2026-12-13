#!/usr/bin/env bash
# hw-001 Task 3: forced-DoP coordination on the Walkman (Sony) endpoint.
# Waits for the controller/Hoai to drop go-dop.txt, then plays a DSD64 DFF with
# --force-dop (DoP over WASAPI PCM, bit-perfect, NO Lyra-level mute) for ~90 s so
# Hoai can read the Walkman screen. Writes dop-playing.txt / dop-done.txt, then
# waits up to 15 min for dop-answer.txt and records it. Exclusive output bypasses
# endpoint mute, so the DAC receives the exact DoP words regardless.
set -u
ROOT="target/cc-runs/hw-001"
WALKMAN="{0.0.0.00000000}.{09c10409-4851-4c00-9b81-4f9727a72c52}"
DFF="C:/SoulSeek_Music/complete/qiman88/Czech Phil Plays STUDIO GHIBLI ____ [2005]/1-01 - 1st movement The Legend of Ashitaka.dff"
PLAY=./target/release/lyra-play.exe
GO="$ROOT/go-dop.txt"; PLAYING="$ROOT/dop-playing.txt"; DONE="$ROOT/dop-done.txt"
ANSWER="$ROOT/dop-answer.txt"; RESULT="$ROOT/dop_result.json"; LOG="$ROOT/logs/dop_play.log"

echo "[dop] waiting for $GO (poll 5s, up to 60 min)..."
found=0
for i in $(seq 1 720); do
  if [ -f "$GO" ]; then found=1; break; fi
  sleep 5
done
if [ "$found" -eq 0 ]; then
  echo "[dop] TIMEOUT: go-dop.txt never arrived in 60 min."
  echo "{\"status\":\"timeout-no-go\",\"waitedMin\":60}" > "$RESULT"
  exit 0
fi

START=$(date '+%Y-%m-%d %H:%M:%S %z')
echo "DoP playback starting at $START" | tee "$PLAYING"
echo "go-dop.txt contents:" >> "$PLAYING"; cat "$GO" >> "$PLAYING" 2>/dev/null
echo "[dop] playing DSD64 DFF with --force-dop for 90s (bit-perfect, no Lyra mute)"
"$PLAY" --device "$WALKMAN" --force-dop --max-seconds 95 "$DFF" > "$LOG" 2>&1
RC=$?
END=$(date '+%Y-%m-%d %H:%M:%S %z')
FMT=$(grep -m1 "Format:" "$LOG" | sed 's/\r//')
UND=$(grep -m1 "underruns:" "$LOG" | sed 's/\r//')
{ echo "DoP playback finished at $END (rc=$RC)"; echo "$FMT"; echo "$UND"; } | tee "$DONE"

echo "[dop] waiting up to 15 min for $ANSWER ..."
ans="(no answer within 15 min)"; afound=0
for i in $(seq 1 180); do
  if [ -f "$ANSWER" ]; then ans=$(cat "$ANSWER" 2>/dev/null); afound=1; break; fi
  sleep 5
done
python -X utf8 - "$RESULT" "$START" "$END" "$RC" "$afound" "$FMT" "$UND" "$ans" <<'PY'
import json,sys
out,start,end,rc,afound,fmt,und,ans=sys.argv[1:9]
json.dump({"status":"played","start":start,"end":end,"playRc":int(rc),
  "answerReceived":bool(int(afound)),"formatLine":fmt,"underrunLine":und,
  "walkmanScreenAnswer":ans}, open(out,'w',encoding='utf-8'), indent=2)
PY
echo "[dop] wrote $RESULT"; cat "$RESULT"
