import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

/**
 * @typedef {{ id: number, amount: number, note: string }} FixtureRow
 * @typedef {'orders' | 'users' | 'payments' | 'sessions' | 'ledger' | 'items'} FixtureTable
 * @typedef {{ id: number, table: FixtureTable, file: string, bytes: number, sha256: string, rows: number }} ManifestEntry
 * @typedef {{ seed: number, chunks: number, entries: ManifestEntry[] }} FixtureManifest
 */

const TABLES = /** @type {const} */ (['orders', 'users', 'payments', 'sessions', 'ledger', 'items']);

/**
 * Create a deterministic 32-bit PRNG.
 * @param {number} seed
 * @returns {() => number}
 */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Build deterministic gzipped JSON chunks and a manifest.
 * @param {{ seed?: number, chunks?: number, outDir?: string }} [options]
 * @returns {Promise<FixtureManifest>}
 */
export async function makeFixture({ seed = 1, chunks = 40, outDir = 'fixture/data' } = {}) {
  const random = mulberry32(seed);
  mkdirSync(outDir, { recursive: true });

  /** @type {ManifestEntry[]} */
  const entries = [];
  let nextRowId = 1;

  for (let id = 1; id <= chunks; id += 1) {
    const table = TABLES[(id - 1) % TABLES.length];
    const rowCount = 5 + Math.floor(random() * 16);
    /** @type {FixtureRow[]} */
    const rows = [];

    for (let i = 0; i < rowCount; i += 1) {
      rows.push({
        id: nextRowId++,
        amount: Math.round(random() * 100000) / 100,
        note: `chunk-${id}-row-${i}-${Math.floor(random() * 0xffffffff).toString(16).padStart(8, '0')}`,
      });
    }

    const file = `chunk-${id}.json.gz`;
    // The digest is taken over the restored form, not the compressed file: the receipt has to
    // prove that what came back out matches what went in, and the manifest is that record.
    const plain = Buffer.from(JSON.stringify(rows), 'utf8');
    const gzipped = gzipSync(plain);
    writeFileSync(join(outDir, file), gzipped);

    entries.push({
      id,
      table,
      file,
      bytes: plain.length,
      sha256: createHash('sha256').update(plain).digest('hex'),
      rows: rows.length,
    });
  }

  /** @type {FixtureManifest} */
  const manifest = { seed, chunks, entries };
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
