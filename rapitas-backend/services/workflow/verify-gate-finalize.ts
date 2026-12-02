/**
 * verify-gate-finalize
 *
 * Two steps of the CLI epilogue's verify gate (workflow-cli-executor-verify-gate.ts),
 * split out for the file-size limit: settling behind an HTTP verify.md review
 * of the same task (task 1687), and the reviewed completion itself.
 * Not responsible for the gate's decisions in between.
 */
import { prisma } from '../../config';
import type { CompletionReviewReceipt } from './requirement-replan-commit';
import type { WorkflowAdvanceResult } from './workflow-types';
import { awaitHttpVerifyReview } from './verify-review-pending';

type PhaseStatus = WorkflowAdvanceResult['status'];

/**
 * Wait for an HTTP save's review of this task's verify.md, so the epilogue
 * never runs a second jury / commit beside it. Afterwards the epilogue goes on
 * only when that review deferred to it (verifier model not reported yet) and
 * no halt parks the task; otherwise the HTTP review owns the outcome.
 *
 * @param taskId - Task id / タスクID
 * @param currentWfStatus - Status the epilogue read / エピローグが読んだ状態
 * @returns proceed with the live status, or stop with the status to report / 続行か終了か
 */
export async function settleBehindHttpReview(
  taskId: number,
  currentWfStatus: string,
): Promise<{ proceed: boolean; status: string }> {
  if (!(await awaitHttpVerifyReview(taskId))) return { proceed: true, status: currentWfStatus };
  try {
    const { VERIFIER_ELIGIBILITY_DEFERRED_CAUSE, VERIFIER_ELIGIBILITY_SETTLED_CAUSE } =
      await import('./verifier-eligibility');
    const [task, latest] = await Promise.all([
      prisma.task.findUnique({
        where: { id: taskId },
        select: { workflowStatus: true, haltReason: true },
      }),
      prisma.workflowTransition.findFirst({
        where: {
          taskId,
          cause: {
            in: [
              'file_saved:verify',
              VERIFIER_ELIGIBILITY_DEFERRED_CAUSE,
              VERIFIER_ELIGIBILITY_SETTLED_CAUSE,
            ],
          },
        },
        orderBy: { createdAt: 'desc' },
        select: { cause: true },
      }),
    ]);
    const status = task?.workflowStatus ?? currentWfStatus;
    const deferred = latest?.cause === VERIFIER_ELIGIBILITY_DEFERRED_CAUSE && !task?.haltReason;
    return { proceed: deferred, status };
  } catch {
    // Unreadable: never run a second review beside the HTTP one.
    return { proceed: false, status: currentWfStatus };
  }
}

/**
 * Complete the reviewed task (the epilogue's completion point).
 *
 * @param receipt - Server-held review receipt / 受領書
 * @param sessionId - Session of the run / セッションID
 * @param cause - Completion cause / 完了の理由
 * @throws {Error} When the receipt is missing or the completion was held / 受領書なし・保留時
 */
export async function finalizeReviewedVerify(
  receipt: CompletionReviewReceipt | undefined,
  sessionId: number,
  cause: 'verify_passed' | 'verify_no_change_confirmed',
): Promise<void> {
  if (!receipt) throw new Error('Missing server completion review receipt');
  const { completeReviewedTask } = await import('./requirement-replan-commit');
  const settled = await completeReviewedTask(prisma, receipt, { cause, sessionId });
  if (!settled.committed) throw new Error(`Reviewed completion held: ${settled.reason}`);
}

/**
 * The status to report for a stop, as the executor's phase status type.
 *
 * @param status - Workflow status / 状態
 * @returns The same value typed as a phase status / 型を合わせた値
 */
export function asPhaseStatus(status: string): PhaseStatus {
  return status as PhaseStatus;
}
