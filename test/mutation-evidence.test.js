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
  commitSha: expected.commitSha,
  runId: expected.runId,
  checkerHash: expected.checkerHash,
  runFixtureIdentity: expected.fixtureIdentity,
  total: 12,
  caught: 12,
  detail: Array.from({ length: 12 }, (_, index) => {
    const kind = ["object-payload", "empty-array", "duplicate-rows", "value-drift", "truncated-rows"][index % 5];
    const status = { "object-payload": "corrupt", "empty-array": "short", "duplicate-rows": "drifted", "value-drift": "drifted", "truncated-rows": "short" }[kind];
    return { chunk: index + 1, kind, status, expectedStatus: status, caught: true };
  }),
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
    [{ ...base, runFixtureIdentity: "9".repeat(64) }, "run fixture identity mismatch"],
  ];
  for (const [value, category] of cases) {
    assert.deepEqual(classifyMutationEvidence(value, expected), [category]);
    assert.throws(() => assertMutationEvidence(value, expected), new RegExp(category));
  }
});

test("wrong counts cannot shrink the mutation set", () => {
  const shortened = { ...base, total: 5, caught: 5, detail: base.detail.slice(0, 5) };
  assert.ok(classifyMutationEvidence(shortened, expected).includes("mutation cases were not all caught"));
});

test("wrong non-ok classifications do not count as caught", () => {
  const wrongStatus = {
    ...base,
    detail: base.detail.map((item, index) => index === 0 ? { ...item, status: "drifted", caught: true } : item),
  };
  assert.ok(classifyMutationEvidence(wrongStatus, expected).includes("mutation case status does not match planted corruption kind"));
  assert.throws(() => assertMutationEvidence(wrongStatus, expected), /status does not match/);
});

test("invalid mutation fixture identity and missed mutations have their own failure classes", () => {
  assert.ok(classifyMutationEvidence({ ...base, mutationFixture: { ...mutationFixture, identity: "0".repeat(64) } }, expected)
    .includes("mutation fixture identity mismatch"));
  assert.ok(classifyMutationEvidence({ ...base, caught: 11 }, expected)
    .includes("mutation cases were not all caught"));
});
