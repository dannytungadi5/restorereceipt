import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "restorereceipt-control-"));
after(() => rmSync(root, { recursive: true, force: true }));

cpSync(join(projectRoot, "src"), join(root, "src"), { recursive: true });
symlinkSync(join(projectRoot, "node_modules"), join(root, "node_modules"), "dir");

const commitSha = "a".repeat(40);
const sonarMock = join(root, "sonar-mock.mjs");
writeFileSync(sonarMock, `globalThis.fetch = async (input) => {
  const url = new URL(input);
  const path = url.pathname;
  const payload = path.endsWith("/project_analyses/search")
    ? { analyses: [{ key: "analysis-test", revision: process.env.GITHUB_SHA, date: "2026-12-23T00:00:00.000Z" }] }
    : path.endsWith("/qualitygates/project_status")
      ? { projectStatus: { status: "OK", conditions: [], periods: [{ date: "2026-12-23T00:00:00.000Z" }] } }
      : path.endsWith("/issues/search")
        ? { issues: [], total: 0 }
        : null;
  if (!payload) throw new Error("unexpected Sonar request");
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};
`);

function runCommand(command, runId) {
  const env = {
    ...process.env,
    CLEAN_FIXTURE: "1",
    REQUIRE_SONAR_GATE: "1",
    RUN_ID: runId,
    GITHUB_SHA: commitSha,
    GITHUB_REF_NAME: "test-branch",
  };
  for (const key of ["MODEL_API_KEY", "MODEL_ID", "MODEL_BASE_URL", "MODEL_SERVICE", "ENABLE_CREW_AGENTS", "REGEN_CHECKER", "TIRION_BIN"]) {
    delete env[key];
  }
  return spawnSync(process.execPath, ["--import", sonarMock, "src/main.js", command], {
    cwd: root,
    env,
    encoding: "utf8",
  });
}

test("control records a fingerprint baseline without weakening the release gate", () => {
  const control = runCommand("control", "control-baseline-test");
  assert.equal(control.status, 0, `${control.stdout}\n${control.stderr}`);
  assert.match(control.stdout, /CONTROL BASELINE RECORDED/);
  assert.match(control.stdout, /chunks 40\/40 ok, 0 failed/);

  const fingerprint = readFileSync(join(root, "runs/control/fingerprint.txt"), "utf8").trim();
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(existsSync(join(root, "runs/control/receipt.json")), false);
  assert.equal(existsSync(join(root, "runs/control/report.md")), false);

  const run = runCommand("run", "verification-only-test");
  assert.equal(run.status, 2, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /VERIFICATION ONLY \(no release decision\)/);
  assert.doesNotMatch(`${run.stdout}\n${run.stderr}`, /SAFE TO RELEASE|DO NOT RELEASE/);
  assert.equal(existsSync(join(root, "runs/verification-only-test/receipt.json")), false);
  assert.equal(existsSync(join(root, "runs/verification-only-test/report.md")), false);
  const log = readFileSync(join(root, "runs/verification-only-test/log.jsonl"), "utf8");
  assert.match(log, /"phase":"verification-only"/);
});
