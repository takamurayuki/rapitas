/**
 * verify-rounds-answer
 *
 * Applies the answer to the many-rounds question (task 1953): 「続ける」 resumes the held bounce,
 * 「止める」 blocks the task with `verify_many_rounds`. Not responsible for the HTTP guards or
 * for claiming the pause (routes/workflow/handlers/resume/verify-rounds-route.ts does both).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { escalateBlockedTask } from './blocked-task-escalation';
import { writeBlockedTaskWithReason } from './blocked-task-write';
import { recordTransition, type TransitionActor } from './transition-recorder';
import { attemptVerifyRepairOrWithdraw } from './no-change-shortcut/repair-or-withdraw';
import type { VerifyRepairGrounds } from './verify-self-repair';
import {
  VERIFY_MANY_ROUNDS_REASON,
  VERIFY_ROUNDS_ANSWERED_CAUSE,
  VERIFY_ROUNDS_CONTINUE_CAUSE,
  VERIFY_ROUNDS_QUESTION_ID,
} from './verify-rounds-causes';

const log = createLogger('workflow:verify-rounds-answer');

/** The two options of the question. */
export type VerifyRoundsChoice = 'continue' | 'stop';

/** The bounce the question held back, as stored in the pause's metadata. */
export interface HeldRepair {
  currentStatus: string | null;
  reason: string;
  verifyContent: string;
  findings?: unknown[];
  route?: string;
}

/**
 * Read the pick out of the answer's selections.
 *
 * @param selections - Selections sent with the answer / 回答の選択
 * @returns The choice, or null when the answer is not one pick of this question / 選択
 */
export function readVerifyRoundsChoice(
  selections: { questionId: string; selectedKey: string | null }[] | undefined,
): VerifyRoundsChoice | null {
  if (selections?.length !== 1 || selections[0].questionId !== VERIFY_ROUNDS_QUESTION_ID)
    return null;
  const key = selections[0].selectedKey;
  return key === 'continue' || key === 'stop' ? key : null;
}

/**
 * Read the held bounce out of the pause's metadata.
 *
 * @param meta - Metadata of the `verify_rounds_question` transition / 質問停止の記録
 * @returns The held bounce, or null when it is missing or unreadable / 保留した差し戻し
 */
export function readHeldRepair(
  meta: Record<string, unknown> | null | undefined,
): HeldRepair | null {
  const held = meta?.heldRepair as Partial<HeldRepair> | undefined;
  if (!held || typeof held.reason !== 'string' || typeof held.verifyContent !== 'string')
    return null;
  return {
    currentStatus: typeof held.currentStatus === 'string' ? held.currentStatus : null,
    reason: held.reason,
    verifyContent: held.verifyContent,
    findings: Array.isArray(held.findings) ? held.findings : undefined,
    route: typeof held.route === 'string' ? held.route : undefined,
  };
}

/** Input of {@link applyVerifyRoundsAnswer}. */
export interface VerifyRoundsAnswerInput {
  taskId: number;
  choice: VerifyRoundsChoice;
  /** Where the task was before the question parked it. / 質問前の状態 */
  previousStatus: string | null;
  held: HeldRepair;
  actor: TransitionActor;
  extraMetadata: Record<string, unknown>;
}

/** Result: the status after the locked part, and the step to run once the lock is released. */
export interface VerifyRoundsAnswerResult {
  toStatus: string;
  /** 「続ける」: the bounce itself takes the lifecycle lock, so it runs after the caller's. / ロック外で実行 */
  afterLock?: () => Promise<string>;
}

async function blockTask(
  taskId: number,
  status: string | null,
  reason: 'verify_many_rounds' | 'verify_repair_exhausted',
  detail: string,
): Promise<void> {
  await writeBlockedTaskWithReason(prisma, {
    taskId,
    cause: reason,
    reason: detail,
    actor: 'system',
    source: 'verify-rounds-answer',
    phase: 'verify',
  });
  const task = await prisma.task
    .findUnique({ where: { id: taskId }, select: { title: true, themeId: true } })
    .catch(() => null);
  await escalateBlockedTask(
    prisma,
    { id: taskId, title: task?.title ?? `#${taskId}`, themeId: task?.themeId ?? null },
    reason,
    Date.now(),
    detail,
    status,
    { repeatable: true },
  ).catch((err) => log.warn({ err, taskId }, '[verify-rounds] escalation failed'));
}

/**
 * Apply the answer. The caller holds the task lifecycle lock and has claimed the pause.
 *
 * @param input - Choice, the held bounce and the audit fields / 回答の内容
 * @returns The status the task is in, plus the step that must run after the lock / 結果
 * @throws Whatever the database write throws / 保存失敗
 */
export async function applyVerifyRoundsAnswer(
  input: VerifyRoundsAnswerInput,
): Promise<VerifyRoundsAnswerResult> {
  const { taskId, choice, previousStatus, held } = input;
  // The pause moved the task to awaiting_question; give the state back before acting on it.
  await prisma.task.updateMany({
    where: { id: taskId, workflowStatus: 'awaiting_question' },
    data: { workflowStatus: previousStatus, updatedAt: new Date() },
  });
  await recordTransition({
    taskId,
    fromStatus: 'awaiting_question',
    toStatus: previousStatus ?? 'in_progress',
    actor: input.actor,
    cause: VERIFY_ROUNDS_ANSWERED_CAUSE,
    phase: 'verify',
    metadata: { ...input.extraMetadata, kind: 'execution_continuation', choice },
  });
  if (choice === 'stop') {
    await blockTask(
      taskId,
      previousStatus,
      VERIFY_MANY_ROUNDS_REASON,
      '承認の後の検証の差し戻しが4回に達し、人が止めると答えました。',
    );
    return { toStatus: previousStatus ?? 'blocked' };
  }
  return {
    toStatus: previousStatus ?? 'in_progress',
    afterLock: async () => {
      // missGate none: the self-verify miss of this rejection was filed when it was first held.
      const grounds: VerifyRepairGrounds = {
        findings: held.findings,
        route: held.route as VerifyRepairGrounds['route'],
        missGate: 'none',
        roundsAnswered: true,
      };
      const result = await attemptVerifyRepairOrWithdraw(
        taskId,
        held.currentStatus,
        held.reason,
        held.verifyContent,
        grounds,
      );
      if (result.bounced) {
        // Recorded after the bounce: a crash in between asks again, never skips the question silently.
        await recordTransition({
          taskId,
          fromStatus: previousStatus,
          toStatus: result.newStatus ?? previousStatus ?? 'in_progress',
          actor: 'system',
          cause: VERIFY_ROUNDS_CONTINUE_CAUSE,
          phase: 'verify',
          metadata: { attempt: result.attempt },
        });
        return result.newStatus ?? previousStatus ?? 'in_progress';
      }
      if (!result.stale && !result.cutoffRecorded) {
        await blockTask(
          taskId,
          previousStatus,
          'verify_repair_exhausted',
          '「続ける」と答えましたが、修復の上限に達していたため実装役へ戻せませんでした。',
        );
      }
      return previousStatus ?? 'in_progress';
    },
  };
}
