import { fixtureIdentity } from "./identity.js";

const HASH_RE = /^[a-f0-9]{64}$/i;

export function classifyMutationEvidence(result, expected) {
  const failures = [];
  if (!result || typeof result !== "object") return ["missing mutation evidence"];
  if (result.commitSha !== expected.commitSha) failures.push("commit mismatch");
  if (result.runId !== expected.runId) failures.push("run id mismatch");
  if (result.checkerHash !== expected.checkerHash || !HASH_RE.test(result.checkerHash ?? "")) failures.push("checker hash mismatch");
  if (result.fixtureIdentity !== expected.fixtureIdentity || !HASH_RE.test(result.fixtureIdentity ?? "")) failures.push("fixture identity mismatch");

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
  if (!Number.isSafeInteger(result.total) || result.total <= 0 ||
      !Number.isSafeInteger(result.caught) || result.caught !== result.total) {
    failures.push("mutation cases were not all caught");
  }
  return failures;
}

export function assertMutationEvidence(result, expected) {
  const failures = classifyMutationEvidence(result, expected);
  if (failures.length) throw new Error(`refusing mutation evidence: ${failures.join(", ")}`);
  return result;
}
