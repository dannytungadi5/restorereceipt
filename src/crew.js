/**
 * The crew: three roles wired as one Omega workflow.
 *
 * The Restorer restores one chunk per step, the Verifier judges that chunk before the next
 * one starts, and the Scribe writes the morning report from what the two of them recorded.
 * Omega checkpoints the workflow after every superstep, so a chunk that is finished stays
 * finished when the process dies, and the hash chain in the log carries the same evidence.
 */
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import { renameSync, writeFileSync } from "node:fs";
import { appendToLog, chainStep } from "./fingerprint.js";
import { restoreChunk } from "./restore.js";
import { verifyChunk } from "./verify.js";

/**
 * @param {{
 *   manifest: { entries: Array<{id:number,table:string,file:string,sha256:string,rows:number}> },
 *   runId: string, dataDir: string, targetDir: string,
 *   check: (restored: object, entry: object) => string,
 *   logPath: string, checkpointPath: string,
 * }} opts
 */
export function buildCrew({ manifest, runId, dataDir, targetDir, check, logPath, checkpointPath }) {
  const state = {
    head: chainStep("restorereceipt-genesis", { chunkId: 0, digest: "", status: "genesis" }),
    results: /** @type {Array<{chunk:number,table:string,status:string,digest:string,rows:number|null}>} */ ([]),
    doneSet: new Set(),
    currentChunk: 0,
  };

  /** @type {Map<number, any>} */
  const byId = new Map(manifest.entries.map((e) => [e.id, e]));

  const restore = tool({
    name: "restore_chunk",
    description: "Restore one chunk of the dump into the target store, skipping chunks already done.",
    inputSchema: { from: "number", to: "number" },
    execute: ({ from, to }) => {
      const done = [];
      for (let chunkId = from; chunkId <= to; chunkId += 1) {
        const entry = byId.get(chunkId);
        if (!entry) continue;
        const out = restoreChunk({ entry, runId, dataDir, targetDir, doneSet: state.doneSet });
        state.doneSet.add(chunkId);
        state.currentChunk = chunkId;
        appendToLog(logPath, {
          ts: new Date().toISOString(),
          phase: "restore",
          chunkId,
          table: entry.table,
          status: out.status,
          idempotencyKey: out.idempotencyKey,
        });
        done.push(chunkId);
      }
      return { from, to, restored: done.length };
    },
  });

  const verify = tool({
    name: "verify_chunk",
    description: "Hash the restored chunk, compare it against the backup's manifest, and record the verdict.",
    inputSchema: { from: "number", to: "number" },
    execute: ({ from, to }) => {
      const verdicts = [];
      for (let chunkId = from; chunkId <= to; chunkId += 1) {
        const entry = byId.get(chunkId);
        if (!entry) continue;
        const result = verifyChunk({ entry, targetDir, check });
        state.results.push(result);
        state.head = chainStep(state.head, { chunkId, digest: result.digest, status: result.status });
        appendToLog(logPath, {
          ts: new Date().toISOString(),
          phase: "verify",
          chunkId,
          table: entry.table,
          status: result.status,
          digest: result.digest,
          head: state.head,
        });
        verdicts.push({ chunkId, status: result.status });
      }
      return { from, to, verdicts };
    },
  });

  // Chunks are worked in batches so the graph stays small; each chunk still gets its own
  // log line, its own hash-chain step and its own entry in the receipt.
  const BATCH = 5;
  const ids = manifest.entries.map((e) => e.id);
  const steps = [inputStep()];
  for (let i = 0; i < ids.length; i += BATCH) {
    const from = ids[i];
    const to = ids[Math.min(i + BATCH, ids.length) - 1];
    steps.push(toolStep(`restore_batch_${i / BATCH}`, "restore_chunk", { arguments: { from, to } }));
    steps.push(toolStep(`verify_batch_${i / BATCH}`, "verify_chunk", { arguments: { from, to } }));
  }
  const lastBatch = Math.ceil(ids.length / BATCH) - 1;
  steps.push(outputStep("final", { inputFrom: `nodes.verify_batch_${lastBatch}.content` }));

  const workflow = defineWorkflow({ id: "restorereceipt", name: "Restore receipt", steps }).workflow;

  const onEvent = (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    writeFileSync(`${checkpointPath}.tmp`, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }));
    renameSync(`${checkpointPath}.tmp`, checkpointPath);
    appendToLog(logPath, {
      ts: new Date().toISOString(),
      phase: "checkpoint",
      superstep: event.checkpoint.superstep,
      completed: event.checkpoint.completedNodeIds.length,
      next: event.checkpoint.nextNodeIds,
      head: state.head,
    });
  };

  const tools = new ToolRegistry();
  tools.register(restore);
  tools.register(verify);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  const runner = new AgentWorkflowRunner({ runtime, agents: [], onEvent, maxSupersteps: 500 });

  return { workflow, runner, state };
}
