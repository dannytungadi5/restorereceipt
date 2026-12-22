#!/usr/bin/env bash
# Checkpoint-guarded SIGKILL/resume test. The kill only happens after a durable checkpoint
# records the first restore AND verify batches and their journal entries as succeeded.
set -euo pipefail
cd "$(dirname "$0")/.." || exit 1

RUN_ID="crash-$(date +%Y%m%dT%H%M%S)"
export RUN_ID
mkdir -p "runs/$RUN_ID"
LOG="runs/$RUN_ID/log.jsonl"
JOURNAL="runs/$RUN_ID/tool-journal/tool-journal-runtime.json"

count_verifies() {
  grep -c '"phase":"verify"' "$LOG" 2>/dev/null || true
}

checkpoint_ready() {
  [[ -f "runs/$RUN_ID/checkpoint.json" && -f "$JOURNAL" ]] || return 1
  grep -q '"completedNodeIds".*"restore_batch_0".*"verify_batch_0"' "runs/$RUN_ID/checkpoint.json" || return 1
  grep -q '"status":"succeeded".*"workflowNodeId":"restore_batch_0"' "$JOURNAL" || return 1
  grep -q '"status":"succeeded".*"workflowNodeId":"verify_batch_0"' "$JOURNAL" || return 1
  [[ "$(count_verifies)" -ge 5 ]]
}

echo "== control run, no crash"
CONTROL_EXIT=0
node src/main.js control > "runs/$RUN_ID/control.log" 2>&1 || CONTROL_EXIT=$?
if [[ ! -f runs/control/fingerprint.txt ]]; then
  cat "runs/$RUN_ID/control.log" >&2
  echo "FAIL: control fingerprint was not written" >&2
  exit 1
fi
CONTROL=$(cat runs/control/fingerprint.txt)
echo "   control fingerprint: $CONTROL (process exit $CONTROL_EXIT, live gate may be red)"

echo "== crash run $RUN_ID"
node src/main.js run > "runs/$RUN_ID/stdout.log" 2>&1 &
PID=$!
echo "   started pid $PID"

# Never kill in the middle of a tool call. Wait for a complete verify batch, the runtime
# checkpoint, and successful durable journal entries. That creates a meaningful resume point.
i=0
while [[ "$i" -lt 1200 ]]; do
  if checkpoint_ready; then break; fi
  if ! kill -0 "$PID" 2>/dev/null; then
    echo "FAIL: run exited before a checkpointed verify batch" >&2
    cat "runs/$RUN_ID/stdout.log" >&2
    exit 1
  fi
  sleep 0.05
  i=$((i + 1))
done
if ! checkpoint_ready; then
  echo "FAIL: no completed checkpointed verify batch within 60 seconds" >&2
  exit 1
fi
BEFORE=$(count_verifies)
echo "   durable checkpoint has $BEFORE verified chunks"
kill -9 "$PID"
if wait "$PID" 2>/dev/null; then
  echo "FAIL: SIGKILL did not stop the run" >&2
  exit 1
fi

# Confirm the on-disk checkpoint and journal still agree after process death.
if ! checkpoint_ready; then
  echo "FAIL: checkpoint or completed journal entries were not durable at kill time" >&2
  exit 1
fi
echo "   process killed only after restore_batch_0 and verify_batch_0 were checkpointed"

if [[ "${EMPTY_RESUME_FRONTIER:-0}" == "1" ]]; then
  node - "$RUN_ID" <<'NODE'
const fs = require('node:fs');
const file = `runs/${process.argv[2]}/checkpoint.json`;
const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
if (saved.checkpoint.phase !== 'after_superstep' || saved.checkpoint.nextNodeIds.length === 0) {
  throw new Error('test expected a non-empty after-superstep frontier');
}
saved.checkpoint.nextNodeIds = [];
fs.writeFileSync(file, JSON.stringify(saved));
NODE
  echo "   regression mode: simulated an empty resume frontier"
fi

echo "== resume from the durable checkpoint"
RESUME_EXIT=0
node src/main.js resume > "runs/$RUN_ID/resume.log" 2>&1 || RESUME_EXIT=$?
tail -6 "runs/$RUN_ID/resume.log"

CRASHED=$(node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(r.fingerprint)' "runs/$RUN_ID/receipt.json")

# Every completed chunk in the checkpoint must be restored and verified exactly once,
# including after resume. Fingerprint equality alone would hide duplicate work.
node - "$RUN_ID" <<'NODE'
const fs = require('node:fs');
const runId = process.argv[2];
const rows = fs.readFileSync(`runs/${runId}/log.jsonl`, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const receipt = JSON.parse(fs.readFileSync(`runs/${runId}/receipt.json`, 'utf8'));
if (receipt.results.length !== receipt.chunksTotal || new Set(receipt.results.map(row => row.chunk)).size !== receipt.chunksTotal) {
  throw new Error(`partial receipt: ${receipt.results.length} of ${receipt.chunksTotal} verified`);
}
if (process.env.EMPTY_RESUME_FRONTIER === '1' && !rows.some(row => row.phase === 'resume-recovery')) {
  throw new Error('empty-frontier recovery did not run');
}
const resume = rows.findIndex(row => row.phase === 'resume');
if (resume < 0) throw new Error('resume marker missing');
for (let chunk = 1; chunk <= 5; chunk++) {
  for (const phase of ['restore', 'verify']) {
    const all = rows.filter(row => row.phase === phase && row.chunkId === chunk);
    const after = rows.slice(resume + 1).filter(row => row.phase === phase && row.chunkId === chunk);
    if (all.length !== 1 || after.length !== 0) {
      throw new Error(`${phase} chunk ${chunk} replayed or missing: total=${all.length}, afterResume=${after.length}`);
    }
  }
}
for (let chunk = 1; chunk <= 40; chunk++) {
  for (const phase of ['restore', 'verify']) {
    if (rows.filter(row => row.phase === phase && row.chunkId === chunk).length !== 1) {
      throw new Error(`${phase} chunk ${chunk} missing or repeated`);
    }
  }
}
const records = fs.readFileSync(`runs/${runId}/tool-journal/tool-journal-runtime.json`, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
for (const node of ['restore_batch_0', 'verify_batch_0']) {
  const matching = records.filter(row => row.metadata?.workflowNodeId === node);
  const started = matching.filter(row => row.status === 'started').length;
  const succeeded = matching.filter(row => row.status === 'succeeded').length;
  if (started !== 1 || succeeded !== 1) {
    throw new Error(`journal ${node} did not complete exactly once (started=${started}, succeeded=${succeeded})`);
  }
}
console.log('PASS: completed restore and verify batch 0 was journaled once and not replayed after resume');
console.log('PASS: all 40 chunks were restored and verified exactly once');
NODE

echo
echo "control fingerprint: $CONTROL"
echo "resumed fingerprint: $CRASHED"
if [[ "$CONTROL" != "$CRASHED" ]]; then
  echo "FAIL: fingerprints differ" >&2
  exit 1
fi
echo "PASS: control and resumed fingerprints match"
echo "resume exit code: $RESUME_EXIT (the planted damage should keep this receipt fail-closed)"
