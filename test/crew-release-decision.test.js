import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReceipt, decide, reasonFor } from "../src/receipt.js";
import { SONAR_PROJECT_KEY } from "../src/sonar.js";

const runEvidence = {
  commitSha: "a".repeat(40),
  checkerHash: "b".repeat(64),
  manifestDigest: "c".repeat(64),
  fixtureSeed: 6,
  sonarProject: SONAR_PROJECT_KEY,
  sonarBranch: "main",
  sonarRevision: "a".repeat(40),
};
const base = {
  runId: "crew-release-decision-test",
  startedAt: "2026-12-23T00:00:00.000Z",
  endedAt: "2026-12-23T00:01:00.000Z",
  chunksTotal: 40,
  rtoSeconds: 60,
  fingerprint: "same-fingerprint",
  controlFingerprint: "same-fingerprint",
  commitSha: runEvidence.commitSha,
  checkerHash: runEvidence.checkerHash,
  manifestDigest: runEvidence.manifestDigest,
  fixtureSeed: runEvidence.fixtureSeed,
  crash: null,
  mutation: { total: 12, caught: 12 },
  checkerSource: "tirion",
  sonarqube: {
    gate: "PASSED",
    project: SONAR_PROJECT_KEY,
    branch: runEvidence.sonarBranch,
    analysisId: "analysis-1",
    revision: runEvidence.commitSha,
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

test("clean pass with complete matching run evidence and succeeded handoffs can be SAFE TO RELEASE", () => {
  const clean = buildReceipt({ ...base, results: rows() }, runEvidence);
  assert.equal(clean.agentWorkflow.enabled, true);
  assert.equal(clean.agentWorkflow.complete, true);
  assert.equal(clean.agentWorkflow.handoffs.length, 3);
  assert.ok(clean.agentWorkflow.handoffs.every((handoff) => handoff.status === "succeeded"));
  assert.equal(clean.commitSha, runEvidence.commitSha);
  assert.equal(clean.checkerHash, runEvidence.checkerHash);
  assert.equal(clean.manifestDigest, runEvidence.manifestDigest);
  assert.equal(clean.fixtureSeed, runEvidence.fixtureSeed);
  assert.equal(clean.decision, "SAFE TO RELEASE");
  assert.equal(decide(clean, runEvidence), "SAFE TO RELEASE");
});

test("failed chunk still prevents release with complete crew handoffs", () => {
  const dirty = buildReceipt({ ...base, results: rows(new Map([[12, "corrupt"]])) }, runEvidence);
  assert.equal(dirty.agentWorkflow.complete, true);
  assert.equal(dirty.chunksFailed, 1);
  assert.equal(dirty.decision, "DO NOT RELEASE");
  assert.equal(decide(dirty, runEvidence), "DO NOT RELEASE");
  assert.ok(reasonFor(dirty, runEvidence).includes("chunk 12 (items) corrupt"));
});

test("disabled crew cannot authorize a release even if handoff data is present", () => {
  const disabled = buildReceipt({
    ...base,
    agentWorkflow: { ...base.agentWorkflow, enabled: false },
    results: rows(),
  }, runEvidence);
  assert.equal(disabled.decision, "DO NOT RELEASE");
  assert.ok(reasonFor(disabled, runEvidence).includes("registered workflow roles or handoffs are incomplete"));
});

test("missing or mismatched bound evidence refuses release", () => {
  const clean = buildReceipt({ ...base, results: rows() }, runEvidence);
  assert.equal(decide(clean), "DO NOT RELEASE");
  assert.ok(reasonFor(clean).includes("current run evidence is unavailable"));

  for (const field of ["commitSha", "checkerHash", "manifestDigest", "fixtureSeed", "sonarProject", "sonarBranch", "sonarRevision"]) {
    const missing = { ...runEvidence };
    delete missing[field];
    assert.equal(decide(clean, missing), "DO NOT RELEASE", `${field} missing`);
  }

  for (const [field, value] of [
    ["commitSha", "d".repeat(40)],
    ["checkerHash", "d".repeat(64)],
    ["manifestDigest", "d".repeat(64)],
    ["fixtureSeed", 7],
  ]) {
    const changed = { ...clean, [field]: value };
    assert.equal(decide(changed, runEvidence), "DO NOT RELEASE", `${field} mismatch`);
    assert.ok(reasonFor(changed, runEvidence).length > 0, `${field} mismatch reason`);
  }

  const otherProject = { ...clean, sonarqube: { ...clean.sonarqube, project: "other_project" } };
  assert.equal(decide(otherProject, runEvidence), "DO NOT RELEASE");
  assert.ok(reasonFor(otherProject, runEvidence).includes("sonarqube project does not match the pinned project"));

  const otherRevision = { ...clean, sonarqube: { ...clean.sonarqube, revision: "d".repeat(40) } };
  assert.equal(decide(otherRevision, runEvidence), "DO NOT RELEASE");
  assert.ok(reasonFor(otherRevision, runEvidence).includes("sonarqube analysis revision does not match the current commit"));

  const missingAnalysis = { ...clean, sonarqube: { ...clean.sonarqube, analysisId: "" } };
  assert.equal(decide(missingAnalysis, runEvidence), "DO NOT RELEASE");

  assert.equal(decide(clean, { ...runEvidence, sonarRevision: "d".repeat(40) }), "DO NOT RELEASE");
});
