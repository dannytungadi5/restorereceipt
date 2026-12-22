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
  if (!existsSync(source)) {
    throw new Error(`Chunk source file not found: ${source} (chunk ${entry.id})`);
  }
  const raw = gunzipSync(readFileSync(source));
  const parsed = JSON.parse(raw.toString("utf8"));
  // A chunk whose payload is not the row array still gets restored: the restorer's job is to
  // put back what the backup holds, and the verifier is what judges whether that is acceptable.

  mkdirSync(targetDir, { recursive: true });
  const target = join(targetDir, `chunk-${entry.id}.json`);
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, JSON.stringify(parsed));
  renameSync(tmp, target);
  return {
    chunkId: entry.id,
    table: entry.table,
    status: "restored",
    idempotencyKey,
    bytes: raw.byteLength,
    rows: Array.isArray(parsed) ? parsed.length : null,
  };
}
