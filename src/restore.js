import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

/**
 * @typedef {{
 *   id: string, table: string, file: string, sha256: string, rows: number
 * }} ChunkEntry
 * @typedef {{ entry: ChunkEntry, runId: string, dataDir: string, targetDir: string, doneSet: Set<string> }} RestoreArgs
 * @typedef {{
 *   chunkId: string, table?: string, status: 'skipped' | 'restored',
 *   idempotencyKey: string, bytes?: number, rows?: number
 * }} RestoreResult
 */

/**
 * Restore one compressed chunk into targetDir, skipping chunks already done in this run.
 * @param {RestoreArgs} args
 * @returns {RestoreResult}
 */
export function restoreChunk({ entry, runId, dataDir, targetDir, doneSet }) {
  const idempotencyKey = createHash("sha256").update(`${runId}:${entry.id}`).digest("hex");
  if (doneSet.has(entry.id)) {
    return { chunkId: entry.id, status: "skipped", idempotencyKey };
  }
  const source = join(dataDir, entry.file);
  let failure = "";
  let raw;
  if (!existsSync(source)) {
    failure = "source chunk file is missing";
  } else {
    try {
      raw = gunzipSync(readFileSync(source));
    } catch {
      failure = "source chunk could not be decompressed";
    }
  }

  let parsed;
  if (!failure) {
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      failure = "source chunk contains unreadable JSON";
    }
  }

  // A bad source still gets a durable target marker so the normal checker can produce a
  // chunk-level refusal, receipt and report instead of aborting the workflow without evidence.
  if (failure) parsed = { __restoreError: failure };

  mkdirSync(targetDir, { recursive: true });
  const target = join(targetDir, `chunk-${entry.id}.json`);
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, JSON.stringify(parsed));
  renameSync(tmp, target);
  const result = {
    chunkId: entry.id,
    table: entry.table,
    status: failure ? "corrupt" : "restored",
    idempotencyKey,
    bytes: raw?.byteLength ?? 0,
    rows: Array.isArray(parsed) ? parsed.length : null,
  };
  return failure ? { ...result, error: failure } : result;
}
