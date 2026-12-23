/**
 * Plant three documented corruptions in a generated fixture.
 *
 * The manifest keeps the digests of the GOOD chunks, so every planted change shows up
 * as a mismatch against the backup's own record. This script also writes a fixture document
 * describing the planted cases; run receipts are based on verifier results, not that document.
 *
 *   node scripts/plant-corruptions.mjs
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { resolveWithin } from "../src/path-safety.js";

const baseDir = process.cwd();
const dataDir = resolveWithin(baseDir, "fixture/data", "corruption fixture directory");
const manifestPath = resolveWithin(dataDir, "manifest.json", "corruption fixture manifest");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const byId = new Map(manifest.entries.map((e) => [e.id, e]));

/** @param {number} id */
const rowsOf = (id) => {
  const entry = byId.get(id);
  if (!entry) throw new Error(`no chunk ${id}`);
  const entryPath = resolveWithin(dataDir, entry.file, "corruption source chunk");
  return JSON.parse(gunzipSync(readFileSync(entryPath)).toString("utf8"));
};

const write = (id, rows) => {
  const entry = byId.get(id);
  writeFileSync(resolveWithin(dataDir, entry.file, "corruption target chunk"), gzipSync(Buffer.from(JSON.stringify(rows))));
};

const planted = [];

// 1. A drifted value: same rows, same length, one field changed. Digest mismatch, row count intact.
{
  const id = 12;
  const rows = rowsOf(id);
  rows[0].note = `${rows[0].note}-drift`;
  write(id, rows);
  planted.push({ chunk: id, table: byId.get(id).table, kind: "drifted", note: "one value changed after the digest was taken" });
}

// 2. A short chunk: the tail of the chunk never made it into the backup.
{
  const id = 27;
  const rows = rowsOf(id);
  const kept = rows.slice(0, Math.max(1, Math.floor(rows.length / 2)));
  write(id, kept);
  planted.push({ chunk: id, table: byId.get(id).table, kind: "short", note: `kept ${kept.length} of ${rows.length} rows` });
}

// 3. A corrupt chunk: valid gzip, but the payload is not the row array it should be.
{
  const id = 33;
  const entry = byId.get(id);
  writeFileSync(resolveWithin(dataDir, entry.file, "corruption target chunk"), gzipSync(Buffer.from(JSON.stringify({ broken: true }))));
  planted.push({ chunk: id, table: entry.table, kind: "corrupt", note: "payload is an object, not the expected row array" });
}

const digest = createHash("sha256").update(JSON.stringify(planted)).digest("hex").slice(0, 16);
const doc = [
  "# Planted corruptions",
  "",
  `Fixture seed ${manifest.seed}, ${manifest.chunks} chunks. Set ${digest}.`,
  "",
  "These are the demo corruptions, listed here so the fixture can be reproduced.",
  "The receipt is derived from the verifier results, not from this document.",
  "",
  "| chunk | table | kind | what changed |",
  "| --- | --- | --- | --- |",
  ...planted.map((p) => `| ${p.chunk} | ${p.table} | ${p.kind} | ${p.note} |`),
  "",
].join("\n");

writeFileSync(resolveWithin(baseDir, "fixture/corruptions.md", "corruption description"), doc);
writeFileSync(resolveWithin(baseDir, "fixture/corruptions.json", "corruption data"), JSON.stringify({ set: digest, planted }, null, 2));
console.log(`planted ${planted.length} corruptions: ${planted.map((p) => `${p.chunk}/${p.kind}`).join(", ")}`);
