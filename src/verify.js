import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolveWithin } from "./path-safety.js";

/**
 * @typedef {'ok' | 'corrupt' | 'drifted' | 'short'} ChunkStatus
 * @typedef {{
 *   id: string, table: string, file: string, sha256: string, rows: number
 * }} ChunkEntry
 * @typedef {{
 *   bytes: Buffer, sha256: string, rows: number
 * }} ChunkPayload
 * @typedef {(restored: ChunkPayload, entry: ChunkEntry) => ChunkStatus} ChunkChecker
 * @typedef {{
 *   chunk: string, table: string, status: ChunkStatus,
 *   digest: string, rows: number, error?: string
 * }} VerifyResult
 */

/**
 * @param {Buffer} buf
 * @returns {string}
 */
export function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Verify a restored chunk file against its manifest entry.
 * @param {{ entry: ChunkEntry, targetDir: string, check: ChunkChecker }} args
 * @returns {VerifyResult}
 */
export function verifyChunk({ entry, targetDir, check, baseDir }) {
  const safeTargetDir = resolveWithin(baseDir, targetDir, "verification target directory");
  const chunkPath = resolveWithin(safeTargetDir, `chunk-${entry.id}.json`, "verification target file");
  const bytes = readFileSync(chunkPath);
  const digest = sha256Hex(bytes);
  const parsed = JSON.parse(bytes.toString("utf8"));
  const rows = Array.isArray(parsed) ? parsed.length : 0;
  if (parsed && typeof parsed === "object" && typeof parsed.__restoreError === "string") {
    return { chunk: entry.id, table: entry.table, status: "corrupt", digest, rows, error: parsed.__restoreError };
  }

  if (typeof check !== "function") {
    throw new Error("checker unavailable");
  }

  /** @type {ChunkStatus} */
  let status;
  /** @type {string | undefined} */
  let error;
  try {
    status = check({ bytes, sha256: digest, rows }, entry);
  } catch (err) {
    status = "corrupt";
    error = err instanceof Error ? err.message : String(err);
  }

  const result = { chunk: entry.id, table: entry.table, status, digest, rows };
  return error === undefined ? result : { ...result, error };
}
