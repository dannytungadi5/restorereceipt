import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const commitSha = "a".repeat(40);

function makeShiftRepo() {
  const root = mkdtempSync(join(tmpdir(), "night-shift-state-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "runs", "shift-state"), { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });
  copyFileSync(new URL("../scripts/night-shift.sh", import.meta.url), join(root, "scripts", "night-shift.sh"));
  copyFileSync(new URL("../src/path-safety.js", import.meta.url), join(root, "src", "path-safety.js"));
  const gitShim = join(root, "bin", "git");
  writeFileSync(gitShim, `#!/usr/bin/env bash\nprintf '%s\\n' '${commitSha}'\n`);
  chmodSync(gitShim, 0o755);
  return root;
}

function runContinuation(root) {
  const env = { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, CONTINUE_SHIFT: "1" };
  for (const name of ["GITHUB_SHA", "GITHUB_REF_NAME", "GITHUB_ACTIONS", "GITHUB_REF", "GITHUB_REF_TYPE", "GITHUB_HEAD_REF"]) {
    delete env[name];
  }
  return spawnSync("bash", [join(root, "scripts", "night-shift.sh"), "1"], {
    cwd: root,
    encoding: "utf8",
    env,
  });
}

test("leg 2 refuses a missing manifest instead of skipping identity checks", () => {
  const root = makeShiftRepo();
  try {
    writeFileSync(join(root, "runs", "shift-state", "state.json"), JSON.stringify({
      schema: 2, shiftId: "test", startedAt: "now", nextPass: 2, activeRunId: "run-1", activeSeed: 7,
      completedSeconds: 60, segment: 1, commitSha, activeManifestDigest: "b".repeat(64), activeCheckerHash: "c".repeat(64),
    }));
    const result = runContinuation(root);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /fixture manifest is missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a path-traversal active run ID in continuation state", () => {
  const root = makeShiftRepo();
  try {
    writeFileSync(join(root, "runs", "shift-state", "state.json"), JSON.stringify({
      schema: 2, shiftId: "test", startedAt: "now", nextPass: 2, activeRunId: "../../outside", activeSeed: 7,
      completedSeconds: 60, segment: 1, commitSha, activeManifestDigest: "b".repeat(64), activeCheckerHash: "c".repeat(64),
    }));
    const result = runContinuation(root);
    assert.notEqual(result.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("leg 2 compares manifest seed to the seed recorded in shift state", () => {
  const root = makeShiftRepo();
  try {
    mkdirSync(join(root, "fixture", "data"), { recursive: true });
    mkdirSync(join(root, "src", "generated"), { recursive: true });
    const manifest = JSON.stringify({ seed: 8, chunks: 1, entries: [] });
    const checker = "checker bytes";
    writeFileSync(join(root, "fixture", "data", "manifest.json"), manifest);
    writeFileSync(join(root, "src", "generated", "check-chunk.js"), checker);
    writeFileSync(join(root, "runs", "shift-state", "state.json"), JSON.stringify({
      schema: 2, shiftId: "test", startedAt: "now", nextPass: 2, activeRunId: "run-1", activeSeed: 7,
      completedSeconds: 60, segment: 1, commitSha, activeManifestDigest: sha(manifest), activeCheckerHash: sha(checker),
    }));
    const result = runContinuation(root);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /recorded state/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

