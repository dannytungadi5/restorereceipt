import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReceipt, decide, writeReceipt } from "../src/receipt.js";
import { SONAR_PROJECT_KEY } from "../src/sonar.js";
import { fixtureIdentity } from "../src/identity.js";

const evidence = {
  commitSha: "a".repeat(40),
  checkerHash: "b".repeat(64),
  committedCheckerHash: "b".repeat(64),
  checkerSource: "committed",
  checkerArtifactMatch: true,
  manifestDigest: "c".repeat(64),
  fixtureSeed: 1,
  fixtureIdentity: fixtureIdentity({ seed: 1, chunks: 40, manifestDigest: "c".repeat(64) }),
  runId: "receipt-completeness-check",
  sonarProject: SONAR_PROJECT_KEY,
  sonarBranch: "main",
  sonarRevision: "a".repeat(40),
};
const mutationDetail = Array.from({ length: 12 }, (_, index) => {
  const kind = ["object-payload", "empty-array", "duplicate-rows", "value-drift", "truncated-rows"][index % 5];
  const status = { "object-payload": "corrupt", "empty-array": "short", "duplicate-rows": "drifted", "value-drift": "drifted", "truncated-rows": "short" }[kind];
  return { chunk: index + 1, kind, status, expectedStatus: status, caught: true };
});
const base = {
  runId: "receipt-completeness-check",
  startedAt: "2026-12-23T00:00:00.000Z",
  endedAt: "2026-12-23T00:01:00.000Z",
  chunksTotal: 40,
  rtoSeconds: 60,
  fingerprint: "same-fingerprint",
  controlFingerprint: "same-fingerprint",
  commitSha: evidence.commitSha,
  checkerHash: evidence.checkerHash,
  manifestDigest: evidence.manifestDigest,
  fixtureSeed: evidence.fixtureSeed,
  fixtureIdentity: evidence.fixtureIdentity,
  checkerArtifact: { path: "src/generated/check-chunk.js", source: "committed", loadedHash: evidence.checkerHash, committedHash: evidence.committedCheckerHash, byteIdentical: true },
  crash: null,
  mutation: {
    total: 12,
    caught: 12,
    detail: mutationDetail,
    commitSha: evidence.commitSha,
    runId: evidence.runId,
    checkerHash: evidence.checkerHash,
    runFixtureIdentity: evidence.fixtureIdentity,
    mutationFixture: { seed: 7, chunks: 24, manifestDigest: "e".repeat(64), identity: fixtureIdentity({ seed: 7, chunks: 24, manifestDigest: "e".repeat(64) }) },
  },
  checkerSource: evidence.checkerSource,
  sonarqube: { gate: "PASSED", project: SONAR_PROJECT_KEY, branch: "main", analysisId: "analysis-1", revision: evidence.commitSha, source: "live", checkedAt: "now", analysisAt: "now", issuesTotal: 0, findings: [], conditions: [], evidenceHash: "hash" },
  agentWorkflow: { enabled: true, complete: true, chainValid: true, roles: ["sonar_audit", "tirion_handoff", "receipt_handoff"], handoffs: [] },
};
const rows = (count) => Array.from({ length: count }, (_, index) => ({
  chunk: index + 1,
  table: "items",
  status: "ok",
  digest: `digest-${index + 1}`,
  rows: 1,
}));

const partial = buildReceipt({ ...base, results: rows(5) }, evidence);
assert.equal(partial.decision, "DO NOT RELEASE", "a 5-of-40 result set must fail closed");
assert.equal(decide(partial, evidence), "DO NOT RELEASE");
const noMutationRun = buildReceipt({ ...base, mutation: { total: 0, caught: 0 }, results: rows(40) }, evidence);
assert.equal(noMutationRun.decision, "DO NOT RELEASE", "an unrun mutation set must not pass by comparing 0 with 0");
const dir = mkdtempSync(join(tmpdir(), "receipt-completeness-"));
try {
  assert.throws(() => writeReceipt(dir, partial, tmpdir()), /incomplete receipt/);
  const full = buildReceipt({ ...base, results: rows(40) }, evidence);
  assert.equal(full.decision, "SAFE TO RELEASE", "a complete, otherwise-passing receipt remains eligible");
  const fullPath = writeReceipt(dir, full, tmpdir());
  assert.equal(JSON.parse(readFileSync(fullPath, "utf8")).results.length, 40);
  const corruptResults = rows(40);
  corruptResults[0] = { ...corruptResults[0], status: "corrupt", error: "source chunk could not be decompressed" };
  const rejected = buildReceipt({ ...base, results: corruptResults }, evidence);
  assert.equal(rejected.decision, "DO NOT RELEASE");
  assert.equal(rejected.failed[0].error, "source chunk could not be decompressed");
  const rejectedPath = writeReceipt(dir, rejected, tmpdir());
  assert.equal(JSON.parse(readFileSync(rejectedPath, "utf8")).decision, "DO NOT RELEASE");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("PASS: partial receipts cannot be SAFE TO RELEASE or written");
console.log("PASS: receipts without a completed mutation set fail closed");
console.log("PASS: a complete receipt remains eligible when every other gate passes");
