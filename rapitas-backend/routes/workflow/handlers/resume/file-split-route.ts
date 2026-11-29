/**
 * Resume / File Split Route
 *
 * Answers the question about a split by file count (#1632): checks the pick,
 * claims the pause, applies it and redispatches. The effect on the task is
 * services/workflow/task-fit/file-split/file-split-answer.ts.
 */
import { ValidationError } from '../../../../middleware/error-handler';
import {
  applyFileSplitAnswer,
  readFileSplitChoice,
} from '../../../../services/workflow/task-fit/file-split/file-split-answer';
import type { QuestionKind } from '../../../../services/workflow/question-kind-resolver';
import type { WorkflowStatus } from '../../../../services/workflow/workflow-types';
import {
  claimQuestionAnswerSlot,
  questionAlreadyAnswered,
} from '../workflow-handlers-resume-guards';
import type { ApplyQuestionAnswerByKindParams } from '../workflow-handlers-resume-dispatch';

/**
 * Apply a person's answer. The caller holds the task lifecycle lock and has
 * passed the stop and outdated-question guards.
 *
 * @param params - Answer to apply / 適用する回答
 * @param meta - Metadata of the question transition / 質問の遷移メタデータ
 * @param audit - Question kind and stop override, recorded with the answer / 監査用の記録
 * @returns The task id, resulting status and kind / 適用結果
 * @throws {ValidationError} The answer is not a person's pick among the options / 選択でない回答
 * @throws {ConflictError} The pause was already answered / 回答済み
 */
export async function answerFileSplitQuestion(
  params: ApplyQuestionAnswerByKindParams,
  meta: Record<string, unknown> | null | undefined,
  audit: { kind: QuestionKind; stopOverridden?: boolean },
): Promise<{ taskId: number; ok: true; toStatus: WorkflowStatus; kind: QuestionKind }> {
  const { taskId, actor, answer, selections, sourceLabel, extraMetadata } = params;
  const choice = readFileSplitChoice({ actor, selections, meta });
  if (!choice) {
    throw new ValidationError('この質問は、示した選択肢を選んで回答してください。');
  }
  await claimQuestionAnswerSlot(taskId);
  const toStatus = await applyFileSplitAnswer({
    taskId,
    choice,
    answer,
    meta,
    extraMetadata: { ...(extraMetadata ?? {}), ...audit, ...(sourceLabel ? { sourceLabel } : {}) },
  });
  if (!toStatus) throw questionAlreadyAnswered();
  const { triggerRedispatchAfterResume } = await import('../workflow-handlers-resume-redispatch');
  await triggerRedispatchAfterResume(taskId);
  return { taskId, ok: true, toStatus, kind: audit.kind };
}
