import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHECKPOINT_GENESIS, HANDOFF_GENESIS, checkpointEntry, checkpointLastVerifiedChunk, handoffEntry, validateCheckpointChain, validateHandoffs } from "../src/replay-evidence.js";

const roles = ["sonar_audit", "tirion_handoff", "receipt_handoff"];
const targets = ["tirion_handoff", "receipt_handoff", "run receipt"];
const runIdentity = { commitSha: "a".repeat(40), fixtureSeed: 1, checkerHash: "b".repeat(64) };
const handoffs = [];
let handoffHead = HANDOFF_GENESIS;
for (let index = 0; index < roles.length; index += 1) {
  const record = { role: roles[index], to: targets[index], status: "succeeded", inputHash: String(index + 1).repeat(64), outputHash: String(index + 4).repeat(64), runIdentity };
  const chain = handoffEntry(handoffHead, record);
  handoffs.push({ ...record, ...chain });
  handoffHead = chain.handoffHash;
}

test("handoff chain validates ordered, linked evidence and refuses tampering", () => {
  assert.deepEqual(validateHandoffs(handoffs, runIdentity), { valid: true, complete: true, head: handoffHead, roles });
  const changed = handoffs.map((record) => ({ ...record }));
  changed[1].outputHash = "f".repeat(64);
  assert.equal(validateHandoffs(changed, runIdentity).valid, false);
  assert.equal(validateHandoffs(handoffs.slice(0, 2), runIdentity).complete, false);
  assert.equal(validateHandoffs(handoffs, { ...runIdentity, checkerHash: "c".repeat(64) }).valid, false);
});

test("killed chunk comes from verified nodes in the durable checkpoint", () => {
  const manifest = { entries: Array.from({ length: 10 }, (_, index) => ({ id: index + 1 })) };
  const verified = new Set([1, 2, 3, 4, 5, 6]);
  assert.equal(checkpointLastVerifiedChunk({ completedNodeIds: ["restore_batch_0", "verify_batch_0"] }, manifest, verified), 5);
  assert.equal(checkpointLastVerifiedChunk({ completedNodeIds: ["verify_remaining_6"] }, manifest, verified), 6);
  assert.equal(checkpointLastVerifiedChunk({ completedNodeIds: ["restore_batch_0"] }, manifest, verified), null);
});

test("checkpoint replay requires the final saved checkpoint to match the chained log", () => {
  const root = mkdtempSync(join(tmpdir(), "checkpoint-chain-"));
  const path = join(root, "log.jsonl");
  try {
    const workflowInput = { startedAt: "now", sonarqubeWorkflowInput: JSON.stringify({ gate: "PASSED" }) };
    const summary = {
      workflowRunId: "workflow-1",
      superstep: 4,
      completedNodeIds: ["restore_batch_0", "verify_batch_0"],
      nextNodeIds: ["restore_batch_1"],
      stateHead: "a".repeat(64),
      workflowInputHash: createHash("sha256").update(JSON.stringify(workflowInput)).digest("hex"),
      runIdentity,
      plan: { kind: "full" },
    };
    const chain = checkpointEntry(CHECKPOINT_GENESIS, summary);
    writeFileSync(path, `${JSON.stringify({ phase: "checkpoint", checkpointSummary: summary, ...chain })}\n`);
    const saved = {
      workflowRunId: summary.workflowRunId,
      checkpoint: { superstep: summary.superstep, completedNodeIds: summary.completedNodeIds, nextNodeIds: summary.nextNodeIds, state: { input: workflowInput } },
      checkpointChain: { previousHash: chain.checkpointPrevHash, hash: chain.checkpointHash, summary },
    };
    assert.equal(validateCheckpointChain(path, saved, runIdentity, root), chain.checkpointHash);
    const changedInput = { ...saved, checkpoint: { ...saved.checkpoint, state: { input: { ...workflowInput, sonarqubeWorkflowInput: "changed" } } } };
    assert.throws(() => validateCheckpointChain(path, changedInput, runIdentity, root), /does not match the checked checkpoint chain/);
  const changed = { ...saved, checkpointChain: { ...saved.checkpointChain, hash: "0".repeat(64) } };
    assert.throws(() => validateCheckpointChain(path, changed, runIdentity, root), /does not match the checked checkpoint chain/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
