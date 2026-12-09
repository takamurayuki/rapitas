/**
 * verify-gate-finalize
 *
 * Steps of the CLI epilogue's verify gate (workflow-cli-executor-verify-gate.ts),
 * split out for the file-size limit: settling behind an HTTP verify.md review
 * of the same task (task 1687), yielding to an override's publication (task
 * 1845), and the reviewed completion itself.
 * Not responsible for the gate's decisions in between.
 */
import { prisma } from '../../config';
import type { CompletionReviewReceipt } from './requirement-replan-commit';
import type { WorkflowAdvanceResult } from './workflow-types';
import { awaitHttpVerifyReview, HTTP_VERIFY_REVIEW_MAX_WAIT_MS } from './verify-review-pending';
import { readOverridePublishClaim } from './publish/override/override-publish-claim';
import {
  readResolutionBaseline,
  type ResolutionBaseline,
} from './publish/override/resolution-baseline';

type PhaseStatus = WorkflowAdvanceResult['status'];

/**
 * Leave the publication to a review-hold override that claimed this run's work:
 * wait for it and report where the task ended. A run that started after the
 * override is not covered. Yields too when the session cannot be read, and when
 * the publication outlasts the wait — never publish beside it.
 *
 * @param taskId - Task id / タスクID
 * @param session - Session of this run / この実行のセッション
 * @param fallbackStatus - Reported when the task cannot be read / 読めないときの状態
 * @param maxWaitMs - Upper bound of the wait / 待ちの上限
 * @returns The status to report, or null when the epilogue goes on / 譲るなら状態、進むなら null
 */
export async function yieldToOverridePublish(
  taskId: number,
  session: { id: number },
  fallbackStatus: string,
  maxWaitMs: number = HTTP_VERIFY_REVIEW_MAX_WAIT_MS,
): Promise<string | null> {
  const claim = readOverridePublishClaim(taskId);
  if (!claim) return null;
  const row = await prisma.agentSession
    .findUnique({ where: { id: session.id }, select: { createdAt: true } })
    .catch(() => null);
  if (row && row.createdAt.getTime() > claim.claimedAt) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([claim.settled, new Promise<void>((r) => (timer = setTimeout(r, maxWaitMs)))]);
  clearTimeout(timer);
  const task = await prisma.task
    .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
    .catch(() => null);
  return task?.workflowStatus ?? fallbackStatus;
}

/**
 * Wait for an HTTP save's review of this task's verify.md, so the epilogue
 * never runs a second jury / commit beside it. Afterwards the epilogue goes on
 * only when that review deferred to it (verifier model not reported yet) and
 * no halt parks the task; otherwise the HTTP review owns the outcome.
 *
 * @param taskId - Task id / タスクID
 * @param currentWfStatus - Status the epilogue read / エピローグが読んだ状態
 * @param session - Session of this run, for the override check / この実行のセッション
 * @returns proceed with the live status, or stop with the status to report, plus the resolution baseline taken at entry / 続行か終了かと開始時の解消記録
 */
export async function settleBehindHttpReview(
  taskId: number,
  currentWfStatus: string,
  session: { id: number },
): Promise<{ proceed: boolean; status: string; baseline: ResolutionBaseline }> {
  // Taken before any wait: the epilogue's later eligibility inquiries are
  // outranked by a resolution that lands from here on (task 1845).
  // NOTE: Both start together — awaiting the read first would let a review end
  // before it is seen as pending, and the epilogue would run its own beside it.
  const [baseline, waited] = await Promise.all([
    readResolutionBaseline(taskId),
    awaitHttpVerifyReview(taskId),
  ]);
  const yielded = await yieldToOverridePublish(taskId, session, currentWfStatus);
  if (yielded !== null) return { proceed: false, status: yielded, baseline };
  if (!waited) return { proceed: true, status: currentWfStatus, baseline };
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
    return { proceed: deferred, status, baseline };
  } catch {
    // Unreadable: never run a second review beside the HTTP one.
    return { proceed: false, status: currentWfStatus, baseline };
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
