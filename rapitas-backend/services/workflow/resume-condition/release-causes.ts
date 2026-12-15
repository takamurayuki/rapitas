/**
 * resume-condition/release-causes
 *
 * Maps each approvable stop reason to the blocked-transition causes it may resume.
 * NOT responsible for evaluating approvals (see validity.ts / override.ts).
 *
 * Why: an approval releases a COUNT-based exclusion, which is not the same thing as the
 * cause the task blocked with. Without this table the retry dispatcher either ignored the
 * approval (task 1919) or, if it trusted "any approval", resumed unrelated stops.
 */
import type { BlockedExclusionReason } from '../blocked-task-policy';
import { VERIFY_NON_CONVERGENCE_CAUSE, VERIFY_REPAIR_LIFETIME_CAUSE } from '../blocked-task-policy';
import type { ResumableReason } from './types';

/**
 * Blocked causes each approved reason lets the auto-retry resume.
 *
 * NOTE: `retry_cap_exhausted` only lifts the attempt cap, so it adds no cause; deciding a
 * cause for it would resume stops the approval never spoke about. The ordinary
 * verify_repair_exhausted budget-out cause is not identified in code, so only the
 * lifetime cap is mapped (anything unmapped stays blocked).
 */
export const RELEASE_BLOCK_CAUSES: Record<ResumableReason, readonly string[]> = {
  verify_no_convergence: [VERIFY_NON_CONVERGENCE_CAUSE],
  pr_recovery_exhausted: ['verify_pr_not_created'],
  verify_repair_exhausted: [VERIFY_REPAIR_LIFETIME_CAUSE],
  retry_cap_exhausted: [],
};

/**
 * Whether an approved condition lets the auto-retry resume a task blocked with `cause`.
 *
 * @param cause - Cause of the task's newest blocked transition. / 停止の cause
 * @param releases - Reasons released by the evaluated approval. / 解除済みの理由
 * @returns The released reason that matches, or null. / 一致した解除理由
 */
export function releasedReasonForCause(
  cause: string | null | undefined,
  releases: readonly BlockedExclusionReason[] = [],
): BlockedExclusionReason | null {
  if (!cause) return null;
  for (const reason of releases) {
    const causes = (RELEASE_BLOCK_CAUSES as Record<string, readonly string[] | undefined>)[reason];
    if (causes?.includes(cause)) return reason;
  }
  return null;
}

/**
 * Boolean form of {@link releasedReasonForCause}.
 *
 * @param cause - Cause of the task's newest blocked transition. / 停止の cause
 * @param releases - Reasons released by the evaluated approval. / 解除済みの理由
 * @returns True when an approval covers this cause. / 承認が対象の cause か
 */
export function isReleasedBlockCause(
  cause: string | null | undefined,
  releases: readonly BlockedExclusionReason[] = [],
): boolean {
  return releasedReasonForCause(cause, releases) !== null;
}
