/**
 * workflow-auto-commit-reuse-push
 *
 * Pushes the task branch when the auto-commit epilogue REUSES an already-open
 * PR instead of creating one. Not responsible for PR creation, base sync, or
 * deciding whether a PR exists.
 *
 * NOTE: Moved here from routes/workflow/workflow-auto-commit-reuse-push.ts
 * (task 1599) so the CI-repair round can push from the services layer; the
 * routes file re-exports this module for existing importers.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { createLogger } from '../../../config/logger';
import { annotatePushError } from '../../agents/orchestrator/git-operations/pr/create/push-failure-output';

const execFileAsync = promisify(execFile);
const log = createLogger('routes:workflow:auto-commit:reuse-push');

// NOTE: the limit also covers the pre-push hook, which typechecks the frontend and
// the backend first. That took over 120 s under load, so the old limit killed real
// pushes mid-hook (tasks 1813 and 1818, 2026-12-06). 10 min still bounds a hang.
const GIT_PUSH_TIMEOUT_MS = 600_000;

const NON_FAST_FORWARD_RE = /non-fast-forward|fetch first|tip of your current branch is behind/i;

/** Outcome of {@link pushExistingPrBranch}. */
export interface ReusePushResult {
  success: boolean;
  error?: string;
  /** Masked tail of the hook/git output of a failed push. / push の出力の末尾 */
  pushOutput?: string;
}

/** Minimal git runner shape — injectable so tests never mock child_process globally. */
export type GitPushRunner = (
  args: string[],
  opts: { cwd: string; timeout: number },
) => Promise<unknown>;

const defaultRunner: GitPushRunner = (args, opts) => execFileAsync('git', args, opts);

/**
 * Push `branch` to origin so an existing PR picks up the newly saved commit.
 *
 * Exists because createPullRequest (the create path) pushes before opening a
 * PR, but the task-scoped "already has open PR — reusing" short-circuit in the
 * epilogue returned success WITHOUT pushing. Every ci_repair fix — which by
 * definition targets an open PR — was therefore committed locally and never
 * reached GitHub (tasks 995 and 1002, 2026-09-20; concern #10694).
 *
 * No rename-on-divergence fallback here: the PR is bound to THIS branch name,
 * so a non-fast-forward push must surface as a failure, not move the work to
 * a branch the PR does not watch.
 *
 * @param cwd - Worktree / repository directory. / 作業ディレクトリ
 * @param branch - Branch the open PR was created from. / PR の head ブランチ
 * @param run - git runner (default: execFile git); injectable for tests. / git 実行関数
 * @returns success, or the git error message. / 成否と git のエラー
 */
export async function pushExistingPrBranch(
  cwd: string,
  branch: string,
  run: GitPushRunner = defaultRunner,
): Promise<ReusePushResult> {
  try {
    await run(['push', 'origin', branch], { cwd, timeout: GIT_PUSH_TIMEOUT_MS });
    log.info({ cwd, branch }, '[Workflow] Pushed task branch to the existing PR');
    return { success: true };
  } catch (raw) {
    const message = raw instanceof Error ? raw.message : String(raw);
    // NOTE: the raw error carries unmasked stdout/stderr, so only the rebuilt one is logged.
    const err = annotatePushError(raw);
    const { pushOutput } = err;
    if (NON_FAST_FORWARD_RE.test(message)) {
      // NOTE: A non-fast-forward rejection means the remote PR branch advanced (conflict
      // resolution / ci_repair pushed first). It is a safe, expected refusal and the failure
      // is surfaced to the caller via the returned error, so ERROR would double-report it.
      // Auth/network failures below stay ERROR.
      log.warn(
        { err, cwd, branch, pushOutput },
        '[Workflow] Push to the existing PR branch rejected (non-fast-forward)',
      );
    } else {
      log.error(
        { err, cwd, branch, pushOutput },
        '[Workflow] Push to the existing PR branch failed',
      );
    }
    return { success: false, error: err.message, pushOutput };
  }
}
