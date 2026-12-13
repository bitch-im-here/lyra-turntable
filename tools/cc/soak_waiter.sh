#!/usr/bin/env bash
# Re-invocation waiter for the detached soak. Exits (notifying the session) when the
# soak writes its JSON, when the player disappears, or after ~1h50m (re-arm).
SOAK_JSON="target/parity/p8/soak.json"
PROG="target/cc-runs/long-tests-001/soak_progress.log"
END=$(( $(date +%s) + 6600 ))
echo "waiter start $(date)" >> "$PROG"
miss=0
while [ "$(date +%s)" -lt "$END" ]; do
  if [ -f "$SOAK_JSON" ]; then echo "SOAK_DONE: soak.json present $(date)"; exit 0; fi
  # liveness: is lyra-play still running?
  if tasklist //FI "IMAGENAME eq lyra-play.exe" 2>/dev/null | grep -qi lyra-play; then
    miss=0
  else
    miss=$((miss+1))
    if [ "$miss" -ge 2 ]; then
      if [ -f "$SOAK_JSON" ]; then echo "SOAK_DONE (player gone, json present) $(date)"; else echo "SOAK_PLAYER_GONE (no json yet) $(date)"; fi
      exit 0
    fi
  fi
  sleep 60
done
echo "WAITER_EXPIRED $(date) — soak still running, re-arm"
