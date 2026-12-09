/**
 * GitOperations — Remote Branch Head
 *
 * Reads a branch's commit locally and on origin, to tell whether it is already
 * published. Not responsible for pushing. Anything unreadable is "unknown",
 * never "equal".
 */

import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const GIT_READ_TIMEOUT_MS = 60_000;
const SHA_RE = /^[0-9a-f]{40,}$/i;

async function readGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_READ_TIMEOUT_MS,
    });
    return String(stdout);
  } catch {
    return null;
  }
}

/**
 * @param cwd - Repository / worktree directory / 作業ディレクトリ
 * @param branch - Branch name / ブランチ名
 * @returns Commit of the local branch, or null when unreadable / ローカルの版
 */
export async function readLocalBranchHead(cwd: string, branch: string): Promise<string | null> {
  const sha = (await readGit(cwd, ['rev-parse', `refs/heads/${branch}`]))?.trim() ?? '';
  return SHA_RE.test(sha) ? sha : null;
}

/**
 * @param cwd - Repository / worktree directory / 作業ディレクトリ
 * @param branch - Branch name / ブランチ名
 * @returns Commit of the branch on origin, or null when absent or unreadable / リモートの版
 */
export async function readRemoteBranchHead(cwd: string, branch: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const out = await readGit(cwd, ['ls-remote', 'origin', ref]);
  // NOTE: ls-remote patterns match by suffix, so the ref name is compared exactly.
  for (const line of out?.split('\n') ?? []) {
    const [sha, name] = line.trim().split(/\s+/);
    if (name === ref && SHA_RE.test(sha)) return sha;
  }
  return null;
}

/**
 * @param cwd - Repository / worktree directory / 作業ディレクトリ
 * @param branch - Branch name / ブランチ名
 * @returns True only when both commits were read and are equal / 公開済みなら true
 */
export async function isBranchAlreadyPublished(cwd: string, branch: string): Promise<boolean> {
  const local = await readLocalBranchHead(cwd, branch);
  return local !== null && local === (await readRemoteBranchHead(cwd, branch));
}
