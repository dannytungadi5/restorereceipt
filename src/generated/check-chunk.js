/**
 * @typedef {'ok' | 'corrupt' | 'drifted' | 'short'} ChunkStatus
 * @typedef {{ id: string, table: string, sha256: string, rows: number }} Entry
 * @typedef {{ bytes: Buffer, sha256: string, rows: number | null }} Restored
 */

/**
 * Classify a restored chunk payload against its manifest entry.
 * @param {Restored} restored
 * @param {Entry} entry
 * @returns {ChunkStatus}
 */
export function checkChunk(restored, entry) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(restored.bytes.toString("utf8"));
  } catch {
    return "corrupt";
  }
  if (!Array.isArray(parsed)) {
    return "corrupt";
  }
  if (parsed.length < entry.rows) {
    return "short";
  }
  if (restored.sha256 !== entry.sha256) {
    return "drifted";
  }
  return "ok";
}
