import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
let root;
let commitSha;
let sonarMock;
before(() => {
  root = mkdtempSync(join(tmpdir(), "restorereceipt-control-"));
  cpSync(join(projectRoot, "src"), join(root, "src"), { recursive: true });
  symlinkSync(join(projectRoot, "node_modules"), join(root, "node_modules"), "dir");
  const init = spawnSync("git", ["init", "-b", "test-branch"], { cwd: root, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  assert.equal(spawnSync("git", ["add", "src"], { cwd: root }).status, 0);
  const commit = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "fixture"], { cwd: root, encoding: "utf8" });
  assert.equal(commit.status, 0, commit.stderr);
  commitSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
  sonarMock = join(root, "sonar-mock.mjs");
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
});
after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

function runCommand(command, runId, overrides = {}) {
  const env = {
    ...process.env,
    CLEAN_FIXTURE: "1",
    FIXTURE_SEED: "1",
    REQUIRE_SONAR_GATE: "1",
    RUN_ID: runId,
    GITHUB_SHA: commitSha,
    GITHUB_REF_NAME: "test-branch",
    ...overrides,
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

  const fingerprint = JSON.parse(readFileSync(join(root, "runs/control/fingerprint.json"), "utf8"));
  assert.match(fingerprint.fingerprint, /^[a-f0-9]{64}$/);
  const start = readFileSync(join(root, "runs/control/log.jsonl"), "utf8").split("\n").filter(Boolean).map(JSON.parse).find((row) => row.phase === "start");
  assert.equal(start.checker, "committed");
  assert.equal(start.checkerArtifact.byteIdentical, true);
  assert.equal(start.checkerArtifact.loadedHash, start.checkerArtifact.committedHash);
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

  const staleSeed = runCommand("control", "seed-mismatch", { FIXTURE_SEED: "2" });
  assert.notEqual(staleSeed.status, 0);
  assert.match(`${staleSeed.stdout}\n${staleSeed.stderr}`, /run seed does not match the fixture manifest/);

  const staleHead = runCommand("control", "sha-mismatch", { GITHUB_SHA: "f".repeat(40) });
  assert.notEqual(staleHead.status, 0);
  assert.match(`${staleHead.stdout}\n${staleHead.stderr}`, /checked-out HEAD does not match GITHUB_SHA/);
});

test("rejects a path-traversal RUN_ID before creating its output directory", () => {
  const escapeName = `${basename(root)}-escape`;
  const escapePath = join(root, "..", escapeName);
  assert.equal(existsSync(escapePath), false);
  const result = runCommand("run", `../../${escapeName}`);
  assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /RUN_ID must start with a letter or digit/);
  assert.equal(existsSync(escapePath), false);
});
