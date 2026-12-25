import { ensureGitRepository } from "./git.mjs";

/**
 * With timeoutMs, a git that gives no answer in time throws (ETIMEDOUT): the
 * root is then unknown, and cwd may be a folder inside another root.
 * @param {string} cwd
 * @param {{ timeoutMs?: number }} [options]
 */
export function resolveWorkspaceRoot(cwd, { timeoutMs } = {}) {
  try {
    return ensureGitRepository(cwd, { timeoutMs });
  } catch (error) {
    if (error?.code === "ETIMEDOUT") throw error;
    return cwd;
  }
}
