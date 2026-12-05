/**
 * verify-self-repair-cutoff
 *
 * Runs the non-convergence cutoff of the verify→implement loop: asks the detectors, and when one
 * fires, escalates and records the cutoff transition. Split out of verify-self-repair.ts
 * (file-size limit, task 1797); the name keeps it inside the protected `verify-self-repair*` set.
 * Not responsible for the detection rules or for bouncing.
 */
import { createLogger } from '../../config/logger';
import { VERIFY_NON_CONVERGENCE_CAUSE } from './blocked-task-policy';
import { detectRepairNonConvergence } from './verify-self-repair-budget';
import { buildUnchangedUnresolvedDetail } from './verify-unresolved-issues';
import { buildRepeatedReasonDetail } from './verify-repeat-reason';
import type { ConvergenceVerdict } from './verify-convergence';
import { recordRepairCutoff } from './verify-tamper-verdict';

const log = createLogger('workflow:verify-self-repair');

/** Outcome of a cutoff that fired. */
export interface NonConvergenceCutoff {
  bounced: false;
  cutoffRecorded: true;
  /** Set only when the same-reason-in-a-row signal fired. */
  repeatedReasonCutoff?: true;
}

/** Message of the older signals, or null when none of them fired. */
function priorSignalDetail(verdict: ConvergenceVerdict): string | null {
  if (verdict.unchangedUnresolved) {
    return buildUnchangedUnresolvedDetail(verdict.unchangedUnresolved);
  }
  if (verdict.repeatedEvidence) {
    return `同じ検証指摘「${verdict.repeatedEvidence.split('\n')[0]}」が${verdict.count}回の差し戻しで繰り返され、実装側で解消されていません。実装者では直せない指摘（存在しない前提・環境で実行不能な項目・計画の誤り）の可能性が高く、計画または仕様の見直しが必要です。`;
  }
  if (verdict.criterionIndex !== undefined) {
    return `受入基準${verdict.criterionIndex}が${verdict.count}回の差し戻しで指摘され、指摘集合が減っていません。タスク分割または仕様の見直しが必要です。`;
  }
  return null;
}

/**
 * Cut the loop off when it has stopped converging.
 *
 * @param taskId - Task id / タスクID
 * @param currentStatus - workflowStatus when verify.md was saved / 保存時のstatus
 * @param reason - Reason about to trigger a bounce / 今回の差し戻し理由
 * @param verifyContent - The rejected verify.md body / 却下されたverify.md
 * @returns The caller's result when cut off, otherwise null / 打ち切り結果（継続なら null）
 */
export async function attemptNonConvergenceCutoff(
  taskId: number,
  currentStatus: string | null,
  reason: string,
  verifyContent: string,
): Promise<NonConvergenceCutoff | null> {
  const verdict = await detectRepairNonConvergence(taskId, reason, verifyContent);
  if (!verdict.cutoff) return null;

  const repeated = verdict.repeatedReason !== undefined;
  const stopDetail = [
    priorSignalDetail(verdict),
    verdict.repeatedReason !== undefined
      ? buildRepeatedReasonDetail(verdict.repeatedReason, verdict.repeatedReasonCount ?? 0)
      : null,
  ]
    .filter(Boolean)
    .join(' ');
  const evidence = {
    criterionIndex: verdict.criterionIndex,
    count: verdict.count,
    previousCriteria: verdict.previousCriteria,
    currentCriteria: verdict.currentCriteria,
    repeatedEvidence: verdict.repeatedEvidence,
    repeatedReasonCount: verdict.repeatedReasonCount,
  };
  await recordRepairCutoff({
    taskId,
    currentStatus,
    detail: stopDetail,
    cause: VERIFY_NON_CONVERGENCE_CAUSE,
    // This stop means the implementer cannot fix it, so the person is told every time.
    notifyEveryTime: repeated,
    metadata: {
      ...evidence,
      unchangedUnresolved: verdict.unchangedUnresolved,
      repeatedReason: verdict.repeatedReason,
      stopDetail,
      reason,
    },
  });
  log.warn(
    { taskId, ...evidence },
    '[verify-repair] Repair loop not converging — cutting off (caller should block)',
  );
  return {
    bounced: false,
    cutoffRecorded: true,
    ...(repeated ? { repeatedReasonCutoff: true as const } : {}),
  };
}
