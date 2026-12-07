/**
 * ci-repair-round / ci-repair-push-step
 *
 * The push step of the CI-repair publication: push the committed fix to the
 * PR branch, take in a remote that update-branch advanced (one merge, never a
 * rebase), and confirm the remote head matches HEAD. Not responsible for
 * committing or for recording the outcome (ci-repair-publish.ts).
 */
import { createLogger } from '../../../config/logger';
import type { CiRepairPublishDeps, CiRepairPublishOutcome } from './ci-repair-publish';

const log = createLogger('workflow:ci-repair-publish');

const NON_FAST_FORWARD_RE = /non-fast-forward|fetch first|tip of your current branch is behind/i;
const SHA_RE = /^[0-9a-f]{40}$/i;

/** Result of {@link pushToPrBranch}. */
export type PushStepResult =
  | { ok: true; localHead: string; remoteHead: string }
  | {
      ok: false;
      outcome: Extract<CiRepairPublishOutcome, 'push_rejected' | 'push_failed' | 'canceled'>;
      reason?: string;
    };

/**
 * Read a ref as a full SHA, or null when git cannot answer.
 *
 * @param git - git runner / git 実行関数
 * @param cwd - Worktree / 作業場所
 * @param ref - Ref to resolve / 解決する ref
 * @returns SHA or null / SHA
 */
export async function revParse(
  git: CiRepairPublishDeps['git'],
  cwd: string,
  ref: string,
): Promise<string | null> {
  const out = (await git(['rev-parse', ref], cwd).catch(() => '')).trim();
  return SHA_RE.test(out) ? out : null;
}

/**
 * Push HEAD's branch to origin. A stop is re-checked right before EVERY push,
 * including the retry after a non-fast-forward merge (AGENTS.md: no push after a stop).
 *
 * @param d - Publication deps / 公開処理の依存
 * @param p - Task, worktree, branch and its remote-tracking ref / 対象
 * @returns The pushed heads, or why nothing (more) was pushed / 結果
 */
export async function pushToPrBranch(
  d: CiRepairPublishDeps,
  p: { taskId: number; cwd: string; branch: string; remoteRef: string },
): Promise<PushStepResult> {
  const { taskId, cwd, branch } = p;
  if (await d.isCancelled(taskId)) return { ok: false, outcome: 'canceled' };
  let pushed = await d.push(cwd, branch);
  if (!pushed.success && NON_FAST_FORWARD_RE.test(pushed.error ?? '')) {
    // update-branch moved only the remote; take it in once (no rebase: no history rewrite).
    const merged = await d
      .git(['merge', '--no-edit', `origin/${branch}`], cwd)
      .then(() => true)
      .catch(async (err: unknown) => {
        // Type-based resolution (task 1827) goes first; it commits on success and resets on failure.
        const s = await d.resolveConflicts?.({ taskId, cwd }).catch(() => null);
        if (s?.status === 'resolved') return true;
        await d.git(['merge', '--abort'], cwd).catch(() => '');
        log.warn(
          { err, taskId, branch },
          '[ci-repair-publish] merge of the remote head conflicted',
        );
        return false;
      });
    if (!merged) return { ok: false, outcome: 'push_rejected', reason: 'merge conflict' };
    // NOTE: Task 1599 R2 — a stop can land while the first push was being rejected.
    if (await d.isCancelled(taskId)) return { ok: false, outcome: 'canceled' };
    pushed = await d.push(cwd, branch);
    if (!pushed.success) return { ok: false, outcome: 'push_rejected', reason: pushed.error };
  } else if (!pushed.success) {
    return { ok: false, outcome: 'push_failed', reason: pushed.error };
  }
  const localHead = await revParse(d.git, cwd, 'HEAD');
  const remoteHead = await revParse(d.git, cwd, p.remoteRef);
  if (!localHead || localHead !== remoteHead) {
    return { ok: false, outcome: 'push_failed', reason: 'remote head does not match HEAD' };
  }
  return { ok: true, localHead, remoteHead };
}
