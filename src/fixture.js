import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { resolveWithin } from "./path-safety.js";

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
export async function makeFixture({ seed = 1, chunks = 40, outDir = 'fixture/data', baseDir = process.cwd() } = {}) {
  const safeOutDir = resolveWithin(baseDir, outDir, "fixture output directory");
  const random = mulberry32(seed);
  mkdirSync(safeOutDir, { recursive: true });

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
    writeFileSync(resolveWithin(safeOutDir, file, "fixture chunk file"), gzipped);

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
  writeFileSync(resolveWithin(safeOutDir, 'manifest.json', "fixture manifest"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = { seed: Number(process.env.FIXTURE_SEED ?? 1), chunks: Number(process.env.FIXTURE_CHUNKS ?? 40), outDir: process.env.FIXTURE_DIR ?? "fixture/data", baseDir: process.cwd() };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!["--seed", "--chunks", "--out-dir"].includes(key) || args[index + 1] === undefined) {
      throw new Error("usage: npm run fixture [--seed N] [--chunks N] [--out-dir PATH]");
    }
    const value = args[++index];
    if (key === "--seed") options.seed = Number(value);
    if (key === "--chunks") options.chunks = Number(value);
    if (key === "--out-dir") options.outDir = value;
  }
  if (!Number.isSafeInteger(options.seed) || options.seed < 0 || options.seed > 0xffffffff ||
      !Number.isSafeInteger(options.chunks) || options.chunks < 1 || options.chunks > 10000 ||
      typeof options.outDir !== "string" || options.outDir.length === 0) {
    throw new Error("fixture seed must be 0..4294967295, chunks 1..10000, and output directory must be non-empty and stay inside the current working directory");
  }
  const manifest = await makeFixture(options);
  console.log(`fixture generated: seed ${manifest.seed}, ${manifest.chunks} chunks at ${options.outDir}`);
}
