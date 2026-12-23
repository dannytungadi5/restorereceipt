import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { resolveWithin } from "./path-safety.js";

/**
 * @param {string} prevHead
 * @param {{ chunkId: string, digest: string, status: string }} entry
 * @returns {string}
 */
export function chainStep(prevHead, { chunkId, digest, status }) {
  return createHash("sha256")
    .update(`${prevHead}|${chunkId}|${digest}|${status}`)
    .digest("hex");
}

/**
 * @param {Array<{ chunkId: string, status: string, digest: string }>} entries
 * @param {string} head
 * @returns {string}
 */
export function fingerprint(entries, head) {
  const lines = entries.map(({ chunkId, status, digest }) => `${chunkId}:${status}:${digest}`);
  const payload = lines.length > 0 ? `${lines.join("\n")}\n${head}` : `\n${head}`;
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * @returns {string}
 */
export function emptyHead() {
  return createHash("sha256").update("restorereceipt-genesis").digest("hex");
}

/**
 * @param {string} logPath
 * @param {unknown} record
 * @returns {void}
 */
export function appendToLog(logPath, record, baseDir) {
  const safeLogPath = resolveWithin(baseDir, logPath, "run evidence log");
  mkdirSync(dirname(safeLogPath), { recursive: true });
  const line = `${JSON.stringify(record)}\n`;
  appendFileSync(safeLogPath, line);
  process.stdout.write(line);
}
