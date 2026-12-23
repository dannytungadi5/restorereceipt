import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { renderMorningReport } from "./src/report.js";

const root = mkdtempSync(join(tmpdir(), "restorereceipt-report-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("report orders the decision and fixture-only RTO before per-chunk actions", () => {
  const dataDir = join(root, "fixture");
  mkdirSync(dataDir, { recursive: true });
  const intact = Buffer.from('[{"id":1}]');
  const changed = Buffer.from('[{"id":2}]');
  writeFileSync(join(dataDir, "chunk-1.json.gz"), gzipSync(intact));
  writeFileSync(join(dataDir, "chunk-2.json.gz"), gzipSync(changed));
  const manifest = { entries: [
    { id: 1, file: "chunk-1.json.gz", sha256: createHash("sha256").update(intact).digest("hex") },
    { id: 2, file: "chunk-2.json.gz", sha256: createHash("sha256").update(intact).digest("hex") },
  ] };
  const receipt = {
    runId: "sample-test", decision: "DO NOT RELEASE", rtoSeconds: 0,
    failed: [
      { chunk: 1, table: "orders", status: "drifted" },
      { chunk: 2, table: "payments", status: "short" },
    ],
  };

  const report = renderMorningReport(receipt, manifest, dataDir, root);
  assert.ok(report.indexOf("Decision:") < report.indexOf("Restore time:"));
  assert.ok(report.indexOf("Restore time:") < report.indexOf("Chunk 1"));
  assert.match(report, /Restore time: <1 s\. Fixture-only measurement/);
  assert.match(report, /Fixture-only measurement/);
  assert.match(report, /Chunk 1 .*Source copy matches manifest digest\. Action: restore again from the source copy/);
  assert.match(report, /Chunk 2 .*Source copy does not match manifest digest\. Action: replace the source copy/);
});
