#!/usr/bin/env bash
# Run a bounded unattended shift. CONTINUE_SHIFT=1 resumes from the state artifact written
# by the prior leg; completed passes are never renumbered or started again.
set -euo pipefail
cd "$(dirname "$0")/.." || exit 1

HOURS=${1:-6}
CONTINUE_SHIFT=${CONTINUE_SHIFT:-0}
PASS_INTERVAL_SECONDS=${PASS_INTERVAL_SECONDS:-900}
SECONDS_TOTAL=$(awk -v h="$HOURS" 'BEGIN{if(h+0<=0) exit 1; printf "%d", h*3600}') || {
  echo "hours must be positive" >&2
  exit 2
}
if [[ ! "$CONTINUE_SHIFT" =~ ^[01]$ || ! "$PASS_INTERVAL_SECONDS" =~ ^[0-9]+$ ]]; then
  echo "invalid continuation or interval setting" >&2
  exit 2
fi

mkdir -p runs/shift-state
STATE=runs/shift-state/state.json
LOG=${NIGHT_SHIFT_LOG:-runs/night-shift.log}
LOG=$(node --input-type=module - "$PWD" "$LOG" <<'NODE'
import { resolveWithin } from "./src/path-safety.js";
try {
  console.log(resolveWithin(process.argv[2], process.argv[3], "night shift log"));
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
NODE
) || { echo "refusing night shift log path" >&2; exit 2; }
log_line() { printf '%s\n' "$*" | tee -a "$LOG"; }
now_epoch=$(date +%s)
SHIFT_COMMIT_SHA=$(git rev-parse HEAD)
if [[ ! "$SHIFT_COMMIT_SHA" =~ ^[a-f0-9]{40}$ ]]; then
  echo "could not resolve the checked-out commit" >&2
  exit 2
fi
if [[ -n "${GITHUB_SHA:-}" && "${GITHUB_SHA,,}" != "$SHIFT_COMMIT_SHA" ]]; then
  echo "checked-out HEAD does not match GITHUB_SHA; refusing to continue" >&2
  exit 2
fi

if [[ "$CONTINUE_SHIFT" -eq 1 ]]; then
  if [[ ! -f "$STATE" ]]; then
    echo "continuation requested but the shift state artifact is missing" >&2
    exit 2
  fi
  state_values=$(node --input-type=module - "$STATE" "$PWD" <<'NODE'
import fs from "node:fs";
import { resolveWithin } from "./src/path-safety.js";
const projectRoot = process.argv[3];
const statePath = resolveWithin(projectRoot, process.argv[2], "shift state file");
const s = JSON.parse(fs.readFileSync(statePath, "utf8"));
const safeRunId = value => {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value)) return false;
  try {
    resolveWithin(projectRoot, `runs/${value}`, "shift run directory");
    return true;
  } catch {
    return false;
  }
};
if (s.schema !== 2 || !safeRunId(s.shiftId) || !Number.isInteger(s.nextPass) || s.nextPass < 1 ||
    !(s.activeRunId === null || s.activeRunId === undefined || safeRunId(s.activeRunId)) ||
    !Number.isSafeInteger(s.activeSeed) || s.activeSeed < 0 ||
    !/^[a-f0-9]{64}$/i.test(s.activeManifestDigest ?? '') ||
    !/^[a-f0-9]{64}$/i.test(s.activeCheckerHash ?? '') ||
    !/^[a-f0-9]{40}$/i.test(s.commitSha ?? '')) throw new Error('invalid shift state or missing recorded run identity');
for (const value of [s.shiftId, s.startedAt, s.nextPass, s.activeRunId ?? '', s.activeSeed ?? '', s.completedSeconds ?? 0, s.segment ?? 0, s.commitSha ?? '', s.activeManifestDigest ?? '', s.activeCheckerHash ?? '']) console.log(value);
NODE
  ) || { echo "invalid shift state or path; refusing to continue" >&2; exit 2; }
  mapfile -t values <<< "$state_values"
  SHIFT_ID=${values[0]}
  SHIFT_STARTED_AT=${values[1]}
  PASS=${values[2]}
  ACTIVE_RUN_ID=${values[3]}
  ACTIVE_SEED=${values[4]}
  COMPLETED_SECONDS=${values[5]}
  SEGMENT=${values[6]}
  SAVED_COMMIT_SHA=${values[7]}
  ACTIVE_MANIFEST_DIGEST=${values[8]}
  ACTIVE_CHECKER_HASH=${values[9]}
  if [[ "$SAVED_COMMIT_SHA" != "$SHIFT_COMMIT_SHA" ]]; then
    echo "shift commit does not match the checked-out commit; refusing to continue" >&2
    exit 2
  fi
  if [[ ! -f fixture/data/manifest.json ]]; then
    echo "continuation requested but the fixture manifest is missing; refusing to continue" >&2
    exit 2
  fi
  if [[ ! -f src/generated/check-chunk.js ]]; then
    echo "continuation requested but the committed checker file is missing; refusing to continue" >&2
    exit 2
  fi
  saved_manifest_digest=$(sha256sum fixture/data/manifest.json | cut -d' ' -f1)
  saved_checker_hash=$(sha256sum src/generated/check-chunk.js | cut -d' ' -f1)
  saved_fixture_seed=$(node -e 'const m=JSON.parse(require("node:fs").readFileSync("fixture/data/manifest.json","utf8"));if(!Number.isSafeInteger(m.seed))process.exit(2);console.log(m.seed)')
  if [[ "$saved_fixture_seed" != "$ACTIVE_SEED" || "$saved_manifest_digest" != "$ACTIVE_MANIFEST_DIGEST" || "$saved_checker_hash" != "$ACTIVE_CHECKER_HASH" ]]; then
    echo "shift fixture or checker identity differs from the recorded state; refusing to continue" >&2
    exit 2
  fi
else
  SHIFT_ID="night-$(date +%Y%m%dT%H%M%S)-$$"
  SHIFT_STARTED_AT=$(date -Is)
  PASS=1
  ACTIVE_RUN_ID=""
  ACTIVE_SEED=0
  ACTIVE_MANIFEST_DIGEST=""
  ACTIVE_CHECKER_HASH=""
  SAVED_COMMIT_SHA="$SHIFT_COMMIT_SHA"
  COMPLETED_SECONDS=0
  SEGMENT=0
fi

write_state() {
  SHIFT_STATE="$STATE" SHIFT_ID="$SHIFT_ID" SHIFT_STARTED_AT="$SHIFT_STARTED_AT" \
    NEXT_PASS="$PASS" ACTIVE_RUN_ID="$ACTIVE_RUN_ID" ACTIVE_SEED="$ACTIVE_SEED" \
    ACTIVE_MANIFEST_DIGEST="$ACTIVE_MANIFEST_DIGEST" ACTIVE_CHECKER_HASH="$ACTIVE_CHECKER_HASH" \
    SHIFT_COMMIT_SHA="$SHIFT_COMMIT_SHA" COMPLETED_SECONDS="$COMPLETED_SECONDS" SEGMENT="$SEGMENT" node <<'NODE'
const fs = require('node:fs');
const path = process.env.SHIFT_STATE;
const value = {
  schema: 2,
  shiftId: process.env.SHIFT_ID,
  startedAt: process.env.SHIFT_STARTED_AT,
  nextPass: Number(process.env.NEXT_PASS),
  activeRunId: process.env.ACTIVE_RUN_ID || null,
  activeSeed: Number(process.env.ACTIVE_SEED),
  activeManifestDigest: process.env.ACTIVE_MANIFEST_DIGEST || null,
  activeCheckerHash: process.env.ACTIVE_CHECKER_HASH || null,
  commitSha: process.env.SHIFT_COMMIT_SHA,
  completedSeconds: Number(process.env.COMPLETED_SECONDS),
  segment: Number(process.env.SEGMENT),
  updatedAt: new Date().toISOString(),
};
const temporary = `${path}.tmp`;
fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
fs.renameSync(temporary, path);
NODE
}

SEGMENT=$((SEGMENT + 1))
SEGMENT_STARTED=$(date +%s)
SEGMENT_END=$((SEGMENT_STARTED + SECONDS_TOTAL))
write_state
log_line "$(date -Is) shift ${SHIFT_ID} segment ${SEGMENT} start, ${HOURS}h, next pass ${PASS}"

while [[ "$(date +%s)" -lt "$SEGMENT_END" ]]; do
  seed=$(( (PASS % 40) + 1 ))
  export FIXTURE_SEED="$seed"
  resuming=0
  crew_pass=1
  crew_mode="Omega crew"

  if [[ -n "$ACTIVE_RUN_ID" && -f "runs/$ACTIVE_RUN_ID/checkpoint.json" ]]; then
    resuming=1
    seed="$ACTIVE_SEED"
    export FIXTURE_SEED="$seed"
    RUN_ID="$ACTIVE_RUN_ID"
    export RUN_ID
    if [[ ! -f fixture/data/manifest.json ]]; then
      echo "checkpoint exists but the fixture artifact is missing; refusing to resume" >&2
      exit 2
    fi
    saved_seed=$(node -e 'const m=require("node:fs").readFileSync("fixture/data/manifest.json","utf8");console.log(JSON.parse(m).seed)')
    if [[ "$saved_seed" != "$ACTIVE_SEED" ]]; then
      echo "checkpoint fixture seed does not match shift state; refusing to resume" >&2
      exit 2
    fi
    log_line "$(date -Is) pass ${PASS} seed ${seed} resume ${RUN_ID} from artifact checkpoint, ${crew_mode}"
  else
    if [[ -n "$ACTIVE_RUN_ID" ]]; then
      log_line "$(date -Is) pass ${PASS} prior attempt had no checkpoint; starting a fresh attempt for the same pass"
      ACTIVE_RUN_ID=""
    fi
    RUN_ID="${SHIFT_ID}-p${PASS}"
    export RUN_ID
    # If an earlier attempt stopped before its first durable checkpoint, start in a fresh
    # run folder to avoid inheriting an incomplete tool-journal claim.
    if [[ -e "runs/$RUN_ID" ]]; then
      RUN_ID="${RUN_ID}-retry-$(date +%H%M%S)"
    fi
    log_line "$(date -Is) pass ${PASS} seed ${seed} start ${RUN_ID}, ${crew_mode}"
    rm -rf fixture/data
    node -e "import('./src/fixture.js').then(m=>m.makeFixture({seed:${seed},chunks:40,outDir:'fixture/data'}))" 2>&1 | tee -a "$LOG"
    if [[ $((PASS % 2)) -eq 1 ]]; then
      node scripts/plant-corruptions.mjs 2>&1 | tee -a "$LOG"
    fi
    export CLEAN_FIXTURE=1
    # Compare this pass against a control run from the exact same fixture.
    rm -rf runs/control
    control_exit=0
    FIXTURE_SEED="$seed" node src/main.js control 2>&1 | tee -a "$LOG" || control_exit=$?
    if [[ "$control_exit" -ne 0 || ! -f runs/control/fingerprint.json ]]; then
      echo "control run did not produce a valid fingerprint; leaving shift state for recovery" >&2
      exit 1
    fi
    mapfile -t run_identity < <(node - runs/control/fingerprint.json <<'NODE'
const fs = require('node:fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
for (const field of ['commitSha', 'manifestDigest', 'checkerHash', 'fixtureSeed']) console.log(value[field] ?? '');
NODE
    )
    if [[ "${run_identity[0]}" != "$SHIFT_COMMIT_SHA" || "${run_identity[1]}" == "" || "${run_identity[2]}" == "" || "${run_identity[3]}" != "$seed" ]]; then
      echo "control identity does not match the checked-out commit and run seed" >&2
      exit 2
    fi
    ACTIVE_RUN_ID="$RUN_ID"
    ACTIVE_SEED="$seed"
    ACTIVE_MANIFEST_DIGEST=${run_identity[1]}
    ACTIVE_CHECKER_HASH=${run_identity[2]}
    write_state
  fi

  export CLEAN_FIXTURE=1
  mutation_exit=0
  node src/main.js mutation 2>&1 | tee -a "$LOG" || mutation_exit=$?
  if [[ "$mutation_exit" -ne 0 ]]; then
    log_line "$(date -Is) pass ${PASS} refused: mutation set did not pass"
    exit "$mutation_exit"
  fi

  run_exit=0
  if [[ "$PASS" -eq 1 ]]; then
    if [[ "$resuming" -eq 1 ]]; then
      ENABLE_CREW_AGENTS=1 RUN_ID="$RUN_ID" node src/main.js resume 2>&1 | tee -a "$LOG" || run_exit=$?
    else
      ENABLE_CREW_AGENTS=1 RUN_ID="$RUN_ID" node src/main.js run 2>&1 | tee -a "$LOG" || run_exit=$?
    fi
  elif [[ "$crew_pass" -eq 1 ]]; then
    if [[ "$resuming" -eq 1 ]]; then
      ENABLE_CREW_AGENTS=1 RUN_ID="$RUN_ID" node src/main.js resume 2>&1 | tee -a "$LOG" || run_exit=$?
    else
      ENABLE_CREW_AGENTS=1 RUN_ID="$RUN_ID" node src/main.js run 2>&1 | tee -a "$LOG" || run_exit=$?
    fi
  elif [[ "$resuming" -eq 1 ]]; then
    RUN_ID="$RUN_ID" node src/main.js resume 2>&1 | tee -a "$LOG" || run_exit=$?
  else
    RUN_ID="$RUN_ID" node src/main.js run 2>&1 | tee -a "$LOG" || run_exit=$?
  fi
  if [[ ! -f "runs/$RUN_ID/receipt.json" ]]; then
    log_line "$(date -Is) pass ${PASS} did not finish; checkpoint/state retained for continuation"
    exit "${run_exit:-1}"
  fi
  fp=$(node -e "try{const r=require('./runs/${RUN_ID}/receipt.json');console.log(r.decision+' fingerprint='+r.fingerprint+' failed='+r.chunksFailed)}catch(e){console.log('no-receipt')}" 2>/dev/null)
  log_line "$(date -Is) pass ${PASS} seed ${seed} exit ${run_exit} ${fp}"
  ACTIVE_RUN_ID=""
  PASS=$((PASS + 1))
  write_state

  now_epoch=$(date +%s)
  remaining=$((SEGMENT_END - now_epoch))
  if [[ "$remaining" -gt 0 && "$PASS_INTERVAL_SECONDS" -gt 0 ]]; then
    delay=$PASS_INTERVAL_SECONDS
    if [[ "$delay" -gt "$remaining" ]]; then delay=$remaining; fi
    sleep "$delay"
  fi
done

SEGMENT_SECONDS=$(( $(date +%s) - SEGMENT_STARTED ))
COMPLETED_SECONDS=$((COMPLETED_SECONDS + SEGMENT_SECONDS))
write_state
log_line "$(date -Is) shift ${SHIFT_ID} segment ${SEGMENT} end, seconds ${SEGMENT_SECONDS}, completed passes $((PASS - 1)), next pass ${PASS}"
