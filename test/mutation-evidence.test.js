import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyMutationEvidence, assertMutationEvidence } from "../src/mutation-evidence.js";
import { fixtureIdentity } from "../src/identity.js";

const manifestDigest = "c".repeat(64);
const expected = {
  commitSha: "a".repeat(40),
  runId: "run-42",
  checkerHash: "b".repeat(64),
  fixtureIdentity: fixtureIdentity({ seed: 1, chunks: 40, manifestDigest }),
};
const mutationManifestDigest = "d".repeat(64);
const mutationFixture = {
  seed: 7,
  chunks: 24,
  manifestDigest: mutationManifestDigest,
  identity: fixtureIdentity({ seed: 7, chunks: 24, manifestDigest: mutationManifestDigest }),
};
const base = {
  ...expected,
  total: 12,
  caught: 12,
  mutationFixture,
};

test("matching mutation evidence passes identity checks", () => {
  assert.deepEqual(classifyMutationEvidence(base, expected), []);
  assert.equal(assertMutationEvidence(base, expected), base);
});

test("each mutation-evidence identity failure is classified separately", () => {
  const cases = [
    [{ ...base, commitSha: "e".repeat(40) }, "commit mismatch"],
    [{ ...base, runId: "another-run" }, "run id mismatch"],
    [{ ...base, checkerHash: "f".repeat(64) }, "checker hash mismatch"],
    [{ ...base, fixtureIdentity: "9".repeat(64) }, "fixture identity mismatch"],
  ];
  for (const [value, category] of cases) {
    assert.deepEqual(classifyMutationEvidence(value, expected), [category]);
    assert.throws(() => assertMutationEvidence(value, expected), new RegExp(category));
  }
});

test("invalid mutation fixture identity and missed mutations have their own failure classes", () => {
  assert.ok(classifyMutationEvidence({ ...base, mutationFixture: { ...mutationFixture, identity: "0".repeat(64) } }, expected)
    .includes("mutation fixture identity mismatch"));
  assert.ok(classifyMutationEvidence({ ...base, caught: 11 }, expected)
    .includes("mutation cases were not all caught"));
});
