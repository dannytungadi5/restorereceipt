import { existsSync, readFileSync } from "node:fs";
import { resolveWithin } from "./path-safety.js";

const HASH_RE = /^[a-f0-9]{64}$/i;
const IDENTITY_FIELDS = [
  "commitSha",
  "checkerHash",
  "committedCheckerHash",
  "checkerSource",
  "checkerArtifactMatch",
  "manifestDigest",
  "fixtureSeed",
  "fixtureIdentity",
];

export function readControlFingerprint(path, currentRunEvidence, baseDir) {
  const safePath = resolveWithin(baseDir, path, "control fingerprint");
  if (!existsSync(safePath)) throw new Error("control fingerprint is missing; refusing a release decision");
  const baseline = JSON.parse(readFileSync(safePath, "utf8"));
  const mismatches = IDENTITY_FIELDS.filter((field) => baseline[field] !== currentRunEvidence[field]);
  if (!HASH_RE.test(baseline.fingerprint ?? "") || mismatches.length) {
    throw new Error(`stale control fingerprint; mismatched ${mismatches.join(", ") || "fingerprint"}`);
  }
  return baseline.fingerprint;
}
