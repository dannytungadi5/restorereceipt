import { fixtureIdentity } from "./identity.js";

const HASH_RE = /^[a-f0-9]{64}$/i;

export const EXPECTED_STATUS_BY_KIND = Object.freeze({
  "object-payload": "corrupt",
  "empty-array": "short",
  "duplicate-rows": "drifted",
  "value-drift": "drifted",
  "truncated-rows": "short",
});

export const EXPECTED_MUTATION_KIND_COUNTS = Object.freeze({
  "object-payload": 3,
  "empty-array": 3,
  "duplicate-rows": 2,
  "value-drift": 2,
  "truncated-rows": 2,
});

export function classifyMutationEvidence(result, expected) {
  const failures = [];
  if (!result || typeof result !== "object") return ["missing mutation evidence"];
  if (result.commitSha !== expected.commitSha) failures.push("commit mismatch");
  if (result.runId !== expected.runId) failures.push("run id mismatch");
  if (result.checkerHash !== expected.checkerHash || !HASH_RE.test(result.checkerHash ?? "")) failures.push("checker hash mismatch");
  if (result.runFixtureIdentity !== expected.fixtureIdentity || !HASH_RE.test(result.runFixtureIdentity ?? "")) failures.push("run fixture identity mismatch");

  const computedMutationFixture = fixtureIdentity({
    seed: result.mutationFixture?.seed,
    chunks: result.mutationFixture?.chunks,
    manifestDigest: result.mutationFixture?.manifestDigest,
  });
  if (result.mutationFixture?.identity !== computedMutationFixture ||
      !Number.isSafeInteger(result.mutationFixture?.seed) ||
      !Number.isSafeInteger(result.mutationFixture?.chunks) || result.mutationFixture.chunks <= 0 ||
      !HASH_RE.test(result.mutationFixture?.manifestDigest ?? "")) {
    failures.push("mutation fixture identity mismatch");
  }
  if (!Number.isSafeInteger(result.total) || result.total !== 12 ||
      !Number.isSafeInteger(result.caught) || result.caught !== result.total ||
      !Array.isArray(result.detail) || result.detail.length !== result.total) {
    failures.push("mutation cases were not all caught");
  } else {
    const seen = new Set();
    const kinds = new Map();
    for (const item of result.detail) {
      const expectedStatus = EXPECTED_STATUS_BY_KIND[item?.kind];
      if (!expectedStatus || item.status !== expectedStatus || item.expectedStatus !== expectedStatus || item.caught !== true ||
          !Number.isSafeInteger(item.chunk) || item.chunk < 1 || seen.has(item.chunk)) {
        failures.push("mutation case status does not match planted corruption kind");
        break;
      }
      seen.add(item.chunk);
      kinds.set(item.kind, (kinds.get(item.kind) ?? 0) + 1);
    }
    if (!Object.entries(EXPECTED_MUTATION_KIND_COUNTS).every(([kind, count]) => kinds.get(kind) === count)) {
      failures.push("mutation set does not contain the expected five corruption shapes and case counts");
    }
  }
  if (result.mutationFixture?.identity === result.runFixtureIdentity) {
    failures.push("mutation fixture identity is not distinct from the run fixture identity");
  }
  return failures;
}

export function assertMutationEvidence(result, expected) {
  const failures = classifyMutationEvidence(result, expected);
  if (failures.length) throw new Error(`refusing mutation evidence: ${failures.join(", ")}`);
  return result;
}
