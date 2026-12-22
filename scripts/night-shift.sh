#!/usr/bin/env bash
# The night shift: keep proving the restore, pass after pass, for hours.
#
#   bash scripts/night-shift.sh [hours]
#
# Every pass takes a fresh fixture from the next seed and does the whole job: restore all
# 40 chunks, verify each one against the manifest, write the receipt. Odd passes have the
# three planted corruptions, even passes are clean, so the same harness has to say
# DO NOT RELEASE when the data is damaged and SAFE TO RELEASE when it is not.
#
# Everything is appended to runs/night-shift.log with a timestamp, and each pass keeps its
# own run folder with its log, checkpoint and receipt.
cd "$(dirname "$0")/.." || exit 1

HOURS=${1:-6}
SECONDS_TOTAL=$(awk -v h="$HOURS" 'BEGIN{printf "%d", h*3600}')
END=$(( $(date +%s) + SECONDS_TOTAL ))
mkdir -p runs
LOG=runs/night-shift.log

echo "$(date -Is) shift start, ${HOURS}h, pid $$" >> "$LOG"

pass=0
while [[ "$(date +%s)" -lt "$END" ]]; do
  pass=$((pass + 1))
  seed=$(( (pass % 40) + 1 ))
  RUN_ID="night-$(date +%Y%m%dT%H%M%S)-p${pass}"

  echo "$(date -Is) pass ${pass} seed ${seed} start" >> "$LOG"

  rm -rf fixture/data
  node -e "import('./src/fixture.js').then(m=>m.makeFixture({seed:${seed},chunks:40,outDir:'fixture/data'}))" >> "$LOG" 2>&1

  if [[ $((pass % 2)) -eq 1 ]]; then
    node scripts/plant-corruptions.mjs >> "$LOG" 2>&1
  fi

  # The fixture above is already in the state this pass wants, so nothing may plant again.
  export CLEAN_FIXTURE=1

  # A control pass for this seed first, so the fingerprint has something to be compared with.
  # The generator is asked for a fresh checker for the control, and the run then reuses that
  # same checker: two checkers written separately can label the same damage differently, and the
  # fingerprint has to describe the data, not which checker happened to be loaded.
  export REGEN_CHECKER=1
  RUN_ID="ctrl-$(date +%Y%m%dT%H%M%S)-p${pass}" node src/main.js control >> "$LOG" 2>&1
  unset REGEN_CHECKER
  RUN_ID="$RUN_ID" node src/main.js run >> "$LOG" 2>&1
  code=$?

  fp=$(node -e "try{const r=require('./runs/${RUN_ID}/receipt.json');console.log(r.decision+' '+r.fingerprint.slice(0,16)+' failed='+r.chunksFailed)}catch(e){console.log('no-receipt')}" 2>/dev/null)
  echo "$(date -Is) pass ${pass} seed ${seed} exit ${code} ${fp}" >> "$LOG"

  # A short pause so the log reads like a schedule rather than a spin, and so the machine
  # is not pinned at 100% for six hours.
  sleep 20
done

echo "$(date -Is) shift end after ${pass} passes" >> "$LOG"
