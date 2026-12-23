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
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCrew } from "./crew.js";
import { makeFixture } from "./fixture.js";
import { appendToLog, fingerprint } from "./fingerprint.js";
import { buildReceipt, decide, reasonFor, writeReceipt } from "./receipt.js";
import { generatedCheckerHash, getChecker } from "./tirion.js";
import { SONAR_PROJECT_KEY, readSonarSnapshot, unavailableSonarSnapshot } from "./sonar.js";
import { writeMorningReport } from "./report.js";

const cmd = process.argv[2] ?? "run";
const dataDir = "fixture/data";
const startedAt = new Date().toISOString();
const runId = process.env.RUN_ID ?? startedAt.replace(/[:.]/g, "-");
const runDir = join("runs", cmd === "control" ? "control" : runId);
mkdirSync(runDir, { recursive: true });

const logPath = join(runDir, "log.jsonl");
const checkpointPath = join(runDir, "checkpoint.json");

async function main() {
  if (cmd === "mutation") {
    const { spawnSync } = await import("node:child_process");
    const res = spawnSync(process.execPath, ["scripts/mutation-check.js"], { stdio: "inherit" });
    process.exit(res.status ?? 1);
  }

  if (!existsSync(join(dataDir, "manifest.json"))) {
    console.error("no fixture; generating one");
    await makeFixture({ seed: 1, chunks: 40, outDir: dataDir });
    // A fresh fixture comes with the three documented corruptions planted, so a clean clone
    // reproduces the demo. CLEAN_FIXTURE=1 leaves it intact.
    if (process.env.CLEAN_FIXTURE !== "1") {
      const { spawnSync } = await import("node:child_process");
      const planted = spawnSync(process.execPath, ["scripts/plant-corruptions.mjs"], { encoding: "utf8" });
      if (planted.status !== 0) console.error("could not plant corruptions:", planted.stderr?.slice(0, 200));
      else console.error(planted.stdout.trim());
    }
  }
  const manifestBytes = readFileSync(join(dataDir, "manifest.json"));
  const manifestDigest = createHash("sha256").update(manifestBytes).digest("hex");
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const commitSha = resolveCommitSha();
  const branch = resolveBranch();
  const targetDir = join(runDir, "target");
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
  const check = await getChecker(join(runDir, "tirion-calls.jsonl"), sonarqube);
  const checkerHash = check ? generatedCheckerHash() : "";
  const currentRunEvidence = {
    commitSha,
    checkerHash,
    manifestDigest,
    fixtureSeed: manifest.seed,
    sonarProject: SONAR_PROJECT_KEY,
    sonarBranch: sonarqube.branch,
    sonarRevision: sonarqube.revision,
  };
  appendToLog(logPath, {
    ts: new Date().toISOString(),
    phase: "start",
    runId,
    command: cmd,
    chunks: manifest.chunks,
    checker: check ? "tirion" : "unavailable",
    checkerHash,
    commitSha,
    manifestDigest,
    fixtureSeed: manifest.seed,
    sonarProject: sonarqube.project,
    sonarBranch: sonarqube.branch,
    sonarRevision: sonarqube.revision,
    sonarGate: sonarqube.gate,
    sonarEvidenceHash: sonarqube.evidenceHash,
    sonarIssueCount: sonarqube.issuesTotal,
  });

  if (!check) {
    // Without the registered crew, this run cannot make a release decision.
    appendToLog(logPath, { ts: new Date().toISOString(), phase: "refusal", reason: "checker unavailable; no receipt written" });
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
  const before = saved?.checkpoint ?? null;
  const checkpointPlan = resumed ? validateCheckpointPlan(saved?.plan, manifest) : { kind: "full" };
  let crew = buildCrew({
    manifest,
    runId,
    dataDir,
    targetDir,
    check,
    logPath,
    checkpointPath,
    sonarqube,
    enableAgents: process.env.ENABLE_CREW_AGENTS === "1",
    checkpointPlan,
  });
  const state = crew.state;
  const workflowInput = before?.state?.input ?? { startedAt };

  if (resumed) {
    // The append-only log is the record of completed side effects. Replay it before resuming so
    // a stale/short Omega frontier can be completed without repeating prior chunk work.
    const { chainStep } = await import("./fingerprint.js");
    for (const line of readFileSync(logPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      if (rec.phase === "restore") state.doneSet.add(rec.chunkId);
      if (rec.phase === "verify") {
        state.verifiedSet.add(rec.chunkId);
        state.results.push({ chunk: rec.chunkId, table: rec.table, status: rec.status, digest: rec.digest, rows: null });
        state.head = chainStep(state.head, { chunkId: rec.chunkId, digest: rec.digest, status: rec.status });
      }
    }
    appendToLog(logPath, {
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
    appendToLog(logPath, {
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
    appendToLog(logPath, {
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
      check,
      logPath,
      checkpointPath,
      sonarqube,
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
      appendToLog(logPath, {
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
    mkdirSync("runs/control", { recursive: true });
    writeFileSync("runs/control/fingerprint.txt", fp);
    // A control pass records the baseline fingerprint; it is not a release decision.
    const chunksOk = ordered.filter((result) => result.status === "ok").length;
    const chunksFailed = ordered.length - chunksOk;
    console.log(`control fingerprint ${fp}`);
    console.log(`chunks ${chunksOk}/${manifest.chunks} ok, ${chunksFailed} failed`);
    console.log("CONTROL BASELINE RECORDED");
    return;
  }

  const agentWorkflow = readAgentWorkflow(logPath);
  if (!agentWorkflow.enabled) {
    appendToLog(logPath, {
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
    controlFingerprint: readControl(),
    commitSha,
    checkerHash,
    manifestDigest,
    fixtureSeed: manifest.seed,
    crash: resumed ? { killedAtChunk: before.killedAtChunk ?? null, resumedFromSuperstep: before.superstep } : null,
    mutation: readMutation(),
    checkerSource: "tirion",
    sonarqube,
    agentWorkflow,
  }, currentRunEvidence);
  const path = writeReceipt(runDir, receipt);
  const reportPath = writeMorningReport(runDir, receipt, manifest, dataDir);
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
function readAgentWorkflow(path) {
  const expected = ["sonar_audit", "tirion_handoff", "receipt_handoff"];
  const records = [];
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const item = JSON.parse(line);
      if (item.phase === "agent-handoff") records.push({ role: item.role, to: item.to, status: item.status });
    }
  } catch {
    /* absent or partial evidence stays incomplete */
  }
  const roles = [...new Set(records.map((item) => item.role))];
  const complete = expected.every((role) => records.some((item) => item.role === role && item.status === "succeeded"));
  return { enabled: process.env.ENABLE_CREW_AGENTS === "1", complete, roles, handoffs: records };
}

function readControl() {
  return existsSync("runs/control/fingerprint.txt") ? readFileSync("runs/control/fingerprint.txt", "utf8").trim() : "";
}

function readMutation() {
  const p = "runs/mutation/result.json";
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : { total: 0, caught: 0 };
}

const COMMIT_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const BRANCH_NAME_RE = /^[A-Za-z0-9_.\/-]{1,100}$/;
const FIXED_GIT_EXECUTABLE = process.platform === "win32"
  ? "C:\\Program Files\\Git\\cmd\\git.exe"
  : "/usr/bin/git";
const FIXED_GIT_PATH = process.platform === "win32"
  ? "C:\\Windows\\System32;C:\\Program Files\\Git\\cmd"
  : "/usr/bin:/bin";

function gitValue(args) {
  try {
    return execFileSync(FIXED_GIT_EXECUTABLE, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      env: { ...process.env, PATH: FIXED_GIT_PATH },
    }).trim();
  } catch {
    return "";
  }
}

function resolveCommitSha() {
  const actionSha = process.env.GITHUB_SHA?.trim() ?? "";
  if (actionSha) return COMMIT_SHA_RE.test(actionSha) ? actionSha.toLowerCase() : "";

  const gitHead = gitValue(["rev-parse", "HEAD"]);
  return COMMIT_SHA_RE.test(gitHead) ? gitHead.toLowerCase() : "";
}

function resolveBranch() {
  if (process.env.GITHUB_REF_TYPE === "tag") return "";
  const actionBranch = process.env.GITHUB_HEAD_REF?.trim() || process.env.GITHUB_REF_NAME?.trim() || "";
  if (actionBranch) return BRANCH_NAME_RE.test(actionBranch) ? actionBranch : "";

  const gitBranch = gitValue(["branch", "--show-current"]);
  return BRANCH_NAME_RE.test(gitBranch) ? gitBranch : "";
}

main().catch((err) => {
  console.error("failed:", err);
  process.exit(1);
});
