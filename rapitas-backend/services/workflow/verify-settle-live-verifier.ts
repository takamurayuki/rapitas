/**
 * verify-settle-live-verifier
 *
 * Tells the verify settle wait whether the task's verifier agent is still
 * running, or exited only a moment ago. Commit / PR creation starts only after
 * the verifier exits, so a verifier that saved verify.md but has not exited —
 * or has just exited and not yet handed over to the epilogue — is work in
 * progress, not a stuck task. An open verifier-eligibility deferral counts the
 * same way: completion is still waiting for the verifier to be judged. Not
 * responsible for the settle loop itself.
 */
import { prisma } from '../../config/database';
import {
  VERIFIER_ELIGIBILITY_DEFERRED_CAUSE,
  VERIFIER_ELIGIBILITY_SETTLED_CAUSE,
} from './verifier-eligibility-deferral';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';

// NOTE: Mirrors REVIEW_HOLD_CAUSE / REVIEW_HOLD_RESOLVED_CAUSE of review-hold.ts (pinned by a
// test). Not imported: many runner tests mock that module without these two exports.
const REVIEW_HOLD_CAUSES = [
  'adversarial_review_awaiting_human',
  'adversarial_review_hold_resolved',
];

/**
 * Whether the newest verify record is an unsettled deferral. A later review hold
 * ends it: that task waits for a person and must not keep the slot (task 1678).
 */
async function isEligibilityDeferralOpen(taskId: number): Promise<boolean> {
  const latest = await prisma.workflowTransition.findFirst({
    where: {
      taskId,
      cause: {
        in: [
          'file_saved:verify',
          VERIFIER_ELIGIBILITY_DEFERRED_CAUSE,
          VERIFIER_ELIGIBILITY_SETTLED_CAUSE,
          ...REVIEW_HOLD_CAUSES,
        ],
      },
    },
    // NOTE: createdAt is millisecond-precise; the autoincrement id orders rows that share one.
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { cause: true },
  });
  return latest?.cause === VERIFIER_ELIGIBILITY_DEFERRED_CAUSE;
}

/**
 * How long after an agent of the task exits it still counts as working.
 *
 * NOTE: Task 1548 (2026-11-26): its verifier exited at 02:47:12 and the
 * epilogue registered its commit / PR work at 02:47:30. The settle wait looked
 * at 02:47:23, found nothing alive and nothing in flight, and blocked the task
 * before its PR. 60 s covers that hand-over with margin. / 終了直後の猶予
 */
export const VERIFIER_EXIT_GRACE_MS = 60_000;

/**
 * Whether one of the task's agents is alive with a fresh heartbeat, exited
 * within {@link VERIFIER_EXIT_GRACE_MS}, or the verifier-eligibility judgement
 * is still deferred. A failed lookup answers false, so the settle window
 * behaves as before.
 *
 * @param taskId - Task being settled / 判定中のタスクID
 * @returns True while verification work is pending / 生存中・終了直後・格判定の保留中なら true
 */
export async function isVerifierStillRunning(taskId: number): Promise<boolean> {
  try {
    const { hasLiveExecution } = await import('./auto-run/auto-run-selection');
    if (await hasLiveExecution(prisma, taskId)) return true;
    // NOTE: Session ids first — the relation filter scanned AgentExecution on SQLite.
    const ofTask = await taskExecutionFilter(prisma, taskId);
    const justExited = ofTask
      ? await prisma.agentExecution.findFirst({
          where: { ...ofTask, completedAt: { gte: new Date(Date.now() - VERIFIER_EXIT_GRACE_MS) } },
          select: { id: true },
        })
      : null;
    if (justExited != null) return true;
    return await isEligibilityDeferralOpen(taskId);
  } catch {
    return false;
  }
}
