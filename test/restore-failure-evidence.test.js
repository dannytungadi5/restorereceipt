import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { renderMorningReport } from "../src/report.js";
import { restoreChunk } from "../src/restore.js";
import { verifyChunk } from "../src/verify.js";

const cases = [
  { name: "bad-gzip", bytes: Buffer.from("not gzip"), expected: "source chunk could not be decompressed" },
  { name: "bad-json", bytes: gzipSync(Buffer.from("{unreadable")), expected: "source chunk contains unreadable JSON" },
];

test("malformed source chunks become corrupt evidence for a refusal report", () => {
  const root = mkdtempSync(join(tmpdir(), "restore-failure-evidence-"));
  const dataDir = join(root, "data");
  const targetDir = join(root, "target");
  const runDir = join(root, "run");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  try {
    const failures = [];
    for (const [index, item] of cases.entries()) {
      const entry = { id: index + 1, table: "items", file: `${item.name}.gz`, sha256: "a".repeat(64), rows: 1 };
      writeFileSync(join(dataDir, entry.file), item.bytes);
      const restored = restoreChunk({ entry, runId: "malformed-source-test", dataDir, targetDir, doneSet: new Set(), baseDir: root });
      assert.equal(restored.status, "corrupt");
      assert.equal(restored.error, item.expected);
      const result = verifyChunk({ entry, targetDir, check: () => "ok", baseDir: root });
      assert.equal(result.status, "corrupt");
      assert.equal(result.error, item.expected);
      failures.push({ chunk: result.chunk, table: result.table, status: result.status, error: result.error });
    }
    const report = renderMorningReport({ runId: "malformed-source-test", decision: "DO NOT RELEASE", rtoSeconds: 1, failed: failures }, {
      entries: cases.map((item, index) => ({ id: index + 1, table: "items" })),
    }, dataDir, root);
    assert.match(report, /DO NOT RELEASE/);
    assert.match(report, /source chunk could not be decompressed/);
    assert.throws(() => restoreChunk({ entry: { id: 99, table: "items", file: "../../escape.gz", sha256: "a".repeat(64), rows: 1 }, runId: "malformed-source-test", dataDir, targetDir, doneSet: new Set(), baseDir: root }), /escapes the trusted base directory/);
    const marker = JSON.parse(readFileSync(join(targetDir, "chunk-1.json"), "utf8"));
    assert.equal(marker.__restoreError, cases[0].expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

