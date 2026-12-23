import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const root = resolve(new URL("..", import.meta.url).pathname);

test("fixture script has a CLI that writes the selected seed and chunk count", () => {
  const outDir = mkdtempSync(join(tmpdir(), "fixture-cli-"));
  try {
    const result = spawnSync(process.execPath, [join(root, "src", "fixture.js"), "--seed", "7", "--chunks", "2", "--out-dir", outDir], { encoding: "utf8", cwd: outDir });
    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"));
    assert.equal(manifest.seed, 7);
    assert.equal(manifest.chunks, 2);
    assert.equal(manifest.entries.length, 2);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("fixture CLI refuses an output directory outside the project root", () => {
  const outside = join(root, "..", `fixture-cli-escape-${process.pid}`);
  rmSync(outside, { recursive: true, force: true });
  try {
    const result = spawnSync(process.execPath, [join(root, "src", "fixture.js"), "--seed", "7", "--chunks", "1", "--out-dir", `../fixture-cli-escape-${process.pid}`], { encoding: "utf8", cwd: root });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}\n${result.stderr}`, /path escapes the trusted base directory/);
    assert.equal(existsSync(outside), false);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});
