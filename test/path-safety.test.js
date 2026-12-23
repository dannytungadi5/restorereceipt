import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveWithin } from "../src/path-safety.js";

test("resolveWithin refuses lexical traversal and allows a safe new child", () => {
  const root = mkdtempSync(join(tmpdir(), "path-safety-"));
  try {
    assert.throws(() => resolveWithin(root, "../outside.json", "test path"), /path escapes the trusted base directory/);
    assert.equal(resolveWithin(root, "new-directory/file.json", "test path"), join(root, "new-directory", "file.json"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveWithin refuses a symlink that points outside the trusted base", () => {
  const root = mkdtempSync(join(tmpdir(), "path-safety-root-"));
  const outside = mkdtempSync(join(tmpdir(), "path-safety-outside-"));
  try {
    mkdirSync(join(root, "link-parent"), { recursive: true });
    symlinkSync(outside, join(root, "link-parent", "outside"), "dir");
    assert.throws(() => resolveWithin(root, "link-parent/outside/new-file.json", "test path"), /symlink escapes the trusted base directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
