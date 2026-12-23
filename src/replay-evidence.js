import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolveWithin } from "./path-safety.js";

const HASH_RE = /^[a-f0-9]{64}$/i;
const HANDOFF_ROLES = ["sonar_audit", "tirion_handoff", "receipt_handoff"];
const HANDOFF_TARGETS = ["tirion_handoff", "receipt_handoff", "run receipt"];

export const HANDOFF_GENESIS = createHash("sha256").update("restorereceipt-handoff-genesis").digest("hex");
export const CHECKPOINT_GENESIS = createHash("sha256").update("restorereceipt-checkpoint-genesis").digest("hex");

function hasRunIdentity(identity) {
  return Boolean(identity && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(identity.commitSha ?? "") &&
    Number.isSafeInteger(identity.fixtureSeed) && identity.fixtureSeed >= 0 &&
    HASH_RE.test(identity.checkerHash ?? ""));
}

function matchesRunIdentity(actual, expected) {
  return hasRunIdentity(actual) && (!expected || (
    actual.commitSha === expected.commitSha &&
    actual.fixtureSeed === expected.fixtureSeed &&
    actual.checkerHash === expected.checkerHash
  ));
}

function hashJson(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function handoffEntry(previousHash, record) {
  const content = {
    role: record.role,
    to: record.to,
    status: record.status,
    inputHash: record.inputHash,
    outputHash: record.outputHash,
    runIdentity: record.runIdentity,
  };
  return {
    handoffPrevHash: previousHash,
    handoffHash: hashJson({ previousHash, ...content }),
  };
}

export function validateHandoffs(records, expectedIdentity) {
  let previousHash = HANDOFF_GENESIS;
  let valid = true;
  const roles = [];
  for (const record of records) {
    const index = HANDOFF_ROLES.indexOf(record.role);
    if (index !== roles.length || record.to !== HANDOFF_TARGETS[index] ||
        !["succeeded", "error", "failed", "unknown"].includes(record.status) ||
        !HASH_RE.test(record.inputHash ?? "") || !HASH_RE.test(record.outputHash ?? "") ||
        !matchesRunIdentity(record.runIdentity, expectedIdentity)) {
      valid = false;
      break;
    }
    const expected = handoffEntry(previousHash, record);
    if (record.handoffPrevHash !== previousHash || record.handoffHash !== expected.handoffHash) {
      valid = false;
      break;
    }
    previousHash = expected.handoffHash;
    roles.push(record.role);
  }
  const complete = valid && HANDOFF_ROLES.every((role, index) => roles[index] === role) && records.every((item) => item.status === "succeeded");
  return { valid, complete, head: previousHash, roles };
}

export function readHandoffRecords(logPath, expectedIdentity, baseDir) {
  const records = readLogRows(logPath, baseDir).filter((row) => row.phase === "agent-handoff");
  const result = validateHandoffs(records, expectedIdentity);
  if (!result.valid) throw new Error("handoff evidence chain is invalid; refusing to continue");
  return records;
}

export function readHandoffChainHead(logPath, expectedIdentity, baseDir) {
  return validateHandoffs(readHandoffRecords(logPath, expectedIdentity, baseDir), expectedIdentity).head;
}

export function checkpointEntry(previousHash, summary) {
  return {
    checkpointPrevHash: previousHash,
    checkpointHash: hashJson({ previousHash, summary }),
  };
}

export function validateCheckpointChain(logPath, saved, expectedIdentity, baseDir) {
  const rows = readLogRows(logPath, baseDir);
  const checkpoints = rows.filter((row) => row.phase === "checkpoint");
  if (checkpoints.length === 0) throw new Error("checkpoint evidence chain is missing; refusing to resume");
  let previousHash = CHECKPOINT_GENESIS;
  let lastSummary = null;
  for (const row of checkpoints) {
    const summary = row.checkpointSummary;
    const expected = checkpointEntry(previousHash, summary);
    if (!summary || !HASH_RE.test(summary.workflowInputHash ?? "") || !matchesRunIdentity(summary.runIdentity, expectedIdentity) || row.checkpointPrevHash !== previousHash || row.checkpointHash !== expected.checkpointHash) {
      throw new Error("checkpoint evidence chain is invalid; refusing to resume");
    }
    previousHash = expected.checkpointHash;
    lastSummary = summary;
  }
  if (saved?.checkpointChain?.previousHash !== checkpoints.at(-1).checkpointPrevHash ||
      saved?.checkpointChain?.hash !== previousHash ||
      JSON.stringify(saved?.checkpointChain?.summary) !== JSON.stringify(lastSummary) ||
      saved?.workflowRunId !== lastSummary?.workflowRunId ||
      saved?.checkpoint?.superstep !== lastSummary?.superstep ||
      JSON.stringify(saved?.checkpoint?.completedNodeIds) !== JSON.stringify(lastSummary?.completedNodeIds) ||
      JSON.stringify(saved?.checkpoint?.nextNodeIds) !== JSON.stringify(lastSummary?.nextNodeIds) ||
      lastSummary?.workflowInputHash !== hashJson(saved?.checkpoint?.state?.input ?? null)) {
    throw new Error("saved checkpoint does not match the checked checkpoint chain; refusing to resume");
  }
  return previousHash;
}

export function readCheckpointChainHead(logPath, expectedIdentity, baseDir) {
  const checkpoints = readLogRows(logPath, baseDir).filter((row) => row.phase === "checkpoint");
  if (checkpoints.length === 0) return CHECKPOINT_GENESIS;
  let previousHash = CHECKPOINT_GENESIS;
  for (const row of checkpoints) {
    const expected = checkpointEntry(previousHash, row.checkpointSummary);
    if (!HASH_RE.test(row.checkpointSummary?.workflowInputHash ?? "") || !matchesRunIdentity(row.checkpointSummary?.runIdentity, expectedIdentity) || row.checkpointPrevHash !== previousHash || row.checkpointHash !== expected.checkpointHash) {
      throw new Error("checkpoint evidence chain is invalid; refusing to continue");
    }
    previousHash = expected.checkpointHash;
  }
  return previousHash;
}

export function checkpointLastVerifiedChunk(checkpoint, manifest, verifiedSet, batchSize = 5) {
  const completed = new Set(checkpoint?.completedNodeIds ?? []);
  const verified = [];
  for (const nodeId of completed) {
    const batch = /^verify_batch_(\d+)$/.exec(nodeId);
    if (batch) {
      const start = Number(batch[1]) * batchSize;
      for (const entry of manifest.entries.slice(start, start + batchSize)) {
        if (verifiedSet.has(entry.id)) verified.push(Number(entry.id));
      }
      continue;
    }
    const recovery = /^verify_remaining_(\d+)$/.exec(nodeId);
    if (recovery && verifiedSet.has(Number(recovery[1]))) verified.push(Number(recovery[1]));
  }
  return verified.length ? Math.max(...verified) : null;
}

export function readLogRows(path, baseDir) {
  const safePath = resolveWithin(baseDir, path, "run evidence log");
  if (!existsSync(safePath)) return [];
  return readFileSync(safePath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
