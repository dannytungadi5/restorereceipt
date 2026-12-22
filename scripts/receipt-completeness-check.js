import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReceipt, decide, writeReceipt } from "../src/receipt.js";

const base = {
  runId: "receipt-completeness-check",
  startedAt: "2026-12-23T00:00:00.000Z",
  endedAt: "2026-12-23T00:01:00.000Z",
  chunksTotal: 40,
  rtoSeconds: 60,
  fingerprint: "same-fingerprint",
  controlFingerprint: "same-fingerprint",
  crash: null,
  mutation: { total: 12, caught: 12 },
  checkerSource: "tirion",
  sonarqube: { gate: "PASSED", project: "project", branch: "main", source: "live", checkedAt: "now", analysisAt: "now", issuesTotal: 0, findings: [], conditions: [], evidenceHash: "hash" },
  agentWorkflow: { enabled: true, complete: true, roles: ["sonar_audit", "tirion_handoff", "receipt_handoff"], handoffs: [] },
};
const rows = (count) => Array.from({ length: count }, (_, index) => ({
  chunk: index + 1,
  table: "items",
  status: "ok",
  digest: `digest-${index + 1}`,
  rows: 1,
}));

const partial = buildReceipt({ ...base, results: rows(5) });
assert.equal(partial.decision, "DO NOT RELEASE", "a 5-of-40 result set must fail closed");
assert.equal(decide(partial), "DO NOT RELEASE");
const noMutationRun = buildReceipt({ ...base, mutation: { total: 0, caught: 0 }, results: rows(40) });
assert.equal(noMutationRun.decision, "DO NOT RELEASE", "an unrun mutation set must not pass by comparing 0 with 0");
const dir = mkdtempSync(join(tmpdir(), "receipt-completeness-"));
try {
  assert.throws(() => writeReceipt(dir, partial), /incomplete receipt/);
  const full = buildReceipt({ ...base, results: rows(40) });
  assert.equal(full.decision, "SAFE TO RELEASE", "a complete, otherwise-passing receipt remains eligible");
  const path = writeReceipt(dir, full);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).results.length, 40);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("PASS: partial receipts cannot be SAFE TO RELEASE or written");
console.log("PASS: receipts without a completed mutation set fail closed");
console.log("PASS: a complete receipt remains eligible when every other gate passes");
