import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolveWithin } from "../src/path-safety.js";
import { echoModel } from "@future-agi/omega-core";
import { BATCH_SIZE, buildCrew } from "../src/crew.js";
import { fixtureIdentity, sha256Hex } from "../src/identity.js";
import { chainStep, fingerprint } from "../src/fingerprint.js";
import { buildReceipt, writeReceipt } from "../src/receipt.js";
import { checkpointLastVerifiedChunk, readCheckpointChainHead, readHandoffChainHead, readLogRows, validateCheckpointChain, validateHandoffs } from "../src/replay-evidence.js";
import { writeMorningReport } from "../src/report.js";
import { makeFixture } from "../src/fixture.js";
import { SONAR_PROJECT_KEY } from "../src/sonar.js";

const mode = process.argv[2];
const inputRoot = process.argv[3];
if (!inputRoot || !["start", "resume"].includes(mode)) throw new Error("usage: crew-resume-worker.js start|resume RUN_DIR");
const baseDir = tmpdir();
const root = resolveWithin(baseDir, inputRoot, "test worker root");
const dataDir = resolveWithin(root, "data", "test fixture directory");
const targetDir = resolveWithin(root, "target", "test target directory");
const runDir = resolveWithin(root, "run", "test run directory");
const logPath = resolveWithin(runDir, "log.jsonl", "test run log");
const checkpointPath = resolveWithin(runDir, "checkpoint.json", "test checkpoint");
const runId = "crew-sigkill-resume-test";
const runIdentity = { commitSha: "a".repeat(40), fixtureSeed: 1, checkerHash: "b".repeat(64) };
const mutationDetail = Array.from({ length: 12 }, (_, index) => {
  const kind = ["object-payload", "empty-array", "duplicate-rows", "value-drift", "truncated-rows"][index % 5];
  const status = { "object-payload": "corrupt", "empty-array": "short", "duplicate-rows": "drifted", "value-drift": "drifted", "truncated-rows": "short" }[kind];
  return { chunk: index + 1, kind, status, expectedStatus: status, caught: true };
});

function snapshot(checkedAt, evidenceHash, analysisId) {
  return {
    source: "SonarCloud public API", project: SONAR_PROJECT_KEY, branch: "main", analysisId,
    revision: runIdentity.commitSha, checkedAt, analysisAt: "2026-12-23T00:00:00.000Z",
    gate: "PASSED", issuesTotal: 0, findings: [], conditions: [], evidenceHash,
  };
}

function crewOptions(manifest, sonarqubeWorkflowInput, state, plan, maxSupersteps) {
  const check = (restored, entry) => restored.sha256 === entry.sha256 ? "ok" : "drifted";
  return {
    manifest, runId, dataDir, targetDir, baseDir, check, logPath, checkpointPath,
    sonarqubeWorkflowInput, runIdentity, enableAgents: true,
    modelProvider: echoModel("shift-model"), state, checkpointPlan: plan,
    ...(maxSupersteps === undefined ? {} : { maxSupersteps }),
  };
}

function emptyState() {
  return {
    head: chainStep("restorereceipt-genesis", { chunkId: 0, digest: "", status: "genesis" }),
    results: [], doneSet: new Set(), verifiedSet: new Set(), currentChunk: 0,
  };
}

function replayState(rows) {
  const state = emptyState();
  let replayHead = state.head;
  for (const row of rows) {
    if (row.phase === "restore") state.doneSet.add(row.chunkId);
    if (row.phase !== "verify") continue;
    replayHead = chainStep(replayHead, { chunkId: row.chunkId, digest: row.digest, status: row.status });
    if (replayHead !== row.head) throw new Error("invalid test verification-chain replay");
    state.verifiedSet.add(row.chunkId);
    state.results.push({ chunk: row.chunkId, table: row.table, status: row.status, digest: row.digest, rows: null, ...(row.error ? { error: row.error } : {}) });
    state.head = replayHead;
  }
  return state;
}

async function start() {
  mkdirSync(runDir, { recursive: true });
  const manifest = await makeFixture({ seed: 1, chunks: 1, outDir: dataDir, baseDir });
  const current = snapshot("before-kill", "c".repeat(64), "analysis-first");
  const workflowInput = { startedAt: "2026-12-23T00:00:00.000Z", sonarqubeWorkflowInput: JSON.stringify(current) };
  const crew = buildCrew({
    ...crewOptions(manifest, workflowInput.sonarqubeWorkflowInput, undefined, { kind: "full" }, 5),
  });
  try {
    await crew.runner.run(crew.workflow, { input: workflowInput });
  } catch {
    // The test kills this process after the durable verify checkpoint; the step cap keeps the
    // runner from moving on to receipt_handoff before the test can issue SIGKILL.
  }
  if (!existsSync(checkpointPath)) throw new Error("workflow did not write a checkpoint before the test kill");
  const saved = JSON.parse(readFileSync(checkpointPath, "utf8"));
  if (!saved.checkpoint.completedNodeIds.includes("verify_batch_0") || !saved.checkpoint.nextNodeIds.includes("receipt_handoff")) {
    throw new Error("workflow checkpoint is not the expected post-verify, pre-receipt point");
  }
  writeFileSync(resolveWithin(root, "ready.json", "test readiness marker"), JSON.stringify(saved.checkpoint));
  setInterval(() => {}, 1000);
}

async function resume() {
  const manifestPath = resolveWithin(dataDir, "manifest.json", "test fixture manifest");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const manifestBytes = readFileSync(manifestPath);
  const manifestDigest = sha256Hex(manifestBytes);
  const runFixtureIdentity = fixtureIdentity({ seed: 1, chunks: manifest.chunks, manifestDigest });
  const saved = JSON.parse(readFileSync(checkpointPath, "utf8"));
  validateCheckpointChain(logPath, saved, runIdentity, baseDir);
  readHandoffChainHead(logPath, runIdentity, baseDir);
  const crashCheckpoint = saved.checkpoint;
  const workflowInput = crashCheckpoint.state.input;
  if (typeof workflowInput?.sonarqubeWorkflowInput !== "string") throw new Error("checkpoint has no stable Sonar input");
  const state = replayState(readLogRows(logPath, baseDir));
  const killedAtChunk = checkpointLastVerifiedChunk(crashCheckpoint, manifest, state.verifiedSet, BATCH_SIZE);
  if (killedAtChunk !== 1) throw new Error("test kill point was not recorded as chunk 1");

  // The live snapshot differs from the run-start snapshot. The workflow receives the exact
  // checkpointed input so its graph fingerprint remains stable across this restart.
  const resumedSonar = snapshot("after-restart", "d".repeat(64), "analysis-second");
  const crew = buildCrew(crewOptions(manifest, workflowInput.sonarqubeWorkflowInput, state, saved.plan));
  const result = await crew.runner.resume(crew.workflow, { input: workflowInput }, {
    checkpoint: crashCheckpoint,
    runId: saved.workflowRunId,
  });
  if (result.status !== "succeeded") throw new Error(`resumed crew did not succeed: ${result.status}`);

  const handoffs = readLogRows(logPath, baseDir).filter((row) => row.phase === "agent-handoff");
  const chain = validateHandoffs(handoffs, runIdentity);
  if (!chain.valid || !chain.complete) throw new Error("resumed handoff chain is incomplete");
  if (readCheckpointChainHead(logPath, runIdentity, baseDir).length !== 64) throw new Error("resumed checkpoint chain is invalid");

  const ordered = [...crew.state.results].sort((a, b) => a.chunk - b.chunk);
  if (ordered.length !== manifest.chunks) throw new Error(`resumed result count ${ordered.length} does not match ${manifest.chunks}`);
  let head = chainStep("restorereceipt-genesis", { chunkId: 0, digest: "", status: "genesis" });
  for (const row of ordered) head = chainStep(head, { chunkId: row.chunk, digest: row.digest, status: row.status });
  const fingerprintValue = fingerprint(ordered.map((row) => ({ chunkId: row.chunk, status: row.status, digest: row.digest })), head);
  const currentRunEvidence = {
    commitSha: runIdentity.commitSha, checkerHash: runIdentity.checkerHash,
    committedCheckerHash: runIdentity.checkerHash, checkerSource: "committed", checkerArtifactMatch: true,
    manifestDigest, fixtureSeed: 1, fixtureIdentity: runFixtureIdentity, runId,
    sonarProject: SONAR_PROJECT_KEY, sonarBranch: "main", sonarRevision: runIdentity.commitSha,
  };
  const receipt = buildReceipt({
    runId, startedAt: "2026-12-23T00:00:00.000Z", endedAt: "2026-12-23T00:00:01.000Z",
    chunksTotal: manifest.chunks, results: ordered, rtoSeconds: 1,
    fingerprint: fingerprintValue, controlFingerprint: fingerprintValue,
    commitSha: runIdentity.commitSha, checkerHash: runIdentity.checkerHash,
    checkerArtifact: { path: "src/generated/check-chunk.js", source: "committed", loadedHash: runIdentity.checkerHash, committedHash: runIdentity.checkerHash, byteIdentical: true },
    manifestDigest, fixtureSeed: 1, fixtureIdentity: runFixtureIdentity,
    crash: { killedAtChunk, resumedFromSuperstep: crashCheckpoint.superstep },
    mutation: {
      total: 12, caught: 12, detail: mutationDetail,
      commitSha: runIdentity.commitSha, runId, checkerHash: runIdentity.checkerHash,
      runFixtureIdentity,
      mutationFixture: { seed: 7, chunks: 24, manifestDigest: "e".repeat(64), identity: fixtureIdentity({ seed: 7, chunks: 24, manifestDigest: "e".repeat(64) }) },
    },
    checkerSource: "committed", sonarqube: resumedSonar,
    agentWorkflow: { enabled: true, complete: chain.complete, chainValid: chain.valid, roles: chain.roles, handoffs },
  }, currentRunEvidence);
  if (receipt.decision !== "SAFE TO RELEASE") throw new Error(`resumed receipt refused: ${receipt.decision}`);
  writeReceipt(runDir, receipt, baseDir);
  writeMorningReport(runDir, receipt, manifest, dataDir, baseDir);
}

if (mode === "start") await start();
else await resume();
