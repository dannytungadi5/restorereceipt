import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { fixtureIdentity } from "../src/identity.js";
import { renderMorningReport, writeMorningReport } from "../src/report.js";
import { buildReceipt, writeReceipt } from "../src/receipt.js";
import { restoreChunk } from "../src/restore.js";
import { SONAR_PROJECT_KEY } from "../src/sonar.js";
import { verifyChunk } from "../src/verify.js";

const cases = [
  { name: "bad-gzip", bytes: Buffer.from("not gzip"), expected: "source chunk could not be decompressed" },
  { name: "bad-json", bytes: gzipSync(Buffer.from("{unreadable")), expected: "source chunk contains unreadable JSON" },
  { name: "missing", bytes: null, expected: "source chunk file is missing" },
];

function makeReceipt(results) {
  const commitSha = "a".repeat(40);
  const checkerHash = "b".repeat(64);
  const committedCheckerHash = checkerHash;
  const manifestDigest = "c".repeat(64);
  const fixtureSeed = 1;
  const runId = "missing-source-test";
  const runFixtureIdentity = fixtureIdentity({ seed: fixtureSeed, chunks: cases.length, manifestDigest });
  const mutationDetail = Array.from({ length: 12 }, (_, index) => {
    const kind = ["object-payload", "empty-array", "duplicate-rows", "value-drift", "truncated-rows"][index % 5];
    const status = { "object-payload": "corrupt", "empty-array": "short", "duplicate-rows": "drifted", "value-drift": "drifted", "truncated-rows": "short" }[kind];
    return { chunk: index + 1, kind, status, expectedStatus: status, caught: true };
  });
  const currentRunEvidence = {
    commitSha, checkerHash, committedCheckerHash, checkerSource: "committed", checkerArtifactMatch: true,
    manifestDigest, fixtureSeed, fixtureIdentity: runFixtureIdentity, runId,
    sonarProject: SONAR_PROJECT_KEY, sonarBranch: "main", sonarRevision: commitSha,
  };
  const mutationFixtureDigest = "e".repeat(64);
  const receipt = buildReceipt({
    runId, startedAt: "2026-12-23T00:00:00.000Z", endedAt: "2026-12-23T00:00:01.000Z",
    chunksTotal: cases.length, results, rtoSeconds: 1, fingerprint: "same", controlFingerprint: "same",
    commitSha, checkerHash, manifestDigest, fixtureSeed, fixtureIdentity: runFixtureIdentity,
    checkerArtifact: { path: "src/generated/check-chunk.js", source: "committed", loadedHash: checkerHash, committedHash: committedCheckerHash, byteIdentical: true },
    crash: null,
    mutation: {
      total: 12, caught: 12, detail: mutationDetail, commitSha, runId, checkerHash,
      runFixtureIdentity,
      mutationFixture: { seed: 7, chunks: 24, manifestDigest: mutationFixtureDigest, identity: fixtureIdentity({ seed: 7, chunks: 24, manifestDigest: mutationFixtureDigest }) },
    },
    checkerSource: "committed",
    sonarqube: { gate: "PASSED", project: SONAR_PROJECT_KEY, branch: "main", analysisId: "analysis-missing-source", revision: commitSha, source: "test", checkedAt: "now", analysisAt: "now", issuesTotal: 0, findings: [], conditions: [], evidenceHash: "hash" },
    agentWorkflow: { enabled: true, complete: true, chainValid: true, roles: ["sonar_audit", "tirion_handoff", "receipt_handoff"], handoffs: [] },
  }, currentRunEvidence);
  return { receipt, currentRunEvidence };
}

test("malformed and missing source chunks produce corrupt evidence, a refusal receipt, and report", () => {
  const root = mkdtempSync(join(tmpdir(), "restore-failure-evidence-"));
  const dataDir = join(root, "data");
  const targetDir = join(root, "target");
  const runDir = join(root, "run");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  try {
    const results = [];
    const entries = [];
    for (const [index, item] of cases.entries()) {
      const entry = { id: index + 1, table: "items", file: `${item.name}.gz`, sha256: "a".repeat(64), rows: 1 };
      const sourcePath = join(dataDir, entry.file);
      if (item.bytes === null) {
        writeFileSync(sourcePath, gzipSync(Buffer.from("[]")));
        rmSync(sourcePath);
        assert.equal(existsSync(sourcePath), false);
      } else {
        writeFileSync(sourcePath, item.bytes);
      }
      const restored = restoreChunk({ entry, runId: "missing-source-test", dataDir, targetDir, doneSet: new Set(), baseDir: root });
      assert.equal(restored.status, "corrupt");
      assert.equal(restored.error, item.expected);
      const result = verifyChunk({ entry, targetDir, check: () => "ok", baseDir: root });
      assert.equal(result.status, "corrupt");
      assert.equal(result.error, item.expected);
      results.push({ chunk: result.chunk, table: result.table, status: result.status, digest: result.digest, rows: result.rows, error: result.error });
      entries.push(entry);
    }

    const manifest = { entries };
    const { receipt } = makeReceipt(results);
    assert.equal(receipt.decision, "DO NOT RELEASE");
    const receiptPath = writeReceipt(runDir, receipt, root);
    const storedReceipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    assert.equal(storedReceipt.decision, "DO NOT RELEASE");
    assert.equal(storedReceipt.failed.find((item) => item.chunk === 3).error, "source chunk file is missing");

    const reportPath = writeMorningReport(runDir, storedReceipt, manifest, dataDir, root);
    const report = readFileSync(reportPath, "utf8");
    assert.match(report, /Decision: \*\*DO NOT RELEASE\*\*/);
    assert.match(report, /Chunk 3 .*Evidence: source chunk file is missing/);
    assert.match(report, /Source copy does not match manifest digest\. Action: replace the source copy/);

    assert.throws(() => restoreChunk({ entry: { id: 99, table: "items", file: "../../escape.gz", sha256: "a".repeat(64), rows: 1 }, runId: "missing-source-test", dataDir, targetDir, doneSet: new Set(), baseDir: root }), /escapes the trusted base directory/);
    const marker = JSON.parse(readFileSync(join(targetDir, "chunk-1.json"), "utf8"));
    assert.equal(marker.__restoreError, cases[0].expected);

    const preview = renderMorningReport(storedReceipt, manifest, dataDir, root);
    assert.match(preview, /source chunk file is missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
