/**
 * supervisor-incident-recovery-evidence
 *
 * Finds whether a deliberate recovery sits between a failure mark and the later
 * success. Not responsible for detecting the false failure itself.
 */
import { prisma } from '../../config/database';
import { FAILURE_RECOVERY_CAUSES } from './queue-failure-mark-policy';
import { AWAITING_REQUIRED_MERGE_CAUSE } from './required-merge-hold';
import { RECOVERY_CLOCK_SKEW_MS } from './supervisor-incident-detectors';
import { safeQuery } from './supervisor-incident-cwd-evidence';

/**
 * Transitions blocked-pr-retry-recovery.ts writes (metadata.lightweightRetry=true) once
 * its PR-only retry has produced a PR: the required-merge hold or the in-place completion.
 */
const LIGHTWEIGHT_RETRY_SETTLE_CAUSES = [AWAITING_REQUIRED_MERGE_CAUSE, 'verify_passed'] as const;

/** Cause the verify pipeline records when it blocks a task for a missing PR and schedules the retry. */
const PR_NOT_CREATED_BLOCK_CAUSE = 'verify_pr_not_created';

/** How long after the PR row the retry's settle transition may land (#1220: ~2.8s). */
const LIGHTWEIGHT_RETRY_SETTLE_GRACE_MS = 60_000;

/** Max epoch ms among the given candidates, or null when none exist. */
export function maxMs(...candidates: (number | null)[]): number | null {
  const present = candidates.filter((c): c is number => c !== null);
  return present.length > 0 ? Math.max(...present) : null;
}

/**
 * The latest recovery between the failure mark and the success. A recovery there
 * means the success was a deliberate retry, not a wrong verdict. Bounded by the
 * success so a LATER unrelated retry cannot shadow the genuine one (findFirst
 * reads only the newest row).
 *
 * @param taskId - Candidate task / 対象タスク
 * @param failureMarkedAtMs - Failure mark, epoch ms / 失敗の印の時刻
 * @param successArtifactAtMs - Success artifact, epoch ms / 成功物の時刻
 * @returns Recovery time in epoch ms, or null / 回復時刻（無ければ null）
 */
export async function findRecoveryAtMs(
  taskId: number,
  failureMarkedAtMs: number,
  successArtifactAtMs: number,
): Promise<number | null> {
  const recoveryFromDate = new Date(failureMarkedAtMs - RECOVERY_CLOCK_SKEW_MS);
  const recovery = await safeQuery(
    () =>
      prisma.workflowTransition.findFirst({
        where: {
          taskId,
          cause: { in: [...FAILURE_RECOVERY_CAUSES] },
          createdAt: { gte: recoveryFromDate, lte: new Date(successArtifactAtMs) },
        },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
    null,
  );
  // NOTE: A phase_completed:* transition between the mark and the success proves a
  // fresh run executed (#1116: the mark was a cancelled residue row written 14ms
  // AFTER artifact_reuse_fastforward, so the requeue cause sat just outside the
  // window, yet the implementer re-ran and produced the PR).
  const progress = await safeQuery(
    () =>
      prisma.workflowTransition.findFirst({
        where: {
          taskId,
          cause: { startsWith: 'phase_completed:' },
          createdAt: { gte: recoveryFromDate, lte: new Date(successArtifactAtMs) },
        },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
    null,
  );
  // NOTE: #1220 — a blocked task's lightweight PR retry (blocked-pr-retry-recovery.ts)
  // creates the PR with NO phase_completed:* and NO requeue cause; its only trace is the
  // settle transition (required-merge hold / verify_passed) tagged lightweightRetry, written
  // a few seconds AFTER the PR row. The upper bound is therefore success + grace, and the
  // reported time is clamped to the success so detectFalseFailure's `recovery <= success`
  // still holds. A skipped (blocked) task is a recoverable state, not a verdict.
  const lightweightRetry = await safeQuery(
    () =>
      prisma.workflowTransition.findFirst({
        where: {
          taskId,
          cause: { in: [...LIGHTWEIGHT_RETRY_SETTLE_CAUSES] },
          metadata: { contains: '"lightweightRetry":true' },
          createdAt: {
            gte: recoveryFromDate,
            lte: new Date(successArtifactAtMs + LIGHTWEIGHT_RETRY_SETTLE_GRACE_MS),
          },
        },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
    null,
  );
  const lightweightRetryAtMs = lightweightRetry
    ? Math.min(lightweightRetry.createdAt.getTime(), successArtifactAtMs)
    : null;
  // NOTE: #1220 — the mark (skip notification) is the blocked state's own side effect and the
  // pipeline then records verify_pr_not_created, announcing the automatic PR retry. That
  // declaration sits BEFORE the success, so it does not depend on the retry's best-effort
  // settle transition being written (recordTransition(...).catch(() => {})) or landing
  // inside the grace above. A PR after a declared block is the designed recovery.
  const declaredBlock = await safeQuery(
    () =>
      prisma.workflowTransition.findFirst({
        where: {
          taskId,
          cause: { in: [PR_NOT_CREATED_BLOCK_CAUSE] },
          createdAt: { gte: recoveryFromDate, lte: new Date(successArtifactAtMs) },
        },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
    null,
  );
  return maxMs(
    recovery?.createdAt.getTime() ?? null,
    progress?.createdAt.getTime() ?? null,
    lightweightRetryAtMs,
    declaredBlock?.createdAt.getTime() ?? null,
  );
}
