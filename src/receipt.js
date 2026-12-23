import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SONAR_PROJECT_KEY } from "./sonar.js";

/**
 * @typedef {'ok' | 'corrupt' | 'drifted' | 'short'} ChunkStatus
 * @typedef {{ chunk: number, table: string, status: ChunkStatus }} ChunkResult
 * @typedef {{ killedAtChunk: number, resumedFromChunk: number } | null} CrashInfo
 * @typedef {{ total: number, caught: number }} MutationInfo
 * @typedef {{
 *   gate: string, project: string, branch: string, source: string, checkedAt: string,
 *   analysisAt: string, analysisId: string, revision: string, issuesTotal: number|null,
 *   findings: Array<{rule:string,severity:string,file:string,line:number|null,status:string}>,
 *   conditions: Array<{metric:string,status:string,actual:string,threshold:string}>, evidenceHash: string
 * }} SonarqubeInfo
 * @typedef {{ enabled:boolean, complete:boolean, roles:string[], handoffs:Array<{role:string,to:string,status:string}> }} AgentWorkflowInfo
 * @typedef {{
 *   runId: string, startedAt: string, endedAt: string, chunksTotal: number,
 *   results: ChunkResult[], rtoSeconds: number, fingerprint: string,
 *   controlFingerprint: string, commitSha: string, checkerHash: string,
 *   manifestDigest: string, fixtureSeed: number,
 *   crash: CrashInfo, mutation: MutationInfo,
 *   checkerSource: 'tirion' | 'unavailable', sonarqube: SonarqubeInfo, agentWorkflow: AgentWorkflowInfo
 * }} ReceiptInput
 * @typedef {{
 *   commitSha:string, checkerHash:string, manifestDigest:string, fixtureSeed:number,
 *   sonarProject:string, sonarBranch:string, sonarRevision:string
 * }} CurrentRunEvidence
 * @typedef {ReceiptInput & {
 *   schema: 1, failed: ChunkResult[], chunksOk: number, chunksFailed: number,
 *   fingerprintsMatch: boolean, decision: 'SAFE TO RELEASE' | 'DO NOT RELEASE'
 * }} Receipt
 */

const HASH_RE = /^[a-f0-9]{64}$/i;
const COMMIT_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

/**
 * Build a release receipt from a run's raw results and the evidence captured for that run.
 * @param {ReceiptInput} input
 * @param {CurrentRunEvidence} currentRunEvidence
 * @returns {Receipt}
 */
export function buildReceipt(input, currentRunEvidence) {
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
  receipt.decision = decide(receipt, currentRunEvidence);
  return receipt;
}

/**
 * Decide whether a receipt permits release. Missing current evidence is a refusal.
 * @param {Receipt} receipt
 * @param {CurrentRunEvidence} [currentRunEvidence]
 * @returns {'SAFE TO RELEASE' | 'DO NOT RELEASE'}
 */
export function decide(receipt, currentRunEvidence) {
  const evidenceMismatches = runEvidenceMismatches(receipt, currentRunEvidence);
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
    receipt.checkerSource === "tirion" &&
    evidenceMismatches.length === 0;
  return safe ? "SAFE TO RELEASE" : "DO NOT RELEASE";
}

/**
 * List one short human line per failing condition.
 * @param {Receipt} receipt
 * @param {CurrentRunEvidence} [currentRunEvidence]
 * @returns {string[]}
 */
export function reasonFor(receipt, currentRunEvidence) {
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
  reasons.push(...runEvidenceMismatches(receipt, currentRunEvidence));
  return reasons;
}

/**
 * Compare the evidence saved in the receipt with the values captured for this run.
 * @param {Receipt} receipt
 * @param {CurrentRunEvidence} [currentRunEvidence]
 * @returns {string[]}
 */
function runEvidenceMismatches(receipt, currentRunEvidence) {
  if (!currentRunEvidence || typeof currentRunEvidence !== "object") {
    return ["current run evidence is unavailable"];
  }
  const reasons = [];
  if (!COMMIT_RE.test(currentRunEvidence.commitSha ?? "") || receipt.commitSha !== currentRunEvidence.commitSha) {
    reasons.push("receipt commit does not match the current run");
  }
  if (!HASH_RE.test(currentRunEvidence.checkerHash ?? "") || receipt.checkerHash !== currentRunEvidence.checkerHash) {
    reasons.push("receipt checker hash does not match the current run");
  }
  if (!HASH_RE.test(currentRunEvidence.manifestDigest ?? "") || receipt.manifestDigest !== currentRunEvidence.manifestDigest) {
    reasons.push("receipt manifest digest does not match the current run");
  }
  if (!Number.isSafeInteger(currentRunEvidence.fixtureSeed) || receipt.fixtureSeed !== currentRunEvidence.fixtureSeed) {
    reasons.push("receipt fixture seed does not match the current run");
  }
  if (currentRunEvidence.sonarProject !== SONAR_PROJECT_KEY || receipt.sonarqube.project !== SONAR_PROJECT_KEY) {
    reasons.push("sonarqube project does not match the pinned project");
  }
  if (!/^[A-Za-z0-9_.\/-]{1,100}$/.test(currentRunEvidence.sonarBranch ?? "") || receipt.sonarqube.branch !== currentRunEvidence.sonarBranch) {
    reasons.push("sonarqube branch does not match the current run");
  }
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(receipt.sonarqube.analysisId ?? "") ||
      currentRunEvidence.sonarRevision !== currentRunEvidence.commitSha ||
      receipt.sonarqube.revision !== currentRunEvidence.commitSha) {
    reasons.push("sonarqube analysis revision does not match the current commit");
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
