/**
 * RestoreReceipt command line.
 *
 *   node src/main.js control    one uninterrupted run, records the fingerprint to compare against
 *   node src/main.js run        one run; a judge may kill this with SIGKILL and resume it
 *   node src/main.js resume     pick up from the last checkpoint and finish
 *   node src/main.js mutation   judge corruptions the harness has never seen
 *
 * Exits non-zero whenever the release decision is not SAFE TO RELEASE, so a release
 * pipeline can gate on the exit code alone.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWithin } from "./path-safety.js";
import { BATCH_SIZE, buildCrew } from "./crew.js";
import { makeFixture } from "./fixture.js";
import { appendToLog, fingerprint } from "./fingerprint.js";
import { CHECKER_PATH, committedFileBytes, fixtureIdentity, resolveBranch, resolveCommitSha, sha256Hex } from "./identity.js";
import { assertMutationEvidence } from "./mutation-evidence.js";
import { readControlFingerprint } from "./control-evidence.js";
import { checkpointLastVerifiedChunk, readHandoffChainHead, validateCheckpointChain, validateHandoffs, readLogRows } from "./replay-evidence.js";
import { buildReceipt, decide, reasonFor, writeReceipt } from "./receipt.js";
import { generatedCheckerHash, getChecker } from "./tirion.js";
import { SONAR_PROJECT_KEY, readSonarSnapshot, unavailableSonarSnapshot } from "./sonar.js";
import { writeMorningReport } from "./report.js";

const cmd = process.argv[2] ?? "run";
const baseDir = process.cwd();
const dataDir = resolveWithin(baseDir, "fixture/data", "fixture data directory");
const startedAt = new Date().toISOString();
const runId = process.env.RUN_ID ?? startedAt.replace(/[:.]/g, "-");
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(runId)) {
  console.error("RUN_ID must start with a letter or digit and use only letters, digits, dots, underscores or hyphens (max 200 characters)");
  process.exit(2);
}
const runDir = resolveWithin(baseDir, join("runs", cmd === "control" ? "control" : runId), "run output directory");
mkdirSync(runDir, { recursive: true });

const logPath = resolveWithin(baseDir, join(runDir, "log.jsonl"), "run evidence log");
const checkpointPath = resolveWithin(baseDir, join(runDir, "checkpoint.json"), "run checkpoint");
const manifestPath = resolveWithin(dataDir, "manifest.json", "fixture manifest");
const controlFingerprintPath = resolveWithin(baseDir, "runs/control/fingerprint.json", "control fingerprint");
const mutationResultPath = resolveWithin(baseDir, "runs/mutation/result.json", "mutation result");

async function main() {
  const appendRunLog = (record) => appendToLog(logPath, record, baseDir);
  const runSeed = parseRunSeed();
  if (cmd === "mutation") {
    if (!existsSync(manifestPath)) {
      await makeFixture({ seed: runSeed, chunks: 40, outDir: dataDir, baseDir });
    }
    const runManifestBytes = readFileSync(manifestPath);
    const runManifest = JSON.parse(runManifestBytes.toString("utf8"));
    await validateManifestIdentity(runManifestBytes, runManifest, runSeed);
    const runFixtureIdentity = fixtureIdentity({ seed: runSeed, chunks: runManifest.chunks, manifestDigest: sha256Hex(runManifestBytes) });
    const commitSha = resolveCommitSha();
    const { spawnSync } = await import("node:child_process");
    const res = spawnSync(process.execPath, ["scripts/mutation-check.js"], {
      stdio: "inherit",
      env: { ...process.env, RUN_ID: runId, RUN_COMMIT_SHA: commitSha, RUN_FIXTURE_IDENTITY: runFixtureIdentity },
    });
    process.exit(res.status ?? 1);
  }

  if (!existsSync(manifestPath)) {
    console.error("no fixture; generating one");
    await makeFixture({ seed: runSeed, chunks: 40, outDir: dataDir, baseDir });
    // A fresh fixture comes with the three documented corruptions planted, so a clean clone
    // reproduces the demo. CLEAN_FIXTURE=1 leaves it intact.
    if (process.env.CLEAN_FIXTURE !== "1") {
      const { spawnSync } = await import("node:child_process");
      const planted = spawnSync(process.execPath, ["scripts/plant-corruptions.mjs"], { encoding: "utf8" });
      if (planted.status !== 0) console.error("could not plant corruptions:", planted.stderr?.slice(0, 200));
      else console.error(planted.stdout.trim());
    }
  }
  const manifestBytes = readFileSync(manifestPath);
  const manifestDigest = sha256Hex(manifestBytes);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  await validateManifestIdentity(manifestBytes, manifest, runSeed);
  const runFixtureIdentity = fixtureIdentity({ seed: runSeed, chunks: manifest.chunks, manifestDigest });
  const commitSha = resolveCommitSha();
  const branch = resolveBranch(commitSha);
  const targetDir = resolveWithin(baseDir, join(runDir, "target"), "run target directory");
  mkdirSync(targetDir, { recursive: true });

  let sonarqube;
  try {
    sonarqube = await readSonarSnapshot({ branch, commitSha });
  } catch {
    console.error("Sonar quality-gate evidence unavailable or not pinned to this commit; the receipt will fail closed.");
    sonarqube = unavailableSonarSnapshot({ branch: branch || "unknown" });
  }
  if (cmd === "preflight") {
    console.log(JSON.stringify({ gate: sonarqube.gate, project: sonarqube.project, branch: sonarqube.branch, revision: sonarqube.revision, analysisId: sonarqube.analysisId, issueCount: sonarqube.issuesTotal, evidenceHash: sonarqube.evidenceHash }));
    process.exit(sonarqube.gate === "PASSED" && sonarqube.issuesTotal !== null ? 0 : 2);
  }
  if (process.env.REQUIRE_SONAR_GATE === "1" && sonarqube.gate !== "PASSED") {
    console.error(`Sonar quality gate is ${sonarqube.gate}; refusing to start the run.`);
    process.exit(2);
  }
  const checkerLogPath = resolveWithin(baseDir, join(runDir, "tirion-calls.jsonl"), "checker call log");
  const check = await getChecker(checkerLogPath, sonarqube, baseDir);
  const checkerHash = check?.loadedHash ?? generatedCheckerHash();
  const committedCheckerBytes = committedFileBytes(commitSha, CHECKER_PATH);
  const committedCheckerHash = committedCheckerBytes ? sha256Hex(committedCheckerBytes) : "";
  const diskCheckerBytes = existsSync(CHECKER_PATH) ? readFileSync(CHECKER_PATH) : null;
  const checkerArtifact = {
    path: CHECKER_PATH,
    source: check?.source ?? "unavailable",
    loadedHash: checkerHash,
    committedHash: committedCheckerHash,
    byteIdentical: Boolean(check && committedCheckerBytes && diskCheckerBytes &&
      Buffer.from(diskCheckerBytes).equals(committedCheckerBytes) && check.loadedHash === sha256Hex(diskCheckerBytes)),
  };
  const runIdentity = { commitSha, fixtureSeed: runSeed, checkerHash };
  const currentRunEvidence = {
    commitSha,
    checkerHash,
    committedCheckerHash,
    checkerSource: check?.source ?? "unavailable",
    checkerArtifactMatch: checkerArtifact.byteIdentical,
    manifestDigest,
    fixtureSeed: runSeed,
    fixtureIdentity: runFixtureIdentity,
    runId,
    sonarProject: SONAR_PROJECT_KEY,
    sonarBranch: sonarqube.branch,
    sonarRevision: sonarqube.revision,
  };
  const releaseEvidence = process.env.ENABLE_CREW_AGENTS === "1" && cmd !== "control"
    ? {
        controlFingerprint: readControlFingerprint(controlFingerprintPath, currentRunEvidence, baseDir),
        mutation: readMutation(runId, currentRunEvidence, baseDir),
      }
    : null;
  appendRunLog({
    ts: new Date().toISOString(),
    phase: "start",
    runId,
    command: cmd,
    chunks: manifest.chunks,
    checker: check?.source ?? "unavailable",
    checkerHash,
    checkerArtifact,
    commitSha,
    manifestDigest,
    fixtureSeed: runSeed,
    fixtureIdentity: runFixtureIdentity,
    sonarProject: sonarqube.project,
    sonarBranch: sonarqube.branch,
    sonarRevision: sonarqube.revision,
    sonarGate: sonarqube.gate,
    sonarEvidenceHash: sonarqube.evidenceHash,
    sonarIssueCount: sonarqube.issuesTotal,
  });

  if (!check) {
    // Without the registered crew, this run cannot make a release decision.
    appendRunLog({ ts: new Date().toISOString(), phase: "refusal", reason: "checker unavailable; no receipt written" });
    if (process.env.ENABLE_CREW_AGENTS === "1") console.error("DO NOT RELEASE");
    else console.error("VERIFICATION ONLY");
    console.error("No verification checker is available; no receipt was written because no chunks were verified.");
    process.exit(1);
  }

  const resumed = cmd === "resume";
  if (resumed && !existsSync(checkpointPath)) {
    throw new Error("continuation requested but the checkpoint artifact is missing");
  }

  const saved = resumed ? JSON.parse(readFileSync(checkpointPath, "utf8")) : null;
  if (resumed && (!saved?.checkpoint || typeof saved.workflowRunId !== "string")) {
    throw new Error("invalid saved checkpoint; refusing to resume");
  }
  if (resumed) {
    validateCheckpointChain(logPath, saved, runIdentity, baseDir);
    readHandoffChainHead(logPath, runIdentity, baseDir);
  }
  const before = saved?.checkpoint ?? null;
  const workflowInput = resumed
    ? before?.state?.input
    : { startedAt, sonarqubeWorkflowInput: JSON.stringify(sonarqube ?? { gate: "UNKNOWN" }) };
  if (!workflowInput || typeof workflowInput.sonarqubeWorkflowInput !== "string") {
    throw new Error("run-start Sonar workflow input is missing; refusing to resume");
  }
  const checkpointPlan = resumed ? validateCheckpointPlan(saved?.plan, manifest) : { kind: "full" };
  let crew = buildCrew({
    manifest,
    runId,
    dataDir,
    targetDir,
    baseDir,
    check,
    logPath,
    checkpointPath,
    sonarqubeWorkflowInput: workflowInput.sonarqubeWorkflowInput,
    runIdentity,
    enableAgents: process.env.ENABLE_CREW_AGENTS === "1",
    checkpointPlan,
  });
  const state = crew.state;
  let killedAtChunk = null;

  if (resumed) {
    // The append-only log is the record of completed side effects. Replay it before resuming so
    // a stale/short Omega frontier can be completed without repeating prior chunk work.
    const { chainStep } = await import("./fingerprint.js");
    const replayedVerifyIds = new Set();
    let replayHead = chainStep("restorereceipt-genesis", { chunkId: 0, digest: "", status: "genesis" });
    for (const rec of readLogRows(logPath, baseDir)) {
      if (rec.phase === "restore") {
        if (state.doneSet.has(rec.chunkId)) throw new Error("restore log replay contains a duplicate chunk; refusing to resume");
        state.doneSet.add(rec.chunkId);
      }
      if (rec.phase === "verify") {
        if (replayedVerifyIds.has(rec.chunkId) || !Number.isSafeInteger(rec.chunkId) || !/^[a-f0-9]{64}$/i.test(rec.digest ?? "")) {
          throw new Error("verification log replay contains invalid or duplicate evidence; refusing to resume");
        }
        replayedVerifyIds.add(rec.chunkId);
        replayHead = chainStep(replayHead, { chunkId: rec.chunkId, digest: rec.digest, status: rec.status });
        if (rec.head !== replayHead) throw new Error("verification hash chain is invalid; refusing to resume");
        state.verifiedSet.add(rec.chunkId);
        state.results.push({ chunk: rec.chunkId, table: rec.table, status: rec.status, digest: rec.digest, rows: null, ...(rec.error ? { error: rec.error } : {}) });
        state.head = replayHead;
      }
    }
    killedAtChunk = checkpointLastVerifiedChunk(before, manifest, state.verifiedSet, BATCH_SIZE);
    appendRunLog({
      ts: new Date().toISOString(),
      phase: "resume",
      fromSuperstep: before?.superstep ?? null,
      next: before?.nextNodeIds ?? [],
      plan: checkpointPlan.kind,
    });
  }

  let finalOutput;
  let executionError = null;
  try {
    finalOutput = resumed
      ? await crew.runner.resume(crew.workflow, { input: workflowInput }, { checkpoint: before, runId: saved.workflowRunId })
      : await crew.runner.run(crew.workflow, { input: workflowInput });
  } catch (err) {
    executionError = err;
  }
  if (executionError || (finalOutput?.status && finalOutput.status !== "succeeded")) {
    appendRunLog({
      ts: new Date().toISOString(),
      phase: "workflow",
      status: executionError ? "error" : finalOutput.status,
      errorName: executionError?.name ?? null,
    });
  }

  let recoveryAttempt = checkpointPlan.kind === "recovery" ? checkpointPlan.attempt : 0;
  const maxRecoveryAttempts = 3;
  while (missingVerificationIds(manifest, state).length > 0 && recoveryAttempt < maxRecoveryAttempts) {
    const recoveryPlan = makeRecoveryPlan(manifest, state, recoveryAttempt + 1);
    appendRunLog({
      ts: new Date().toISOString(),
      phase: "resume-recovery",
      attempt: recoveryPlan.attempt,
      verifyIds: recoveryPlan.verifyIds,
      restoreIds: recoveryPlan.restoreIds,
    });
    crew = buildCrew({
      manifest,
      runId,
      dataDir,
      targetDir,
      baseDir,
      check,
      logPath,
      checkpointPath,
      sonarqubeWorkflowInput: workflowInput.sonarqubeWorkflowInput,
      runIdentity,
      enableAgents: false,
      checkpointPlan: recoveryPlan,
      state,
    });
    executionError = null;
    try {
      finalOutput = await crew.runner.run(crew.workflow, { input: workflowInput });
    } catch (err) {
      executionError = err;
    }
    recoveryAttempt = recoveryPlan.attempt;
    if (executionError || (finalOutput?.status && finalOutput.status !== "succeeded")) {
      appendRunLog({
        ts: new Date().toISOString(),
        phase: "workflow-recovery",
        attempt: recoveryAttempt,
        status: executionError ? "error" : finalOutput.status,
        errorName: executionError?.name ?? null,
      });
    }
  }

  const missing = missingVerificationIds(manifest, state);
  if (missing.length > 0) {
    throw new Error(`refusing to write a receipt; verification is missing for chunks: ${missing.join(", ")}`);
  }
  if (executionError) {
    throw new Error(`refusing to write a receipt; workflow execution ended with ${executionError.name ?? "an error"}`);
  }
  if (finalOutput?.status && finalOutput.status !== "succeeded") {
    throw new Error(`refusing to write a receipt; workflow status is ${finalOutput.status}`);
  }

  const endedAt = new Date().toISOString();
  const rtoSeconds = Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000);
  // The fingerprint must be a pure function of the per-chunk verdicts, not of how many times a
  // batch happened to be replayed after a crash: dedupe by chunk, keep the last verdict, order it.
  const { chainStep } = await import("./fingerprint.js");
  const byChunk = new Map();
  for (const r of state.results) byChunk.set(r.chunk, r);
  const ordered = [...byChunk.values()].sort((a, b) => a.chunk - b.chunk);
  assertCompleteVerification(ordered, manifest);
  let head = chainStep("restorereceipt-genesis", { chunkId: 0, digest: "", status: "genesis" });
  for (const r of ordered) head = chainStep(head, { chunkId: r.chunk, digest: r.digest, status: r.status });
  state.head = head;
  const fp = fingerprint(ordered.map((r) => ({ chunkId: r.chunk, status: r.status, digest: r.digest })), head);

  if (cmd === "control") {
    const controlPath = resolveWithin(baseDir, "runs/control", "control output directory");
    const controlPathFile = resolveWithin(controlPath, "fingerprint.json", "control fingerprint");
    mkdirSync(controlPath, { recursive: true });
    writeFileSync(controlPathFile, `${JSON.stringify({
      fingerprint: fp,
      commitSha,
      checkerHash,
      committedCheckerHash,
      checkerSource: check.source,
      checkerArtifactMatch: checkerArtifact.byteIdentical,
      manifestDigest,
      fixtureSeed: runSeed,
      fixtureIdentity: runFixtureIdentity,
    }, null, 2)}\n`);
    // A control pass records the baseline fingerprint; it is not a release decision.
    const chunksOk = ordered.filter((result) => result.status === "ok").length;
    const chunksFailed = ordered.length - chunksOk;
    console.log(`control fingerprint ${fp}`);
    console.log(`chunks ${chunksOk}/${manifest.chunks} ok, ${chunksFailed} failed`);
    console.log("CONTROL BASELINE RECORDED");
    return;
  }

  const agentWorkflow = readAgentWorkflow(logPath, runIdentity, baseDir);
  if (!agentWorkflow.enabled) {
    appendRunLog({
      ts: new Date().toISOString(),
      phase: "verification-only",
      chunksVerified: ordered.length,
      chunksTotal: manifest.chunks,
      fingerprint: fp,
      reason: "registered crew disabled; no release decision made",
    });
    const chunksOk = ordered.filter((result) => result.status === "ok").length;
    console.log(`run ${runId}`);
    console.log(`fingerprint ${fp}`);
    console.log(`chunks ${chunksOk}/${manifest.chunks} ok, ${ordered.length - chunksOk} failed`);
    console.log("VERIFICATION ONLY (no release decision)");
    process.exitCode = 2;
    return;
  }

  const receipt = buildReceipt({
    runId,
    startedAt,
    endedAt,
    chunksTotal: manifest.chunks,
    results: ordered,
    rtoSeconds,
    fingerprint: fp,
    controlFingerprint: releaseEvidence?.controlFingerprint ?? "",
    commitSha,
    checkerHash,
    checkerArtifact,
    manifestDigest,
    fixtureSeed: runSeed,
    fixtureIdentity: runFixtureIdentity,
    crash: resumed ? { killedAtChunk, resumedFromSuperstep: before.superstep } : null,
    mutation: releaseEvidence?.mutation ?? { total: 0, caught: 0 },
    checkerSource: check.source,
    sonarqube,
    agentWorkflow,
  }, currentRunEvidence);
  const path = writeReceipt(runDir, receipt, baseDir);
  const reportPath = writeMorningReport(runDir, receipt, manifest, dataDir, baseDir);
  const decision = decide(receipt, currentRunEvidence);

  console.log(`run ${runId}`);
  console.log(`fingerprint ${fp}`);
  console.log(`chunks ${receipt.chunksOk}/${receipt.chunksTotal} ok, ${receipt.chunksFailed} failed`);
  console.log(`receipt ${path}`);
  console.log(`report ${reportPath}`);
  console.log(decision);
  for (const line of reasonFor(receipt, currentRunEvidence)) console.log(`- ${line}`);
  process.exit(decision === "SAFE TO RELEASE" ? 0 : 1);
}

function assertCompleteVerification(results, manifest) {
  const expected = manifest.chunks;
  const actualIds = new Set(results.map((result) => Number(result.chunk)));
  const missingIds = manifest.entries.filter((entry) => !actualIds.has(entry.id)).map((entry) => entry.id);
  if (manifest.entries.length !== expected || results.length !== expected || actualIds.size !== expected || missingIds.length > 0) {
    throw new Error(`refusing to write a receipt; verified ${actualIds.size} of ${expected} chunks${missingIds.length ? `; missing ${missingIds.join(", ")}` : ""}`);
  }
}

function missingVerificationIds(manifest, state) {
  const verified = state.verifiedSet instanceof Set
    ? state.verifiedSet
    : new Set(state.results.map((result) => Number(result.chunk)));
  return manifest.entries.filter((entry) => !verified.has(entry.id)).map((entry) => entry.id);
}

function makeRecoveryPlan(manifest, state, attempt) {
  const verifyIds = missingVerificationIds(manifest, state);
  if (verifyIds.length === 0) throw new Error("cannot create an empty recovery workflow");
  return {
    kind: "recovery",
    attempt,
    verifyIds,
    restoreIds: verifyIds.filter((chunkId) => !state.doneSet.has(chunkId)),
  };
}

function validateCheckpointPlan(plan, manifest) {
  if (plan === undefined || plan === null) return { kind: "full" };
  if (plan.kind === "full") return { kind: "full" };
  if (plan.kind !== "recovery" || !Number.isInteger(plan.attempt) || plan.attempt < 1 || plan.attempt > 3 ||
      !Array.isArray(plan.verifyIds) || plan.verifyIds.length === 0 || !Array.isArray(plan.restoreIds)) {
    throw new Error("invalid saved continuation plan; refusing to resume");
  }
  const manifestIds = new Set(manifest.entries.map((entry) => entry.id));
  const verifyIds = plan.verifyIds;
  const restoreIds = plan.restoreIds;
  if (verifyIds.some((id) => !Number.isInteger(id) || !manifestIds.has(id)) ||
      new Set(verifyIds).size !== verifyIds.length ||
      restoreIds.some((id) => !verifyIds.includes(id)) ||
      new Set(restoreIds).size !== restoreIds.length) {
    throw new Error("saved continuation plan contains invalid chunk ids; refusing to resume");
  }
  return { kind: "recovery", attempt: plan.attempt, verifyIds: [...verifyIds], restoreIds: [...restoreIds] };
}

/* Sonar state is fetched live for each run. No file or environment override can make a failed gate look green. */
function readAgentWorkflow(path, runIdentity, baseDir) {
  const records = [];
  let chainValid = false;
  try {
    const rows = readLogRows(path, baseDir);
    records.push(...rows.filter((item) => item.phase === "agent-handoff"));
    chainValid = validateHandoffs(records, runIdentity).valid;
  } catch {
    chainValid = false;
  }
  const chain = validateHandoffs(records, runIdentity);
  const complete = chainValid && chain.complete;
  return { enabled: process.env.ENABLE_CREW_AGENTS === "1", complete, roles: chain.roles, handoffs: records, chainValid };
}

function readMutation(expectedRunId, currentRunEvidence, baseDir) {
  const path = resolveWithin(baseDir, mutationResultPath, "mutation result");
  if (!existsSync(path)) throw new Error("mutation evidence is missing; refusing a release decision");
  const result = JSON.parse(readFileSync(path, "utf8"));
  return assertMutationEvidence(result, {
    commitSha: currentRunEvidence.commitSha,
    runId: expectedRunId,
    checkerHash: currentRunEvidence.checkerHash,
    fixtureIdentity: currentRunEvidence.fixtureIdentity,
  });
}

function parseRunSeed() {
  const raw = process.env.FIXTURE_SEED ?? "1";
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error("FIXTURE_SEED must be a non-negative integer");
  const seed = Number(raw);
  if (!Number.isSafeInteger(seed) || seed > 0xffffffff) throw new Error("FIXTURE_SEED is outside the supported 32-bit range");
  return seed;
}

async function validateManifestIdentity(manifestBytes, manifest, runSeed) {
  if (!manifest || !Number.isSafeInteger(manifest.chunks) || manifest.chunks <= 0 ||
      !Array.isArray(manifest.entries) || manifest.entries.length !== manifest.chunks) {
    throw new Error("fixture manifest has an invalid chunk count; refusing to run");
  }
  if (manifest.seed !== runSeed) throw new Error("run seed does not match the fixture manifest; refusing to run");
  const temporary = mkdtempSync(join(tmpdir(), "restorereceipt-manifest-"));
  try {
    await makeFixture({ seed: runSeed, chunks: manifest.chunks, outDir: temporary, baseDir: tmpdir() });
    const expectedBytes = readFileSync(join(temporary, "manifest.json"));
    if (sha256Hex(expectedBytes) !== sha256Hex(manifestBytes)) {
      throw new Error("fixture manifest digest does not match the manifest regenerated from the run seed");
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("failed:", err);
  process.exit(1);
});
