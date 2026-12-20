/**
 * RemoteBranchPrune
 *
 * Deletes REMOTE branches left behind by a closed or merged pull request, as part of
 * the worktree cleanup cycle. GitHub's "delete branch on merge" never touches branches
 * of PRs closed without merging, so they piled up. Not responsible for local branches
 * (local-branch-prune.ts) or worktrees.
 *
 * A branch is deleted only when ALL of these hold — anything unknown keeps it:
 * - its name has the shape the system generates (`<feature|bugfix|chore>/t<id>-…`);
 * - a CLOSED or MERGED PR from it has exactly the current tip as head, and no PR from
 *   it is open;
 * - no open PR uses it as head or base;
 * - its task is not live while a worktree for it still exists;
 * - the tip is unchanged when re-read right before the delete.
 * Deleted work stays reachable on the PR, where the branch can be restored.
 */

import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '../../../../../config/logger';
import type { OwnerRepo } from '../../../../github/owner-repo';
import type { PullRequestHead } from '../../../../github/pr-head-lookup';
import type { RegisteredWorktree } from '../worktree/worktree-git-list';
import { deleteRemoteRef, listOpenPrRefs, type GhRunner } from './remote-branch-prune-github';
import type { GitResult } from './work-preserved';

const execFileAsync = promisify(execFile);
const logger = createLogger('git-operations/remote-branch-prune');

/** Bounds how much one cycle can remove; failed attempts count too. */
export const MAX_DELETE_COMMANDS_PER_CYCLE = 5;
const GIT_TIMEOUT_MS = 60_000;
/**
 * The shape branch-name-generator.ts produces with a task id. `refactor/` and `docs/`
 * are left out on purpose: they appear only with AI naming and are also used by hand.
 */
const SYSTEM_BRANCH = /^(?:feature|bugfix|chore)\/t(\d+)-[a-z0-9-]+$/;

/** Failed deletions, oldest first. In-process only: a restart merely resets the order. */
const failedDeletesInProcess = new Set<string>();

/** Injectable collaborators. */
export interface RemoteBranchPruneDeps {
  git?: (args: string[], cwd: string) => Promise<GitResult>;
  gh?: GhRunner;
  resolveRepo?: (repoDir: string) => Promise<OwnerRepo | null>;
  listPullRequestsForHead?: (repoDir: string, branch: string) => Promise<PullRequestHead[] | null>;
  listWorktrees?: (repoDir: string) => Promise<RegisteredWorktree[]>;
  isTaskLive?: (taskId: number) => Promise<boolean>;
  failedDeletes?: Set<string>;
}

/** What one cycle did. */
export interface RemoteBranchPruneResult {
  /** Remote branches with the system's name shape. */
  examined: number;
  deleted: string[];
  /** Set when the cycle stopped without being able to judge. */
  skipped?:
    | 'ls-remote-failed'
    | 'repo-unresolved'
    | 'pr-lookup-failed'
    | 'open-pr-list-failed'
    | 'worktree-list-failed';
}

interface Candidate {
  branch: string;
  tip: string;
  taskId: number;
}

// NOTE: DB and GitHub modules are imported lazily, as in local-branch-prune.ts.
const defaultDeps: Required<RemoteBranchPruneDeps> = {
  git: async (args, cwd) => {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
      });
      return { code: 0, stdout };
    } catch {
      return { code: -1, stdout: '' };
    }
  },
  gh: async (args) => {
    const { runGhCommand } = await import('../../../../github/gh-client');
    // skipLog: failures are reported once, by this module's warn.
    return runGhCommand(args, undefined, { skipLog: true });
  },
  resolveRepo: async (dir) => {
    const { ownerRepoFromGitRemote } = await import('../../../../github/git-exec');
    return ownerRepoFromGitRemote(dir);
  },
  listPullRequestsForHead: async (dir, branch) => {
    const { listPullRequestsForHead } = await import('../../../../github/pr-head-lookup');
    return listPullRequestsForHead(dir, branch);
  },
  listWorktrees: async (dir) => {
    const { listRegisteredWorktrees } = await import('../worktree/worktree-git-list');
    return listRegisteredWorktrees(dir);
  },
  isTaskLive: async (taskId) => {
    const { liveTaskWorktreePaths } = await import('../../../worktree-keep-list');
    // NOTE: The path need not exist; only its `task-<id>-` name is read. This applies the
    // keep-list's own liveness rule (and its fail-safe) to a worktree of any name.
    return (await liveTaskWorktreePaths([`task-${taskId}-probe`])).size > 0;
  },
  failedDeletes: failedDeletesInProcess,
};

/** `ls-remote` rows as branch → tip. */
function parseHeads(stdout: string): Map<string, string> {
  const heads = new Map<string, string>();
  for (const m of stdout.matchAll(/^([0-9a-f]{40,})\trefs\/heads\/(\S+?)\r?$/gm)) {
    heads.set(m[2]!, m[1]!);
  }
  return heads;
}

/** Number of the newest closed/merged PR that preserves `tip`, or null to keep the branch. */
function preservingPr(prs: PullRequestHead[], tip: string): number | null {
  if (prs.some((pr) => pr.state === 'OPEN')) return null;
  const numbers = prs
    .filter((pr) => (pr.state === 'CLOSED' || pr.state === 'MERGED') && pr.headRefOid === tip)
    .map((pr) => pr.number);
  return numbers.length > 0 ? Math.max(...numbers) : null;
}

/** Candidates whose task is finished, or which have no worktree left. */
async function withoutLiveWork<T extends Candidate>(
  candidates: T[],
  worktrees: RegisteredWorktree[],
  isTaskLive: (taskId: number) => Promise<boolean>,
): Promise<T[]> {
  const kept: T[] = [];
  for (const candidate of candidates) {
    const { branch, taskId } = candidate;
    const hasWorktree = worktrees.some(
      (w) => w.branch === branch || basename(w.path).startsWith(`task-${taskId}-`),
    );
    // Unknown liveness counts as live.
    if (hasWorktree && (await isTaskLive(taskId).catch(() => true))) continue;
    kept.push(candidate);
  }
  return kept;
}

/**
 * Delete remote branches whose closed or merged PR preserves their tip (see the module
 * header for the exact conditions).
 *
 * @param baseDir - Main repository root; its `origin` names the target / origin を持つリポジトリのルート
 * @param deps - Overrides for tests / テスト用の差し替え
 * @returns Candidate count and the deleted branch names / 候補数と削除したブランチ名
 */
export async function pruneClosedPrRemoteBranches(
  baseDir: string,
  deps: RemoteBranchPruneDeps = {},
): Promise<RemoteBranchPruneResult> {
  const d = { ...defaultDeps, ...deps };
  const result: RemoteBranchPruneResult = { examined: 0, deleted: [] };
  const skip = (skipped: NonNullable<RemoteBranchPruneResult['skipped']>, detail?: string) => {
    logger.warn(
      { reason: skipped, detail },
      '[pruneClosedPrRemoteBranches] Skipping this cycle; nothing deleted',
    );
    return { ...result, skipped };
  };

  const listed = await d.git(['ls-remote', '--heads', 'origin'], baseDir);
  if (listed.code !== 0) return skip('ls-remote-failed');
  const candidates: Candidate[] = [];
  for (const [branch, tip] of parseHeads(listed.stdout)) {
    const id = SYSTEM_BRANCH.exec(branch)?.[1];
    if (id) candidates.push({ branch, tip, taskId: Number(id) });
  }
  result.examined = candidates.length;
  if (candidates.length === 0) return result;

  const repo = await d.resolveRepo(baseDir);
  if (!repo) return skip('repo-unresolved');

  const closed: Array<Candidate & { pr: number }> = [];
  for (const candidate of candidates) {
    const prs = await d.listPullRequestsForHead(baseDir, candidate.branch).catch(() => null);
    if (!prs) return skip('pr-lookup-failed', candidate.branch);
    const pr = preservingPr(prs, candidate.tip);
    if (pr !== null) closed.push({ ...candidate, pr });
  }
  if (closed.length === 0) return result;

  // Listed after the per-branch lookups to keep the gap before deleting short.
  const open = await listOpenPrRefs(d.gh, repo);
  if (!open.ok) return skip('open-pr-list-failed', open.reason);
  const inUse = new Set(open.prs.flatMap((pr) => [pr.headRefName, pr.baseRefName]));

  let worktrees: RegisteredWorktree[];
  try {
    worktrees = await d.listWorktrees(baseDir);
  } catch (error) {
    return skip('worktree-list-failed', String(error));
  }
  const deletable = await withoutLiveWork(
    closed.filter((c) => !inUse.has(c.branch)),
    worktrees,
    d.isTaskLive,
  );

  // Branches that failed before go last, so they cannot use up every cycle's budget.
  const key = (branch: string) => JSON.stringify([baseDir, branch]);
  const failed = [...d.failedDeletes];
  deletable.sort((a, b) => failed.indexOf(key(a.branch)) - failed.indexOf(key(b.branch)));

  let commands = 0;
  for (const { branch, tip, pr } of deletable) {
    if (commands >= MAX_DELETE_COMMANDS_PER_CYCLE) break;
    const ref = `refs/heads/${branch}`;
    const now = await d.git(['ls-remote', '--heads', 'origin', ref], baseDir);
    if (now.code !== 0 || parseHeads(now.stdout).get(branch) !== tip) continue;

    commands++;
    const error = await deleteRemoteRef(d.gh, repo, branch);
    // Delete before add so that a repeated failure moves to the back of the queue.
    d.failedDeletes.delete(key(branch));
    if (error) {
      d.failedDeletes.add(key(branch));
      logger.warn(
        { err: error, branch, pr },
        '[pruneClosedPrRemoteBranches] Failed to delete remote branch',
      );
      continue;
    }
    result.deleted.push(branch);
    logger.warn({ branch, pr }, '[pruneClosedPrRemoteBranches] Deleted remote branch');
  }
  return result;
}
