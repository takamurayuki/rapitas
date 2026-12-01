/**
 * cancelled-jobs/settle-unrerunnable
 *
 * Decides what happens to cancelled checks that can no longer be re-run: hand
 * the ones that ran to the failure path, otherwise wait and tell a human that
 * no runner was assigned. NOT responsible for dispatching reruns.
 */
import { createLogger } from '../../../config/logger';
import { notify } from '../auto-merge-notify';
import type { Candidate } from '../auto-merge-candidates';
import type { PrCheck } from '../auto-merge-checks';
import { classifyCancelledJobs } from './job-steps';

const log = createLogger('workflow:cancelled-settle');

/**
 * Settle cancelled checks whose rerun budget is spent or whose rerun was refused.
 *
 * A job that never ran a step says nothing about the code, so it is never
 * counted towards ci_repair or exhaustion; the PR waits and a human re-run that
 * turns green still merges.
 *
 * @param c - The auto-merge candidate. / 対象候補
 * @param cancelled - Its cancelled blocking checks. / キャンセルされた必須の検査
 * @returns The checks for the normal failure path, or null when the candidate
 *   should simply wait for the next tick. / 失敗経路に渡す検査。待つ場合は null
 */
export async function settleUnrerunnable(
  c: Candidate,
  cancelled: PrCheck[],
): Promise<PrCheck[] | null> {
  const { ran, neverRan, unreadable } = await classifyCancelledJobs(c.cwd, cancelled);
  if (ran.length > 0) return ran;
  if (unreadable.length > 0) {
    log.warn(
      { taskId: c.taskId, prNumber: c.prNumber },
      '[auto-merge] Cannot tell whether the cancelled jobs ran — retrying next tick',
    );
    return null;
  }
  const names = [...new Set(neverRan.map((ch) => ch.name))].join(', ');
  await notify({
    taskId: c.taskId,
    type: 'auto_merge_runner_unavailable',
    title: '自動マージ保留（実行環境が割り当てられません）',
    message: `PR #${c.prNumber} の検査（${names}）は、GitHub の実行環境が割り当てられず、手順が1つも走らないままキャンセルされました。コードの失敗ではなく、自動の再実行では解消できませんでした。GitHub で再実行して緑になれば自動マージします。`,
  });
  log.info(
    { taskId: c.taskId, prNumber: c.prNumber, checks: names },
    '[auto-merge] No runner was assigned to the cancelled jobs — waiting for a human re-run',
  );
  return null;
}
