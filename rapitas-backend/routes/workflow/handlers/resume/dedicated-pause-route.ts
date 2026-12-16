/**
 * Resume / Dedicated Pause Route
 *
 * Routes an answer to the pauses that have their own answer (the size question of #1632 and the
 * many-rounds question of task 1953). Split out of workflow-handlers-resume-dispatch.ts for the
 * file-size limit. Not responsible for the guards, which the dispatcher has already passed.
 */
import { FILE_SPLIT_CAUSES } from '../../../../services/workflow/task-fit/file-split/file-split-causes';
import { VERIFY_ROUNDS_QUESTION_CAUSE } from '../../../../services/workflow/verify-rounds-causes';
import type { QuestionKind } from '../../../../services/workflow/question-kind-resolver';
import type { WorkflowStatus } from '../../../../services/workflow/workflow-types';
import type { FileSplitPause } from '../../../../services/workflow/task-fit/file-split/file-split-timeout-keep';
import type { ApplyQuestionAnswerByKindParams } from './answer-params';

/** What a dedicated answer returns; `afterLock` runs once the dispatcher has released its lock. */
export interface DedicatedAnswerResult {
  taskId: number;
  ok: true;
  toStatus: WorkflowStatus;
  kind: QuestionKind;
  afterLock?: () => Promise<WorkflowStatus>;
}

/**
 * Answer the pause when it is one of the dedicated questions.
 *
 * @param params - Answer to apply / 適用する回答
 * @param meta - Metadata of the question transition / 質問の遷移メタデータ
 * @param kind - Question kind / 質問の種別
 * @param stopOverridden - The answer superseded a stop (task 944) / 停止の上書き
 * @param pause - Latest pause record / 最新の停止記録
 * @returns The result, or null when the pause is not a dedicated one / 結果。専用でなければ null
 */
export async function answerDedicatedPause(
  params: ApplyQuestionAnswerByKindParams,
  meta: Record<string, unknown> | null | undefined,
  kind: QuestionKind,
  stopOverridden: boolean,
  pause: FileSplitPause,
): Promise<DedicatedAnswerResult | null> {
  if (pause.cause === FILE_SPLIT_CAUSES.question) {
    const { answerFileSplitQuestion } = await import('./file-split-route');
    return answerFileSplitQuestion(
      params,
      meta,
      { kind, ...(stopOverridden ? { stopOverridden: true } : {}) },
      pause,
    );
  }
  if (pause.cause === VERIFY_ROUNDS_QUESTION_CAUSE) {
    const { answerVerifyRounds } = await import('./verify-rounds-route');
    return answerVerifyRounds(params, meta, kind);
  }
  return null;
}
