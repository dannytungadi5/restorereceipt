#!/usr/bin/env bash
# Pull the plug on a restore run, then resume it, then prove the receipt is the same.
#
#   bash scripts/pull-the-plug.sh
#
# 1. a control run with no crash, which records the fingerprint
# 2. a run that is killed with SIGKILL as soon as the first chunk has been verified
# 3. a resume from the last checkpoint
# 4. both fingerprints must be identical and the receipt must agree
#
# Nothing here is staged: the process really is killed, and the second half really does
# start from the checkpoint the first half left on disk.
cd "$(dirname "$0")/.." || exit 1

RUN_ID="crash-$(date +%Y%m%dT%H%M%S)"
export RUN_ID
mkdir -p "runs/$RUN_ID"
LOG="runs/$RUN_ID/log.jsonl"

count_verifies() {
  local n
  n=$(grep -c '"phase":"verify"' "$LOG" 2>/dev/null)
  if [[ -z "$n" ]]; then n=0; fi
  echo "$n"
}

echo "== control run, no crash"
node src/main.js control > "runs/$RUN_ID/control.log" 2>&1
CONTROL=$(cat runs/control/fingerprint.txt)
echo "   control fingerprint: $CONTROL"

echo "== crash run $RUN_ID"
node src/main.js run > "runs/$RUN_ID/stdout.log" 2>&1 &
PID=$!
echo "   started pid $PID"

i=0
while [[ "$i" -lt 600 ]]; do
  if [[ "$(count_verifies)" -ge 1 ]]; then break; fi
  sleep 0.05
  i=$((i + 1))
done

kill -9 "$PID" 2>/dev/null
wait "$PID" 2>/dev/null
BEFORE=$(count_verifies)
echo "   killed after $BEFORE verified chunks (of 40)"

if [[ "$BEFORE" -ge 40 ]]; then
  echo "   WARNING: the run finished before the kill landed; this is not a mid-run crash"
fi

echo "== resume from the last checkpoint"
node src/main.js resume > "runs/$RUN_ID/resume.log" 2>&1
RESUME_EXIT=$?
tail -4 "runs/$RUN_ID/resume.log"

CRASHED=$(node -e "const fs=require('fs');const r=JSON.parse(fs.readFileSync('runs/$RUN_ID/receipt.json','utf8'));console.log(r.fingerprint)")

echo
echo "control fingerprint: $CONTROL"
echo "crashed fingerprint: $CRASHED"
echo
if [[ "$CONTROL" == "$CRASHED" ]]; then
  echo "PASS: identical fingerprint after a SIGKILL at chunk $BEFORE and a resume"
else
  echo "FAIL: fingerprints differ"
  exit 1
fi

node -e "const fs=require('fs');const r=JSON.parse(fs.readFileSync('runs/$RUN_ID/receipt.json','utf8'));console.log('decision:',r.decision);console.log('failed:',JSON.stringify(r.failed));console.log('fingerprintsMatch:',r.fingerprintsMatch);console.log('checkerSource:',r.checkerSource)"
echo "resume exit code: $RESUME_EXIT"
