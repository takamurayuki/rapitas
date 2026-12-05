/**
 * Resume / File Split Route
 *
 * Answers the question about a split by file count (#1632): checks the pick,
 * claims the pause, applies it and redispatches. The effect on the task is
 * services/workflow/task-fit/file-split/file-split-answer.ts.
 */
import { ValidationError } from '../../../../middleware/error-handler';
import { createLogger } from '../../../../config/logger';
import {
  applyFileSplitAnswer,
  readFileSplitChoice,
} from '../../../../services/workflow/task-fit/file-split/file-split-answer';
import type { QuestionKind } from '../../../../services/workflow/question-kind-resolver';
import type { WorkflowStatus } from '../../../../services/workflow/workflow-types';
import { classifyStaleQuestion } from '../../../../services/workflow/question-timeout/question-timeout-classify';
import type { FileSplitPause } from '../../../../services/workflow/task-fit/file-split/file-split-timeout-keep';
import {
  claimQuestionAnswerSlot,
  questionAlreadyAnswered,
} from '../workflow-handlers-resume-guards';
import type { ApplyQuestionAnswerByKindParams } from '../workflow-handlers-resume-dispatch';

const log = createLogger('task-fit-file-split-answer');

function readTimeoutKeep(params: ApplyQuestionAnswerByKindParams, pause: FileSplitPause) {
  const { actor, timeoutFileSplitKeep, expectedQuestion, selections } = params;
  if (
    actor !== 'system' ||
    !timeoutFileSplitKeep ||
    !expectedQuestion ||
    expectedQuestion.pauseTransitionId !== pause.id ||
    params.stopOverride ||
    params.resumeImplementer ||
    !params.answer ||
    selections?.length !== 1 ||
    selections[0].questionId !== 'file_split' ||
    selections[0].selectedKey !== 'keep'
  )
    return undefined;
  const decision = classifyStaleQuestion({
    content: expectedQuestion.content,
    pause,
    themeAutoRunStopped: false,
    adoptedCount: 0,
    overrideHold: false,
  });
  if (decision.action !== 'adopt' || !decision.fileSplitKeep) return undefined;
  return {
    ...timeoutFileSplitKeep,
    version: { ...expectedQuestion, updatedAt: timeoutFileSplitKeep.updatedAt },
    cause: pause.cause,
    recommendedReason: decision.block.questions[0].recommendedReason,
    answer: params.answer,
  };
}

/**
 * Apply a person's answer. The caller holds the task lifecycle lock and has
 * passed the stop and outdated-question guards.
 *
 * @param params - Answer to apply / 適用する回答
 * @param meta - Metadata of the question transition / 質問の遷移メタデータ
 * @param audit - Question kind and stop override, recorded with the answer / 監査用の記録
 * @param pause - Latest stop read under the lifecycle lock / 最新の停止記録
 * @returns The task id, resulting status and kind / 適用結果
 * @throws {ValidationError} The answer is not a person's pick among the options / 選択でない回答
 * @throws {ConflictError} The pause was already answered / 回答済み
 */
export async function answerFileSplitQuestion(
  params: ApplyQuestionAnswerByKindParams,
  meta: Record<string, unknown> | null | undefined,
  audit: { kind: QuestionKind; stopOverridden?: boolean },
  pause: FileSplitPause,
): Promise<{ taskId: number; ok: true; toStatus: WorkflowStatus; kind: QuestionKind }> {
  const { taskId, actor, answer, selections, sourceLabel, extraMetadata } = params;
  const timeoutKeep = readTimeoutKeep(params, pause);
  const choice = params.timeoutFileSplitKeep
    ? timeoutKeep && 'keep'
    : readFileSplitChoice({ actor, selections, meta });
  if (!choice) {
    throw new ValidationError('この質問は、示した選択肢を選んで回答してください。');
  }
  if (!timeoutKeep) await claimQuestionAnswerSlot(taskId);
  const toStatus = await applyFileSplitAnswer({
    taskId,
    choice,
    answer,
    meta,
    timeoutKeep,
    extraMetadata: { ...(extraMetadata ?? {}), ...audit, ...(sourceLabel ? { sourceLabel } : {}) },
  });
  if (!toStatus) throw questionAlreadyAnswered();
  const redispatch = () =>
    import('../workflow-handlers-resume-redispatch').then(({ triggerRedispatchAfterResume }) =>
      triggerRedispatchAfterResume(taskId),
    );
  if (timeoutKeep) {
    await redispatch().catch((err) => log.warn({ err, taskId }, '[task-fit] 再ディスパッチに失敗'));
  } else {
    await redispatch();
  }
  return { taskId, ok: true, toStatus, kind: audit.kind };
}
