import { mkdirSync, writeFileSync } from "node:fs";
import { resolveWithin } from "./path-safety.js";
import { classifyMutationEvidence } from "./mutation-evidence.js";
import { SONAR_PROJECT_KEY } from "./sonar.js";

/**
 * @typedef {'ok' | 'corrupt' | 'drifted' | 'short'} ChunkStatus
 * @typedef {{ chunk: number, table: string, status: ChunkStatus, error?: string }} ChunkResult
 * @typedef {{ killedAtChunk: number|null, resumedFromChunk: number } | null} CrashInfo
 * @typedef {{ total: number, caught: number, commitSha:string, runId:string, checkerHash:string,
 *   runFixtureIdentity:string, mutationFixture:{seed:number,chunks:number,manifestDigest:string,identity:string},
 *   detail:Array<{chunk:number,kind:string,status:string,expectedStatus:string,caught:boolean}> }} MutationInfo
 * @typedef {{
 *   gate: string, project: string, branch: string, source: string, checkedAt: string,
 *   analysisAt: string, analysisId: string, revision: string, issuesTotal: number|null,
 *   findings: Array<{rule:string,severity:string,file:string,line:number|null,status:string}>,
 *   conditions: Array<{metric:string,status:string,actual:string,threshold:string}>, evidenceHash: string
 * }} SonarqubeInfo
 * @typedef {{ enabled:boolean, complete:boolean, chainValid:boolean, roles:string[], handoffs:Array<{role:string,to:string,status:string,inputHash:string,outputHash:string,runIdentity:{commitSha:string,fixtureSeed:number,checkerHash:string},handoffPrevHash:string,handoffHash:string}> }} AgentWorkflowInfo
 * @typedef {{ path:string, source:'tirion'|'committed'|'unavailable', loadedHash:string, committedHash:string, byteIdentical:boolean }} CheckerArtifactInfo
 * @typedef {{
 *   runId: string, startedAt: string, endedAt: string, chunksTotal: number,
 *   results: ChunkResult[], rtoSeconds: number, fingerprint: string,
 *   controlFingerprint: string, commitSha: string, checkerHash: string,
 *   manifestDigest: string, fixtureSeed: number, fixtureIdentity:string,
 *   checkerArtifact: CheckerArtifactInfo,
 *   crash: CrashInfo, mutation: MutationInfo,
 *   checkerSource: 'tirion' | 'committed' | 'unavailable', sonarqube: SonarqubeInfo, agentWorkflow: AgentWorkflowInfo
 * }} ReceiptInput
 * @typedef {{
 *   commitSha:string, checkerHash:string, committedCheckerHash:string, checkerSource:string,
 *   checkerArtifactMatch:boolean, manifestDigest:string, fixtureSeed:number, fixtureIdentity:string,
 *   runId:string, sonarProject:string, sonarBranch:string, sonarRevision:string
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
    .map(({ chunk, table, status, error }) => error ? { chunk, table, status, error } : { chunk, table, status });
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
    Number.isSafeInteger(receipt.chunksTotal) && receipt.chunksTotal > 0 &&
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
    receipt.agentWorkflow.chainValid === true &&
    ["tirion", "committed"].includes(receipt.checkerSource) &&
    receipt.checkerArtifact?.byteIdentical === true &&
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
  if (!Number.isSafeInteger(receipt.chunksTotal) || receipt.chunksTotal <= 0) {
    reasons.push("chunk total must be a positive integer");
  }
  if (receipt.results.length !== receipt.chunksTotal) {
    reasons.push(`verified ${receipt.results.length} of ${receipt.chunksTotal} chunks`);
  }
  reasons.push(...receipt.failed.map((r) => `chunk ${r.chunk} (${r.table}) ${r.status}${r.error ? `: ${r.error}` : ""}`));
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
  if (!receipt.agentWorkflow.enabled || !receipt.agentWorkflow.complete || !receipt.agentWorkflow.chainValid) reasons.push("registered workflow roles, handoffs, or handoff chain are incomplete");
  if (!['tirion', 'committed'].includes(receipt.checkerSource)) {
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
  if (!receipt.checkerArtifact?.byteIdentical ||
      receipt.checkerArtifact.source !== receipt.checkerSource ||
      receipt.checkerArtifact.loadedHash !== receipt.checkerHash ||
      receipt.checkerArtifact.committedHash !== currentRunEvidence.committedCheckerHash ||
      currentRunEvidence.checkerArtifactMatch !== true) {
    reasons.push("loaded checker is not byte-identical to the checker committed at the run SHA");
  }
  if (!['tirion', 'committed'].includes(receipt.checkerSource) || receipt.checkerSource !== currentRunEvidence.checkerSource) {
    reasons.push(`checker source ${receipt.checkerSource} does not match the current run`);
  }
  if (receipt.runId !== currentRunEvidence.runId) reasons.push("receipt run id does not match the current run");
  if (!HASH_RE.test(receipt.fixtureIdentity ?? "") || receipt.fixtureIdentity !== currentRunEvidence.fixtureIdentity) {
    reasons.push("receipt fixture identity does not match the current run");
  }
  if (!receipt.mutation || receipt.mutation.commitSha !== currentRunEvidence.commitSha) reasons.push("mutation evidence commit mismatch");
  if (receipt.mutation?.runId !== currentRunEvidence.runId) reasons.push("mutation evidence run id mismatch");
  if (receipt.mutation?.checkerHash !== currentRunEvidence.checkerHash) reasons.push("mutation evidence checker hash mismatch");
  if (receipt.mutation?.runFixtureIdentity !== currentRunEvidence.fixtureIdentity) reasons.push("mutation evidence run fixture identity mismatch");
  if (!COMMIT_RE.test(currentRunEvidence.commitSha ?? "") || receipt.commitSha !== currentRunEvidence.commitSha) {
    reasons.push("receipt commit does not match the current run");
  }
  if (receipt.checkerHash !== currentRunEvidence.checkerHash || !HASH_RE.test(currentRunEvidence.checkerHash ?? "")) {
    reasons.push("receipt checker hash does not match the current run");
  }
  if (receipt.manifestDigest !== currentRunEvidence.manifestDigest || !HASH_RE.test(currentRunEvidence.manifestDigest ?? "")) {
    reasons.push("receipt manifest digest does not match the current run");
  }
  if (!Number.isSafeInteger(currentRunEvidence.fixtureSeed) || receipt.fixtureSeed !== currentRunEvidence.fixtureSeed) {
    reasons.push("receipt fixture seed does not match the current run");
  }
  if (receipt.checkerArtifact?.committedHash !== currentRunEvidence.committedCheckerHash ||
      !HASH_RE.test(currentRunEvidence.committedCheckerHash ?? "")) {
    reasons.push("committed checker hash does not match the current run SHA");
  }
  if (!COMMIT_RE.test(receipt.mutation?.commitSha ?? "") || !/^[A-Za-z0-9_.-]{1,200}$/.test(receipt.mutation?.runId ?? "") ||
      !HASH_RE.test(receipt.mutation?.checkerHash ?? "") || !HASH_RE.test(receipt.mutation?.runFixtureIdentity ?? "")) {
    reasons.push("mutation evidence identity is invalid");
  }
  reasons.push(...classifyMutationEvidence(receipt.mutation, {
    commitSha: currentRunEvidence.commitSha,
    runId: currentRunEvidence.runId,
    checkerHash: currentRunEvidence.checkerHash,
    fixtureIdentity: currentRunEvidence.fixtureIdentity,
  }));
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
export function writeReceipt(dir, receipt, baseDir) {
  if (!Number.isSafeInteger(receipt.chunksTotal) || receipt.chunksTotal <= 0 || receipt.results.length !== receipt.chunksTotal ||
      new Set(receipt.results.map((result) => result.chunk)).size !== receipt.chunksTotal) {
    throw new Error(`refusing to write an incomplete receipt: verified ${new Set(receipt.results.map((result) => result.chunk)).size} of ${receipt.chunksTotal} chunks`);
  }
  const safeDir = resolveWithin(baseDir, dir, "receipt output directory");
  mkdirSync(safeDir, { recursive: true });
  const path = resolveWithin(safeDir, "receipt.json", "receipt file");
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
  return path;
}
