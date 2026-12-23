/**
 * The mutation set: corruptions the harness has never seen.
 *
 * The three planted corruptions in fixture/data are the demo. This builds a second fixture
 * from a different seed, breaks a set of chunks in ways the demo never used, and asks the
 * same checker to judge them. A checker tuned to the demo scores badly here; one that
 * actually compares against the backup's record catches every case.
 *
 *   node scripts/mutation-check.js
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { makeFixture } from "../src/fixture.js";
import { getChecker } from "../src/tirion.js";
import { readSonarSnapshot } from "../src/sonar.js";
import { verifyChunk } from "../src/verify.js";

const work = "runs/mutation";
const dataDir = join(work, "data");
const targetDir = join(work, "target");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
mkdirSync(targetDir, { recursive: true });

const manifest = await makeFixture({ seed: 7, chunks: 24, outDir: dataDir });

/**
 * Deterministic picker so the set is reproducible but unrelated to the demo set. It reads bytes
 * out of a fixed digest rather than generating pseudo-random numbers, because the choice has to
 * be reproducible from the seed and nothing here should look like randomness.
 */
const pick = (index) => createHash("sha256").update(`mutation-${index}`).digest()[0] / 256;

const kinds = ["object-payload", "empty-array", "duplicate-rows", "value-drift", "truncated-rows"];
const cases = [];
const used = new Set();

for (let i = 0; i < 12; i += 1) {
  // Walk forward from a digest-chosen start until an unused chunk turns up, so the choice is
  // reproducible and can never spin on a collision.
  const n = manifest.entries.length;
  let slot = Math.floor(pick(i) * n);
  while (used.has(manifest.entries[slot].id)) slot = (slot + 1) % n;
  const entry = manifest.entries[slot];
  used.add(entry.id);
  const kind = kinds[i % kinds.length];
  const file = join(dataDir, entry.file);
  const { gunzipSync } = await import("node:zlib");
  const rows = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"));
  const good = rows;

  if (kind === "object-payload") writeFileSync(file, gzipSync(Buffer.from(JSON.stringify({ broken: true }))));
  if (kind === "empty-array") writeFileSync(file, gzipSync(Buffer.from(JSON.stringify([]))));
  if (kind === "duplicate-rows") writeFileSync(file, gzipSync(Buffer.from(JSON.stringify([...rows, ...rows]))));
  if (kind === "value-drift") {
    const copy = rows.map((r) => ({ ...r }));
    copy[copy.length - 1].amount = Number(copy[copy.length - 1].amount) + 1;
    writeFileSync(file, gzipSync(Buffer.from(JSON.stringify(copy))));
  }
  if (kind === "truncated-rows") writeFileSync(file, gzipSync(Buffer.from(JSON.stringify(rows.slice(0, 1)))));

  cases.push({ entry, kind, originalRows: good.length });
}

const logPath = join(work, "tirion-calls.jsonl");
const actionBranch = process.env.GITHUB_REF_TYPE === "tag"
  ? ""
  : process.env.GITHUB_HEAD_REF?.trim() || process.env.GITHUB_REF_NAME?.trim() || "";
const actionCommitSha = process.env.GITHUB_SHA?.trim() ?? "";
const sonarqube = process.env.REGEN_CHECKER === "1"
  ? await readSonarSnapshot({ branch: actionBranch, commitSha: actionCommitSha })
  : undefined;
const check = await getChecker(logPath, sonarqube);
if (!check) {
  const out = { total: cases.length, caught: 0, checker: "unavailable" };
  writeFileSync(join(work, "result.json"), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out));
  process.exit(1);
}

let caught = 0;
const detail = [];
for (const { entry, kind } of cases) {
  // Restore the mutated chunk the same way the crew would, then judge it.
  const { restoreChunk } = await import("../src/restore.js");
  restoreChunk({ entry, runId: "mutation", dataDir, targetDir, doneSet: new Set() });
  const result = verifyChunk({ entry, targetDir, check });
  const hit = result.status !== "ok";
  if (hit) caught += 1;
  detail.push({ chunk: entry.id, kind, status: result.status, caught: hit });
}

const out = {
  total: cases.length,
  caught,
  checker: "tirion",
  set: createHash("sha256").update(JSON.stringify(detail)).digest("hex").slice(0, 16),
  detail,
};
writeFileSync(join(work, "result.json"), JSON.stringify(out, null, 2));
console.log(`mutation set: caught ${caught}/${cases.length}`);
for (const d of detail) console.log(`  chunk ${d.chunk} ${d.kind} -> ${d.status} ${d.caught ? "caught" : "MISSED"}`);
process.exit(caught === cases.length ? 0 : 1);
