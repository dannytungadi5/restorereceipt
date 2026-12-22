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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCrew } from "./crew.js";
import { makeFixture } from "./fixture.js";
import { appendToLog, fingerprint } from "./fingerprint.js";
import { buildReceipt, decide, reasonFor, writeReceipt } from "./receipt.js";
import { getChecker } from "./tirion.js";
import { readSonarSnapshot, unavailableSonarSnapshot } from "./sonar.js";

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
  const manifest = JSON.parse(readFileSync(join(dataDir, "manifest.json"), "utf8"));
  const targetDir = join(runDir, "target");
  mkdirSync(targetDir, { recursive: true });

  let sonarqube;
  try {
    sonarqube = await readSonarSnapshot();
  } catch {
    console.error("Sonar quality-gate evidence unavailable; the receipt will fail closed.");
    sonarqube = unavailableSonarSnapshot();
  }
  if (cmd === "preflight") {
    console.log(JSON.stringify({ gate: sonarqube.gate, issueCount: sonarqube.issuesTotal, evidenceHash: sonarqube.evidenceHash }));
    process.exit(sonarqube.gate === "PASSED" && sonarqube.issuesTotal !== null ? 0 : 2);
  }
  if (process.env.REQUIRE_SONAR_GATE === "1" && sonarqube.gate !== "PASSED") {
    console.error(`Sonar quality gate is ${sonarqube.gate}; refusing to start the run.`);
    process.exit(2);
  }
  const check = await getChecker(join(runDir, "tirion-calls.jsonl"), sonarqube);
  appendToLog(logPath, {
    ts: new Date().toISOString(),
    phase: "start",
    runId,
    command: cmd,
    chunks: manifest.chunks,
    checker: check ? "tirion" : "unavailable",
    sonarGate: sonarqube.gate,
    sonarEvidenceHash: sonarqube.evidenceHash,
    sonarIssueCount: sonarqube.issuesTotal,
  });

  if (!check) {
    // No checker means no verification, which means no release decision. Never a silent pass.
    const receipt = buildReceipt({
      runId,
      startedAt,
      endedAt: new Date().toISOString(),
      chunksTotal: manifest.chunks,
      results: [],
      rtoSeconds: 0,
      fingerprint: "",
      controlFingerprint: readControl(),
      crash: null,
      mutation: readMutation(),
      checkerSource: "unavailable",
      sonarqube,
      agentWorkflow: readAgentWorkflow(logPath),
    });
    receipt.decision = "DO NOT RELEASE";
    writeReceipt(runDir, receipt);
    console.log("DO NOT RELEASE");
    console.log("- no verification checker: the coding agent could not produce one that passed validation");
    process.exit(1);
  }

  const { workflow, runner, state } = buildCrew({
    manifest,
    runId,
    dataDir,
    targetDir,
    check,
    logPath,
    checkpointPath,
    sonarqube,
    enableAgents: process.env.ENABLE_CREW_AGENTS === "1",
  });

  const resumed = cmd === "resume";
  if (resumed && !existsSync(checkpointPath)) {
    console.error("no checkpoint to resume from");
    process.exit(2);
  }

  const saved = resumed ? JSON.parse(readFileSync(checkpointPath, "utf8")) : null;
  const before = saved?.checkpoint ?? null;
  if (resumed) {
    // The run log is the record: replay it so the chain and the done set continue where they stopped.
    const { chainStep } = await import("./fingerprint.js");
    for (const line of readFileSync(logPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      if (rec.phase === "restore") state.doneSet.add(rec.chunkId);
      if (rec.phase === "verify") {
        state.results.push({ chunk: rec.chunkId, table: rec.table, status: rec.status, digest: rec.digest, rows: null });
        state.head = chainStep(state.head, { chunkId: rec.chunkId, digest: rec.digest, status: rec.status });
      }
    }
    appendToLog(logPath, { ts: new Date().toISOString(), phase: "resume", fromSuperstep: before.superstep, next: before.nextNodeIds });
    await runner.resume(workflow, { input: before.state.input ?? { startedAt } }, { checkpoint: before, runId: saved.workflowRunId });
  } else {
    const out = await runner.run(workflow, { input: { startedAt } });
    if (out && out.status && out.status !== "succeeded") {
      console.error("workflow status:", out.status, JSON.stringify(out.error ?? out.reason ?? "").slice(0, 500));
      appendToLog(logPath, { ts: new Date().toISOString(), phase: "workflow", status: out.status, error: String(out.error ?? "") });
    }
  }

  const endedAt = new Date().toISOString();
  const rtoSeconds = Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000);
  // The fingerprint must be a pure function of the per-chunk verdicts, not of how many times a
  // batch happened to be replayed after a crash: dedupe by chunk, keep the last verdict, order it.
  const { chainStep } = await import("./fingerprint.js");
  const byChunk = new Map();
  for (const r of state.results) byChunk.set(r.chunk, r);
  const ordered = [...byChunk.values()].sort((a, b) => a.chunk - b.chunk);
  let head = chainStep("restorereceipt-genesis", { chunkId: 0, digest: "", status: "genesis" });
  for (const r of ordered) head = chainStep(head, { chunkId: r.chunk, digest: r.digest, status: r.status });
  state.head = head;
  const fp = fingerprint(ordered.map((r) => ({ chunkId: r.chunk, status: r.status, digest: r.digest })), head);

  if (cmd === "control") {
    mkdirSync("runs/control", { recursive: true });
    writeFileSync("runs/control/fingerprint.txt", fp);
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
    crash: resumed ? { killedAtChunk: before.killedAtChunk ?? null, resumedFromSuperstep: before.superstep } : null,
    mutation: readMutation(),
    checkerSource: "tirion",
    sonarqube,
    agentWorkflow: readAgentWorkflow(logPath),
  });
  const path = writeReceipt(runDir, receipt);
  const decision = decide(receipt);

  console.log(`run ${runId}`);
  console.log(`fingerprint ${fp}`);
  console.log(`chunks ${receipt.chunksOk}/${receipt.chunksTotal} ok, ${receipt.chunksFailed} failed`);
  console.log(`receipt ${path}`);
  console.log(decision);
  for (const line of reasonFor(receipt)) console.log(`- ${line}`);
  process.exit(decision === "SAFE TO RELEASE" ? 0 : 1);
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

main().catch((err) => {
  console.error("failed:", err);
  process.exit(1);
});
