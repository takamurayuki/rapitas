/**
 * auto-merge local base merge
 *
 * Merges the base into a DIRTY PR's head in a throwaway worktree and pushes it, for conflicts only
 * GitHub sees (it ignores `.gitattributes` `merge=union`). NOT responsible for filing the
 * conflict-resolution task — the caller does that whenever this returns false.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { runGitCommand } from '../../github/git-exec';
import {
  CONFLICT_TASK_ACTIVE_STATUSES,
  conflictTaskTitle,
} from '../../github/conflict-task-identity';
import { recordTransition } from '../transition-recorder';
import { readHoldStatus } from './hold-status';

const log = createLogger('workflow:auto-merge-watcher');

/** A base merge was pushed to the PR head; metadata carries the pushed SHA. */
export const LOCAL_MERGED_CAUSE = 'auto_merge_conflict_local_merged';

/** Branches that are a base somewhere: never a push target. */
const PROTECTED_BRANCHES = ['develop', 'main', 'master'];

// Every git call is bounded: a hung one would stall the whole watcher pass.
const NETWORK_TIMEOUT_MS = 120_000;
const LOCAL_TIMEOUT_MS = 60_000;

/** The PR whose head is to be brought up to date. */
export interface LocalMergeBranches {
  headBranch: string;
  baseBranch: string;
}

/** Whether a base merge was already pushed for this PR at this head. */
function alreadyMergedAt(
  records: { metadata: string | null }[],
  prNumber: number,
  headSha: string,
): boolean {
  return records.some((r) => {
    try {
      const m = JSON.parse(r.metadata ?? '{}') as { prNumber?: unknown; headSha?: unknown };
      return m.prNumber === prNumber && m.headSha === headSha;
    } catch {
      return false;
    }
  });
}

/**
 * Merge `origin/<base>` into the PR head in a temporary worktree and push it without force.
 * Never throws; false means "carry on and file the conflict task".
 *
 * @param c - Candidate task, PR and checkout. / 対象タスク・PR・チェックアウト
 * @param branches - The PR's head and base branches. / PRのheadとbase
 * @returns True only when a merge commit was pushed. / mergeコミットをpushできたときだけtrue
 */
export async function tryLocalBaseMerge(
  c: { taskId: number; prNumber: number; cwd: string },
  { headBranch, baseBranch }: LocalMergeBranches,
): Promise<boolean> {
  if (headBranch === baseBranch || PROTECTED_BRANCHES.includes(headBranch)) return false;

  const git = (args: string[], cwd: string, timeoutMs = LOCAL_TIMEOUT_MS) =>
    runGitCommand(args, cwd, { timeoutMs });
  let tempDir: string | null = null;
  let worktree: string | null = null;

  try {
    const records = await prisma.workflowTransition.findMany({
      where: { taskId: c.taskId, cause: LOCAL_MERGED_CAUSE },
      select: { metadata: true },
    });
    // An in-flight resolver pushes to the same branch; do not race it.
    const active = await prisma.task.findFirst({
      where: {
        githubPrId: c.prNumber,
        title: { startsWith: conflictTaskTitle(c.prNumber) },
        status: { in: CONFLICT_TASK_ACTIVE_STATUSES },
      },
      select: { id: true },
    });
    if (active) return false;

    await git(['fetch', 'origin', baseBranch, headBranch], c.cwd, NETWORK_TIMEOUT_MS);
    const head = await git(['rev-parse', `refs/remotes/origin/${headBranch}`], c.cwd);
    // Still DIRTY after our own push: local merging did not help, so file the task.
    if (alreadyMergedAt(records, c.prNumber, head)) return false;

    tempDir = await mkdtemp(join(tmpdir(), 'rapitas-local-merge-'));
    const noHooks = join(tempDir, 'no-hooks');
    await mkdir(noHooks);
    worktree = join(tempDir, 'wt');
    await git(['worktree', 'add', '--detach', worktree, head], c.cwd, NETWORK_TIMEOUT_MS);

    // Hooks need installed dependencies, which this worktree lacks; CI checks the pushed commit.
    const unhooked = ['-c', `core.hooksPath=${noHooks}`];
    try {
      await runGitCommand(
        [...unhooked, 'merge', '--no-ff', '--no-edit', `refs/remotes/origin/${baseBranch}`],
        worktree,
        // A real conflict is an expected outcome, not an error worth logging.
        { skipLog: true, timeoutMs: LOCAL_TIMEOUT_MS },
      );
    } catch (err) {
      await runGitCommand(['merge', '--abort'], worktree, {
        skipLog: true,
        timeoutMs: LOCAL_TIMEOUT_MS,
      }).catch(() => {});
      log.info(
        { err, taskId: c.taskId, prNumber: c.prNumber },
        '[auto-merge] Local base merge failed',
      );
      return false;
    }
    const merged = await git(['rev-parse', 'HEAD'], worktree);
    // "Already up to date" would push nothing and leave the PR stuck while looking resolved.
    if (merged === head) return false;
    await git(
      [...unhooked, 'push', 'origin', `HEAD:refs/heads/${headBranch}`],
      worktree,
      NETWORK_TIMEOUT_MS,
    );

    const status = await readHoldStatus(c.taskId);
    await recordTransition({
      taskId: c.taskId,
      fromStatus: status,
      toStatus: status,
      actor: 'system',
      cause: LOCAL_MERGED_CAUSE,
      phase: 'verify',
      metadata: {
        prNumber: c.prNumber,
        headSha: merged,
        baseBranch,
        reason: `merged ${baseBranch} into ${headBranch} and pushed`,
      },
    });
    log.info(
      { taskId: c.taskId, prNumber: c.prNumber, headSha: merged },
      '[auto-merge] Merged the base locally and pushed — no conflict task needed',
    );
    return true;
  } catch (err) {
    log.warn(
      { err, taskId: c.taskId, prNumber: c.prNumber },
      '[auto-merge] Local base merge failed',
    );
    return false;
  } finally {
    if (tempDir) await cleanup(c.cwd, tempDir, worktree);
  }
}

/** Remove the throwaway worktree and its temp directory (best-effort). */
async function cleanup(cwd: string, tempDir: string, worktree: string | null): Promise<void> {
  const options = { skipLog: true, timeoutMs: LOCAL_TIMEOUT_MS };
  const removed = worktree
    ? await runGitCommand(['worktree', 'remove', '--force', worktree], cwd, options)
        .then(() => true)
        .catch(() => false)
    : true;
  await rm(tempDir, { recursive: true, force: true, maxRetries: 3 }).catch((err) =>
    log.warn({ err, tempDir }, '[auto-merge] Could not delete the temporary merge directory'),
  );
  // Only when removal failed: prune also drops other missing worktrees' registrations.
  if (!removed) await runGitCommand(['worktree', 'prune'], cwd, options).catch(() => {});
}
