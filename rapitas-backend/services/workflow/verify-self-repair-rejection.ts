/**
 * verify-self-repair-rejection
 *
 * Whether the latest workflow step is a fresh verify rejection. Split from
 * verify-self-repair.ts, which re-exports it.
 */
import { prisma } from '../../config/database';
import { VERIFY_NON_CONVERGENCE_CAUSE } from './blocked-task-policy';
import { REPAIR_CAUSE } from './verify-self-repair-budget';
import { INVARIANT_NON_CONVERGENCE_CAUSE } from './verify-invariant-repair';
import { TASK_DESCRIPTION_UPDATED_CAUSE } from './plan-decision/plan-decision-causes';

/**
 * Whether the most recent transition for this task is a fresh verify-phase
 * rejection (bounce / adversarial-review FAIL / non-convergence cutoff /
 * failed PR-creation — see rejectionCauses). The CLI executor's epilogue runs
 * AFTER the agent's HTTP verify.md save, so a bounce recorded during that save
 * must veto commit/PR/complete — without this, task 485's epilogue completed
 * seconds after the jury bounced it. The freshness window guards against stale
 * rows from a save that bypassed the HTTP handler.
 *
 * @param taskId - Task id / タスクID
 * @param windowMs - Max age for the rejection to count. / 有効期間
 * @returns True when completion must be skipped. / 完了処理を止めるべきか
 */
export async function hasFreshVerifyRejection(
  taskId: number,
  windowMs = 30 * 60_000,
): Promise<boolean> {
  const last = await prisma.workflowTransition
    .findFirst({
      where: { taskId, NOT: { cause: TASK_DESCRIPTION_UPDATED_CAUSE } },
      orderBy: { createdAt: 'desc' },
      select: { cause: true, createdAt: true },
    })
    .catch(() => null);
  if (!last) return false;
  // NOTE: VERIFY_NON_CONVERGENCE_CAUSE / INVARIANT_NON_CONVERGENCE_CAUSE also
  // count — a cutoff task (619, 794) must not be completed by a late epilogue
  // either. 'verify_pr_not_created' too: the HTTP gate already failed to
  // produce a PR, so without it here the epilogue retries the same doomed PR
  // attempt (task 673).
  const rejectionCauses = [
    REPAIR_CAUSE,
    'adversarial_review_failed',
    VERIFY_NON_CONVERGENCE_CAUSE,
    INVARIANT_NON_CONVERGENCE_CAUSE,
    'verify_pr_not_created',
    // A review hold owns the next step until a human resolves it.
    'adversarial_review_awaiting_human',
  ];
  if (!rejectionCauses.includes(last.cause)) return false;
  return Date.now() - last.createdAt.getTime() <= windowMs;
}
