import { dirname, isAbsolute, relative, resolve } from "node:path";
import { lstatSync, realpathSync } from "node:fs";

function escapes(root, candidate) {
  const fromRoot = relative(root, candidate);
  return fromRoot === ".." || fromRoot.startsWith("../") || fromRoot.startsWith("..\\") || isAbsolute(fromRoot);
}

function realpathOfNearestExistingPath(path, label) {
  let current = path;
  while (true) {
    try {
      return { path: current, realPath: realpathSync(current) };
    } catch (error) {
      if (!error || !["ENOENT", "ENOTDIR"].includes(error.code)) {
        throw new Error(`refusing ${label}: unable to verify the path within its trusted base`);
      }
      let isSymlink = false;
      try {
        isSymlink = lstatSync(current).isSymbolicLink();
      } catch (statError) {
        if (!statError || !["ENOENT", "ENOTDIR"].includes(statError.code)) {
          throw new Error(`refusing ${label}: unable to verify the path within its trusted base`);
        }
      }
      if (isSymlink) throw new Error(`refusing ${label}: unresolved symlink in path`);
      const parent = dirname(current);
      if (parent === current) throw new Error(`refusing ${label}: unable to resolve a path beneath the trusted base`);
      current = parent;
    }
  }
}

/** Resolve a path beneath an explicit trusted base, refusing traversal and escaping symlinks. */
export function resolveWithin(baseDirectory, candidatePath, label = "path") {
  if (typeof baseDirectory !== "string" || baseDirectory.length === 0 ||
      typeof candidatePath !== "string" || candidatePath.length === 0) {
    throw new Error(`refusing ${label}: a non-empty base and path are required`);
  }

  const basePath = resolve(baseDirectory);
  const resolvedPath = resolve(basePath, candidatePath);
  const relativePath = relative(basePath, resolvedPath);
  if (relativePath === ".." || relativePath.startsWith("../") || relativePath.startsWith("..\\") || isAbsolute(relativePath)) {
    throw new Error(`refusing ${label}: path escapes the trusted base directory`);
  }

  const realBaseAncestor = realpathOfNearestExistingPath(basePath, label);
  const realBasePath = resolve(realBaseAncestor.realPath, relative(realBaseAncestor.path, basePath));
  const realTargetAncestor = realpathOfNearestExistingPath(resolvedPath, label);
  const realTargetPath = resolve(realTargetAncestor.realPath, relative(realTargetAncestor.path, resolvedPath));
  if (escapes(realBasePath, realTargetPath)) {
    throw new Error(`refusing ${label}: symlink escapes the trusted base directory`);
  }

  return resolvedPath;
}
