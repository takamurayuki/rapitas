/**
 * Question Hold
 *
 * Holds a task whose question timed out without a choosable recommendation
 * (autoRunExcluded=true plus a `question_held_no_recommendation` row), frees
 * the auto-run slot it holds, and lifts the hold once the question is resolved
 * by ANY path — a human, the supervisor, ラピ, revise-plan, a manual status
 * change or a reset (task 1654). Only exclusions this module placed are ever
 * lifted. Not responsible for classifying questions.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { withTaskLifecycleLock } from '../task-lifecycle-lock';
import { releaseThemeSlot } from '../auto-run/parallel/theme-active-set';
import { notifyQuestionHeld } from '../../communication/question-timeout-notifications';
import {
  QUESTION_HOLD_CAUSES,
  QUESTION_TIMEOUT_STATUS,
  readLatestQuestionHold,
  type QuestionHoldReason,
} from './question-hold-record';

const log = createLogger('question-hold');

/** Input of {@link holdQuestionTask}. */
export interface HoldQuestionInput {
  taskId: number;
  title: string;
  themeId: number | null;
  /** Task.updatedAt read by the pass; the hold is conditional on it. / 観測した更新時刻 */
  observedUpdatedAt: Date;
  /** The `awaiting_question` transition being held. / 停止記録ID */
  pauseTransitionId: number;
  reason: QuestionHoldReason;
  /** Configured wait, for the notice. / 待った時間（分） */
  minutes: number;
}

/**
 * Outcome of {@link holdQuestionTask}: `held`; `running` (an agent is running,
 * retry next pass); `already_excluded` (someone else excluded it — no hold row,
 * the caller notifies instead); `changed` (the task moved; retry next pass).
 */
export type HoldOutcome = 'held' | 'running' | 'already_excluded' | 'changed';

/**
 * Cancel the task's waiting queue items and release its theme slot. Safe to
 * repeat; failures are logged and retried by the next pass.
 *
 * @param taskId - Held task / 保留したタスク
 * @param themeId - Its theme, or null / テーマID
 * @returns True when both steps succeeded / 両方成功したか
 */
export async function ensureHoldSlotReleased(
  taskId: number,
  themeId: number | null,
): Promise<boolean> {
  try {
    // A running item is never touched: cancelling it would orphan the agent's result.
    await prisma.workflowQueueItem.updateMany({
      where: { taskId, status: { in: ['queued', 'waiting_approval'] } },
      data: {
        status: 'cancelled',
        completedAt: new Date(),
        errorMessage: 'Question held: no choosable recommendation',
      },
    });
    if (themeId != null) await releaseThemeSlot(prisma, themeId, taskId, 'released');
    return true;
  } catch (err) {
    log.warn({ err, taskId, themeId }, '[question-hold] slot release failed — retrying next pass');
    return false;
  }
}

/**
 * Hold a task: exclude it from auto-run and record why, in one transaction,
 * only while it is still unexcluded, still `awaiting_question` and unchanged
 * since the pass read it. Then frees its slot and notifies once.
 *
 * @param input - Task and hold details / 保留の内容
 * @returns What happened / 結果
 */
export async function holdQuestionTask(input: HoldQuestionInput): Promise<HoldOutcome> {
  const { taskId, themeId } = input;
  const outcome = await withTaskLifecycleLock(taskId, async (): Promise<HoldOutcome> => {
    const running = await prisma.workflowQueueItem.count({ where: { taskId, status: 'running' } });
    if (running > 0) return 'running';
    const held = await prisma.$transaction(async (tx) => {
      const updated = await tx.task.updateMany({
        where: {
          id: taskId,
          autoRunExcluded: false,
          workflowStatus: 'awaiting_question',
          updatedAt: input.observedUpdatedAt,
        },
        data: { autoRunExcluded: true },
      });
      if (updated.count !== 1) return false;
      await tx.workflowTransition.create({
        data: {
          taskId,
          fromStatus: 'awaiting_question',
          toStatus: QUESTION_TIMEOUT_STATUS,
          actor: 'system',
          cause: QUESTION_HOLD_CAUSES.held,
          metadata: JSON.stringify({
            pauseTransitionId: input.pauseTransitionId,
            reason: input.reason,
            themeId,
          }),
        },
      });
      return true;
    });
    if (held) return 'held';
    const current = await prisma.task.findUnique({
      where: { id: taskId },
      select: { autoRunExcluded: true },
    });
    return current?.autoRunExcluded ? 'already_excluded' : 'changed';
  });
  if (outcome !== 'held') return outcome;

  await ensureHoldSlotReleased(taskId, themeId);
  await notifyQuestionHeld(taskId, input.title, input.reason, input.minutes).catch((err) => {
    log.warn({ err, taskId }, '[question-hold] hold notification failed');
  });
  log.info(
    { taskId, reason: input.reason },
    '[question-hold] held a task with an unanswerable question',
  );
  return 'held';
}

/** Lift one hold whose question is resolved. Returns true when it was lifted. */
async function liftHold(taskId: number, holdId: number, observedUpdatedAt: Date): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    // Re-read inside the transaction: a PATCH or another writer may have expired it.
    const latest = await readLatestQuestionHold(tx, taskId);
    if (latest?.id !== holdId || latest.cause !== QUESTION_HOLD_CAUSES.held) return false;
    const updated = await tx.task.updateMany({
      where: { id: taskId, autoRunExcluded: true, updatedAt: observedUpdatedAt },
      data: { autoRunExcluded: false },
    });
    if (updated.count !== 1) {
      const current = await tx.task.findUnique({
        where: { id: taskId },
        select: { autoRunExcluded: true },
      });
      // Already unexcluded: close the hold so it is not retried forever.
      // Anything else (a concurrent change) is retried by the next pass.
      if (current?.autoRunExcluded !== false) return false;
    }
    await tx.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'awaiting_question',
        toStatus: QUESTION_TIMEOUT_STATUS,
        actor: 'system',
        cause: QUESTION_HOLD_CAUSES.released,
        metadata: JSON.stringify({ holdTransitionId: holdId }),
      },
    });
    return true;
  });
}

/**
 * Lift every active hold whose question is resolved: the task left
 * `awaiting_question`, or it is waiting on a different (newer) question than
 * the one held. Holds still waiting get their slot release retried.
 * Runs even while the feature is switched off (d10), so no held task is stranded.
 *
 * @returns Number of holds lifted / 解除した件数
 */
export async function releaseResolvedQuestionHolds(): Promise<number> {
  const rows = (await prisma.workflowTransition.findMany({
    where: { cause: QUESTION_HOLD_CAUSES.held },
    distinct: ['taskId'],
    select: { taskId: true },
  })) as { taskId: number }[];

  let lifted = 0;
  for (const { taskId } of rows) {
    try {
      const hold = await readLatestQuestionHold(prisma, taskId);
      if (hold?.cause !== QUESTION_HOLD_CAUSES.held) continue;
      const task = await prisma.task.findUnique({
        where: { id: taskId },
        select: { workflowStatus: true, updatedAt: true, themeId: true },
      });
      if (!task) continue;
      const pause = await prisma.workflowTransition.findFirst({
        where: { taskId, toStatus: 'awaiting_question' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      });
      const resolved =
        task.workflowStatus !== 'awaiting_question' ||
        pause?.id !== hold.metadata?.pauseTransitionId;
      if (!resolved) {
        await ensureHoldSlotReleased(taskId, task.themeId ?? null);
        continue;
      }
      if (await liftHold(taskId, hold.id, task.updatedAt)) {
        lifted++;
        log.info({ taskId }, '[question-hold] question resolved — hold lifted');
      }
    } catch (err) {
      log.warn({ err, taskId }, '[question-hold] release check failed — retrying next pass');
    }
  }
  return lifted;
}
