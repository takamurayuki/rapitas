/**
 * GitOperations — PR Branch Push
 *
 * Pushes the working branch ahead of PR creation without clobbering a diverged
 * remote branch. Not responsible for creating the PR.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { createLogger } from '../../../../../../config/logger';
import { traceCurrentVerifyStage } from '../../../../../workflow/verify-stage/stage-recorder';
import { annotatePushError } from './push-failure-output';
import { isBranchAlreadyPublished } from './remote-branch-head';

// NOTE: execFile (array-args, no shell) so branch names are literal argv elements.
const execFileAsync = promisify(execFile);
// NOTE: Keeps the pre-split logger name so existing log signatures do not change.
const logger = createLogger('git-operations/pr-create-ops');

// Local git reads/writes; bounds a lock-contention or auth-prompt hang.
const GIT_OP_TIMEOUT_MS = 60_000;
// NOTE: `git push` runs the pre-push hook, which typechecks both packages
// (~30s idle). Under load it outran the old 120s; the kill then reported a
// push that had already landed as failed and blocked the task (1800,
// 2026-12-06). 10 minutes still bounds an auth-prompt hang.
const GIT_SLOW_OP_TIMEOUT_MS = 600_000;
// NOTE: a typechecking hook can outgrow execFile's 1MB default, and the overflow
// error would then replace the real reason.
const PUSH_OPTS = { timeout: GIT_SLOW_OP_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };

/** Matches git's various "remote is ahead / you must fetch first" push errors. */
function isNonFastForwardError(message: string): boolean {
  return /non-fast-forward|\[rejected\]|fetch first|tip of your current branch is behind|Updates were rejected/i.test(
    message,
  );
}

/**
 * Push the current branch for PR creation, tolerant of a DIVERGED remote branch.
 *
 * A plain `git push -u origin <branch>` fails non-fast-forward when origin already
 * has a branch of the same name from an earlier run (common because the branch
 * namer collapses many tasks to `feature/implement-task`). Rather than
 * force-pushing — which could rewrite a still-open PR or merged history — this
 * renames the local branch to a commit-unique name and pushes that, so a PR can
 * always be created without clobbering anything.
 *
 * @param cwd - Repository / worktree directory / リポジトリ・worktree ディレクトリ
 * @param branch - The branch the agent worked on / エージェントの作業ブランチ
 * @returns The branch name actually published (renamed on divergence) / 実際に公開したブランチ名
 * @throws Non-divergence push failures (auth, network, hook), masked and carrying `pushOutput`. /
 *         分岐以外の push 失敗は伏せ字済みの例外にして送出。
 */
export function pushBranchForPr(cwd: string, branch: string): Promise<string> {
  return traceCurrentVerifyStage('push', () => pushOrRename(cwd, branch));
}

async function pushOrRename(cwd: string, branch: string): Promise<string> {
  // Only the PR is missing: pushing again would just re-run the hook (task 1862).
  if (await isBranchAlreadyPublished(cwd, branch)) {
    logger.info(`[createPullRequest] origin/${branch} already has this commit — skipping push`);
    return branch;
  }
  try {
    return await pushWithDivergenceFallback(cwd, branch);
  } catch (error) {
    // Masked only here, after divergence was classified on the raw message.
    throw annotatePushError(error);
  }
}

async function pushWithDivergenceFallback(cwd: string, branch: string): Promise<string> {
  try {
    await execFileAsync('git', ['push', '-u', 'origin', branch], { cwd, ...PUSH_OPTS });
    return branch;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!isNonFastForwardError(msg)) throw error;

    const { stdout: sha } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd,
      timeout: GIT_OP_TIMEOUT_MS,
    });
    const unique = `${branch}-${sha.trim()}`;
    logger.warn(
      `[createPullRequest] origin/${branch} has diverged; pushing unique branch ${unique} instead`,
    );
    // Rename the local branch so HEAD (and gh's inferred PR head) match the push.
    await execFileAsync('git', ['branch', '-M', unique], { cwd, timeout: GIT_OP_TIMEOUT_MS });
    try {
      await execFileAsync('git', ['push', '-u', 'origin', unique], { cwd, ...PUSH_OPTS });
    } catch (err2) {
      const msg2 = err2 instanceof Error ? err2.message : String(err2);
      if (!isNonFastForwardError(msg2)) throw err2;
      // The commit-unique branch also diverged — it is tied to THIS exact commit,
      // so a lease-guarded force can only restore identical work.
      await execFileAsync('git', ['push', '-u', '--force-with-lease', 'origin', unique], {
        cwd,
        ...PUSH_OPTS,
      });
    }
    return unique;
  }
}
