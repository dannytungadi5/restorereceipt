import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const GIT = process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git";
const GIT_PATH = process.platform === "win32" ? "C:\\Windows\\System32;C:\\Program Files\\Git\\cmd" : "/usr/bin:/bin";
const COMMIT_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const BRANCH_RE = /^[A-Za-z0-9_.\/-]{1,100}$/;

function gitValue(args) {
  try {
    return execFileSync(GIT, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      env: { ...process.env, PATH: GIT_PATH },
    }).trim();
  } catch {
    return "";
  }
}

export function resolveCommitSha() {
  const head = gitValue(["rev-parse", "HEAD"]).toLowerCase();
  if (!COMMIT_RE.test(head)) throw new Error("could not resolve the checked-out Git commit");
  const actionsSha = process.env.GITHUB_SHA?.trim().toLowerCase() ?? "";
  if (process.env.GITHUB_ACTIONS === "true" && (!COMMIT_RE.test(actionsSha) || actionsSha !== head)) {
    throw new Error("checked-out HEAD does not match GITHUB_SHA; refusing to run");
  }
  if (actionsSha && COMMIT_RE.test(actionsSha) && actionsSha !== head) {
    throw new Error("checked-out HEAD does not match GITHUB_SHA; refusing to run");
  }
  return head;
}

export function resolveBranch(commitSha = resolveCommitSha()) {
  if (process.env.GITHUB_REF_TYPE === "tag") return "";
  const local = gitValue(["branch", "--show-current"]);
  if (local && BRANCH_RE.test(local)) return local;

  const actionBranch = process.env.GITHUB_HEAD_REF?.trim() || process.env.GITHUB_REF_NAME?.trim() || "";
  if (actionBranch && BRANCH_RE.test(actionBranch)) {
    const remoteRef = `refs/remotes/origin/${actionBranch}`;
    if (gitValue(["rev-parse", `${remoteRef}^{commit}`]).toLowerCase() === commitSha.toLowerCase()) {
      return actionBranch;
    }
  }
  return "";
}

export function committedFileBytes(commitSha, path) {
  if (!COMMIT_RE.test(commitSha ?? "") || !/^[A-Za-z0-9_.\/-]+$/.test(path ?? "")) return null;
  try {
    return execFileSync(GIT, ["show", `${commitSha}:${path}`], {
      encoding: "buffer",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      env: { ...process.env, PATH: GIT_PATH },
    });
  } catch {
    return null;
  }
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function fixtureIdentity({ seed, chunks, manifestDigest }) {
  return sha256Hex(Buffer.from(JSON.stringify({ seed, chunks, manifestDigest }), "utf8"));
}

export const CHECKER_PATH = "src/generated/check-chunk.js";
export { COMMIT_RE, BRANCH_RE };
