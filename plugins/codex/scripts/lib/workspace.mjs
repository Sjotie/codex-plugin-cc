import fs from "node:fs";
import path from "node:path";

import { ensureGitRepository } from "./git.mjs";

function hasGitMarkerInAncestors(dir) {
  let current = path.resolve(dir);
  for (;;) {
    try {
      fs.lstatSync(path.join(current, ".git"));
      return true;
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
        return true;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

function mightBeInGitRepository(cwd) {
  if (typeof cwd !== "string" || !cwd) {
    return true;
  }
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) {
    return true;
  }
  if (hasGitMarkerInAncestors(cwd)) {
    return true;
  }
  try {
    const canonical = fs.realpathSync(cwd);
    if (canonical !== path.resolve(cwd)) {
      return hasGitMarkerInAncestors(canonical);
    }
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
      return true;
    }
  }
  return false;
}

export function resolveWorkspaceRoot(cwd) {
  if (!mightBeInGitRepository(cwd)) {
    return cwd;
  }
  try {
    return ensureGitRepository(cwd);
  } catch {
    return cwd;
  }
}
