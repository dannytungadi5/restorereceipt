import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const worker = join(projectRoot, "test-support", "crew-resume-worker.js");

test("a SIGKILL after a crew checkpoint resumes to SAFE with killedAtChunk in the receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "crew-kill-resume-"));
  const readyPath = join(root, "ready.json");
  let firstProcess;
  try {
    let workerError = "";
    firstProcess = spawn(process.execPath, [worker, "start", root], { cwd: projectRoot, stdio: ["ignore", "ignore", "pipe"] });
    firstProcess.stderr.setEncoding("utf8");
    firstProcess.stderr.on("data", (chunk) => { workerError += chunk; });
    let ready = false;
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      if (existsSync(readyPath)) {
        ready = true;
        break;
      }
      if (firstProcess.exitCode !== null) break;
      await delay(20);
    }
    assert.equal(ready, true, `crew process must persist a checkpoint after verifying a chunk: ${workerError}`);
    const checkpoint = JSON.parse(readFileSync(readyPath, "utf8"));
    assert.ok(checkpoint.completedNodeIds.includes("verify_batch_0"));
    assert.ok(checkpoint.nextNodeIds.includes("receipt_handoff"));
    firstProcess.kill("SIGKILL");
    await new Promise((resolve) => firstProcess.once("exit", resolve));
    assert.equal(firstProcess.signalCode, "SIGKILL");

    const resumed = spawnSync(process.execPath, [worker, "resume", root], { cwd: projectRoot, encoding: "utf8", timeout: 60000 });
    assert.equal(resumed.status, 0, `${resumed.stdout}\n${resumed.stderr}`);
    const receipt = JSON.parse(readFileSync(join(root, "run", "receipt.json"), "utf8"));
    const report = readFileSync(join(root, "run", "report.md"), "utf8");
    assert.equal(receipt.decision, "SAFE TO RELEASE");
    assert.equal(receipt.chunksOk, 1);
    assert.equal(receipt.chunksTotal, 1);
    assert.equal(receipt.crash.killedAtChunk, 1);
    assert.equal(receipt.agentWorkflow.complete, true);
    assert.match(report, /Decision: \*\*SAFE TO RELEASE\*\*/);
  } finally {
    if (firstProcess && firstProcess.exitCode === null) firstProcess.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("crew resume worker refuses a root outside the temporary directory", () => {
  const outside = join(tmpdir(), "..", `crew-worker-escape-${process.pid}`);
  assert.equal(existsSync(outside), false);
  const result = spawnSync(process.execPath, [worker, "start", outside], { cwd: projectRoot, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /path escapes the trusted base directory/);
  assert.equal(existsSync(outside), false);
});
