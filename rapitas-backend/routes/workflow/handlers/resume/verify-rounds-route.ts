/**
 * Resume / Verify Rounds Route
 *
 * Answers the many-rounds question (task 1953): checks the pick, claims the pause and applies
 * it. The effect on the task is services/workflow/verify-rounds-answer.ts. Both a person's
 * answer and the no-reply auto-adoption arrive here (the adoption uses the ordinary
 * `autoAnswer` snapshot).
 */
import { ValidationError } from '../../../../middleware/error-handler';
import {
  applyVerifyRoundsAnswer,
  readHeldRepair,
  readVerifyRoundsChoice,
} from '../../../../services/workflow/verify-rounds-answer';
import type { QuestionKind } from '../../../../services/workflow/question-kind-resolver';
import type { WorkflowStatus } from '../../../../services/workflow/workflow-types';
import { claimQuestionAnswerSlot } from '../workflow-handlers-resume-guards';
import { appendAutoAnswerNote } from '../workflow-handlers-resume-auto-answer-guard';
import type { ApplyQuestionAnswerByKindParams } from '../workflow-handlers-resume-dispatch';

/**
 * Apply an answer to the many-rounds question. The caller holds the task lifecycle lock and has
 * passed the stop and outdated-question guards.
 *
 * @param params - Answer to apply / 適用する回答
 * @param meta - Metadata of the question transition / 質問の遷移メタデータ
 * @param kind - Question kind, recorded with the answer / 質問の種別
 * @returns The result, with `afterLock` to run once the lock is released / 結果と、ロック外で行う処理
 * @throws {ValidationError} The answer is not one pick of the question, or the held bounce is unreadable / 不正な回答
 * @throws {ConflictError} The pause was already answered / 回答済み
 */
export async function answerVerifyRounds(
  params: ApplyQuestionAnswerByKindParams,
  meta: Record<string, unknown> | null | undefined,
  kind: QuestionKind,
): Promise<{
  taskId: number;
  ok: true;
  toStatus: WorkflowStatus;
  kind: QuestionKind;
  afterLock?: () => Promise<WorkflowStatus>;
}> {
  const { taskId, actor, selections } = params;
  const choice = readVerifyRoundsChoice(selections);
  const held = readHeldRepair(meta);
  if (!choice) throw new ValidationError('この質問は、示した選択肢を選んで回答してください。');
  if (!held) throw new ValidationError('保留した差し戻しの記録を読めません。');
  await claimQuestionAnswerSlot(
    taskId,
    params.autoAnswer?.taskUpdatedAt,
    params.requireThemeRunning,
  );
  if (params.autoAnswer) await appendAutoAnswerNote(taskId, params.autoAnswer);
  const previousStatus = typeof meta?.previousStatus === 'string' ? meta.previousStatus : null;
  const applied = await applyVerifyRoundsAnswer({
    taskId,
    choice,
    previousStatus,
    held,
    actor,
    extraMetadata: {
      ...(params.extraMetadata ?? {}),
      selections,
      ...(params.sourceLabel ? { sourceLabel: params.sourceLabel } : {}),
    },
  });
  const { afterLock } = applied;
  return {
    taskId,
    ok: true,
    toStatus: applied.toStatus as WorkflowStatus,
    kind,
    ...(afterLock ? { afterLock: async () => (await afterLock()) as WorkflowStatus } : {}),
  };
}
