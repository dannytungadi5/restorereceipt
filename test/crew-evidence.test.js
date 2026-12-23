import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { echoModel } from "@future-agi/omega-core";
import { buildCrew } from "../src/crew.js";
import { makeFixture } from "../src/fixture.js";
import { readCheckpointChainHead, readHandoffChainHead, readLogRows, validateHandoffs } from "../src/replay-evidence.js";

test("crew run writes valid chained handoff and checkpoint evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "crew-evidence-"));
  try {
    const dataDir = join(root, "data");
    const targetDir = join(root, "target");
    const logPath = join(root, "run.log.jsonl");
    const checkpointPath = join(root, "checkpoint.json");
    const manifest = await makeFixture({ seed: 1, chunks: 1, outDir: dataDir });
    const check = (restored, entry) => restored.sha256 === entry.sha256 ? "ok" : "drifted";
    const runIdentity = { commitSha: "a".repeat(40), fixtureSeed: 1, checkerHash: "b".repeat(64) };
    const crew = buildCrew({
      manifest,
      runId: "crew-evidence-test",
      dataDir,
      targetDir,
      check,
      logPath,
      checkpointPath,
      sonarqube: { gate: "PASSED", issuesTotal: 0 },
      runIdentity,
      enableAgents: true,
      modelProvider: echoModel("shift-model"),
    });
    const result = await crew.runner.run(crew.workflow, { input: { startedAt: "now" } });
    assert.equal(result.status, "succeeded");
    const rows = readLogRows(logPath);
    const handoffs = rows.filter((row) => row.phase === "agent-handoff");
    assert.equal(validateHandoffs(handoffs, runIdentity).complete, true);
    assert.equal(readHandoffChainHead(logPath, runIdentity), handoffs.at(-1).handoffHash);
    assert.ok(readCheckpointChainHead(logPath, runIdentity).length === 64);
    assert.throws(() => readHandoffChainHead(logPath, { ...runIdentity, fixtureSeed: 2 }), /handoff evidence chain is invalid/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
