import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReceipt, decide, reasonFor } from "../src/receipt.js";

const base = {
  runId: "crew-release-decision-test",
  startedAt: "2026-12-23T00:00:00.000Z",
  endedAt: "2026-12-23T00:01:00.000Z",
  chunksTotal: 40,
  rtoSeconds: 60,
  fingerprint: "same-fingerprint",
  controlFingerprint: "same-fingerprint",
  crash: null,
  mutation: { total: 12, caught: 12 },
  checkerSource: "tirion",
  sonarqube: {
    gate: "PASSED",
    project: "project",
    branch: "main",
    source: "live",
    checkedAt: "now",
    analysisAt: "now",
    issuesTotal: 0,
    findings: [],
    conditions: [],
    evidenceHash: "hash",
  },
  agentWorkflow: {
    enabled: true,
    complete: true,
    roles: ["sonar_audit", "tirion_handoff", "receipt_handoff"],
    handoffs: [
      { role: "sonar_audit", to: "tirion_handoff", status: "succeeded" },
      { role: "tirion_handoff", to: "receipt_handoff", status: "succeeded" },
      { role: "receipt_handoff", to: "run receipt", status: "succeeded" },
    ],
  },
};
const rows = (statusByChunk = new Map()) => Array.from({ length: 40 }, (_, index) => ({
  chunk: index + 1,
  table: "items",
  status: statusByChunk.get(index + 1) ?? "ok",
  digest: `digest-${index + 1}`,
  rows: 1,
}));

test("clean pass with all three succeeded crew handoffs can be SAFE TO RELEASE", () => {
  const clean = buildReceipt({ ...base, results: rows() });
  assert.equal(clean.agentWorkflow.enabled, true);
  assert.equal(clean.agentWorkflow.complete, true);
  assert.equal(clean.agentWorkflow.handoffs.length, 3);
  assert.ok(clean.agentWorkflow.handoffs.every((handoff) => handoff.status === "succeeded"));
  assert.equal(clean.decision, "SAFE TO RELEASE");
  assert.equal(decide(clean), "SAFE TO RELEASE");
});

test("failed chunk still prevents release with complete crew handoffs", () => {
  const dirty = buildReceipt({ ...base, results: rows(new Map([[12, "corrupt"]])) });
  assert.equal(dirty.agentWorkflow.complete, true);
  assert.equal(dirty.chunksFailed, 1);
  assert.equal(dirty.decision, "DO NOT RELEASE");
  assert.equal(decide(dirty), "DO NOT RELEASE");
  assert.ok(reasonFor(dirty).includes("chunk 12 (items) corrupt"));
});

test("disabled crew cannot authorize a release even if handoff data is present", () => {
  const disabled = buildReceipt({
    ...base,
    agentWorkflow: { ...base.agentWorkflow, enabled: false },
    results: rows(),
  });
  assert.equal(disabled.decision, "DO NOT RELEASE");
  assert.ok(reasonFor(disabled).includes("registered workflow roles or handoffs are incomplete"));
});
