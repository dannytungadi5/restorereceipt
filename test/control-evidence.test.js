import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readControlFingerprint } from "../src/control-evidence.js";

const evidence = {
  commitSha: "a".repeat(40),
  checkerHash: "b".repeat(64),
  committedCheckerHash: "b".repeat(64),
  checkerSource: "committed",
  checkerArtifactMatch: true,
  manifestDigest: "c".repeat(64),
  fixtureSeed: 1,
  fixtureIdentity: "d".repeat(64),
};

test("control baseline is accepted only for the same fixture and checker identity", () => {
  const root = mkdtempSync(join(tmpdir(), "control-evidence-"));
  const path = join(root, "fingerprint.json");
  try {
    writeFileSync(path, JSON.stringify({ ...evidence, fingerprint: "e".repeat(64) }));
    assert.equal(readControlFingerprint(path, evidence, root), "e".repeat(64));
    assert.throws(() => readControlFingerprint(path, { ...evidence, fixtureSeed: 2 }, root), /stale control fingerprint; mismatched fixtureSeed/);
    assert.throws(() => readControlFingerprint(path, { ...evidence, checkerHash: "f".repeat(64) }, root), /stale control fingerprint; mismatched checkerHash/);
    assert.throws(() => readControlFingerprint(join(root, "missing.json"), evidence, root), /control fingerprint is missing/);
    assert.throws(() => readControlFingerprint(join(root, "..", "outside.json"), evidence, root), /escapes the trusted base directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
