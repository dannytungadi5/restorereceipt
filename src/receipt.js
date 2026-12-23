import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * @typedef {'ok' | 'corrupt' | 'drifted' | 'short'} ChunkStatus
 * @typedef {{ chunk: number, table: string, status: ChunkStatus }} ChunkResult
 * @typedef {{ killedAtChunk: number, resumedFromChunk: number } | null} CrashInfo
 * @typedef {{ total: number, caught: number }} MutationInfo
 * @typedef {{
 *   gate: string, project: string, branch: string, source: string, checkedAt: string,
 *   analysisAt: string, issuesTotal: number|null, findings: Array<{rule:string,severity:string,file:string,line:number|null,status:string}>,
 *   conditions: Array<{metric:string,status:string,actual:string,threshold:string}>, evidenceHash: string
 * }} SonarqubeInfo
 * @typedef {{ enabled:boolean, complete:boolean, roles:string[], handoffs:Array<{role:string,to:string,status:string}> }} AgentWorkflowInfo
 * @typedef {{
 *   runId: string, startedAt: string, endedAt: string, chunksTotal: number,
 *   results: ChunkResult[], rtoSeconds: number, fingerprint: string,
 *   controlFingerprint: string, crash: CrashInfo, mutation: MutationInfo,
 *   checkerSource: 'tirion' | 'unavailable', sonarqube: SonarqubeInfo, agentWorkflow: AgentWorkflowInfo
 * }} ReceiptInput
 * @typedef {ReceiptInput & {
 *   schema: 1, failed: ChunkResult[], chunksOk: number, chunksFailed: number,
 *   fingerprintsMatch: boolean, decision: 'SAFE TO RELEASE' | 'DO NOT RELEASE'
 * }} Receipt
 */

/**
 * Build a release receipt from a run's raw results.
 * @param {ReceiptInput} input
 * @returns {Receipt}
 */
export function buildReceipt(input) {
  const failed = input.results
    .filter((r) => r.status !== "ok")
    .map(({ chunk, table, status }) => ({ chunk, table, status }));
  const receipt = {
    schema: /** @type {const} */ (1),
    ...input,
    failed,
    chunksOk: input.results.length - failed.length,
    chunksFailed: failed.length,
    fingerprintsMatch: input.fingerprint === input.controlFingerprint,
    decision: "DO NOT RELEASE",
  };
  receipt.decision = decide(receipt);
  return receipt;
}

/**
 * Decide whether a receipt permits release.
 * @param {Receipt} receipt
 * @returns {'SAFE TO RELEASE' | 'DO NOT RELEASE'}
 */
export function decide(receipt) {
  const safe =
    receipt.results.length === receipt.chunksTotal &&
    new Set(receipt.results.map((result) => result.chunk)).size === receipt.chunksTotal &&
    receipt.chunksFailed === 0 &&
    receipt.fingerprintsMatch === true &&
    receipt.mutation.total > 0 &&
    receipt.mutation.caught === receipt.mutation.total &&
    receipt.sonarqube.gate === "PASSED" &&
    receipt.sonarqube.issuesTotal !== null &&
    receipt.agentWorkflow.enabled === true &&
    receipt.agentWorkflow.complete === true &&
    receipt.checkerSource === "tirion";
  return safe ? "SAFE TO RELEASE" : "DO NOT RELEASE";
}

/**
 * List one short human line per failing condition.
 * @param {Receipt} receipt
 * @returns {string[]}
 */
export function reasonFor(receipt) {
  const reasons = [];
  if (receipt.results.length !== receipt.chunksTotal) {
    reasons.push(`verified ${receipt.results.length} of ${receipt.chunksTotal} chunks`);
  }
  reasons.push(...receipt.failed.map((r) => `chunk ${r.chunk} (${r.table}) ${r.status}`));
  if (!receipt.fingerprintsMatch) reasons.push("fingerprint does not match control");
  if (receipt.mutation.total <= 0) reasons.push("mutation set was not run");
  else if (receipt.mutation.caught !== receipt.mutation.total) {
    reasons.push(`mutation caught ${receipt.mutation.caught}/${receipt.mutation.total}`);
  }
  if (receipt.sonarqube.gate !== "PASSED") {
    reasons.push(`sonarqube gate ${receipt.sonarqube.gate} (${receipt.sonarqube.project})`);
  }
  if (receipt.sonarqube.issuesTotal === null) {
    reasons.push("sonarqube issue list unavailable");
  }
  if (!receipt.agentWorkflow.enabled || !receipt.agentWorkflow.complete) reasons.push("registered workflow roles or handoffs are incomplete");
  if (receipt.checkerSource !== "tirion") {
    reasons.push(`checker source ${receipt.checkerSource}`);
  }
  return reasons;
}

/**
 * Write a receipt as pretty-printed JSON and return the file path.
 * @param {string} dir
 * @param {Receipt} receipt
 * @returns {string}
 */
export function writeReceipt(dir, receipt) {
  if (receipt.results.length !== receipt.chunksTotal ||
      new Set(receipt.results.map((result) => result.chunk)).size !== receipt.chunksTotal) {
    throw new Error(`refusing to write an incomplete receipt: verified ${new Set(receipt.results.map((result) => result.chunk)).size} of ${receipt.chunksTotal} chunks`);
  }
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "receipt.json");
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
  return path;
}
