/**
 * Resume / File Split Route
 *
 * Answers the question about a split by file count (#1632): checks the pick,
 * claims the pause, applies it and redispatches. The effect on the task is
 * services/workflow/task-fit/file-split/file-split-answer.ts.
 */
import { ValidationError } from '../../../../middleware/error-handler';
import { createLogger } from '../../../../config/logger';
import { prisma } from '../../../../config';
import {
  applyFileSplitAnswer,
  readFileSplitChoice,
} from '../../../../services/workflow/task-fit/file-split/file-split-answer';
import type { QuestionKind } from '../../../../services/workflow/question-kind-resolver';
import type { WorkflowStatus } from '../../../../services/workflow/workflow-types';
import { classifyStaleQuestion } from '../../../../services/workflow/question-timeout/question-timeout-classify';
import { resolveHumanOverrideHold } from '../../../../services/workflow/question-auto-answer-override-gate';
import type { FileSplitPause } from '../../../../services/workflow/task-fit/file-split/file-split-timeout-keep';
import {
  claimQuestionAnswerSlot,
  questionAlreadyAnswered,
} from '../workflow-handlers-resume-guards';
import type { ApplyQuestionAnswerByKindParams } from '../workflow-handlers-resume-dispatch';

const log = createLogger('task-fit-file-split-answer');

export async function readDedicatedTimeoutAnswer(
  params: ApplyQuestionAnswerByKindParams,
  pause: FileSplitPause,
) {
  const { actor, timeoutDedicatedAnswer, expectedQuestion, selections } = params;
  if (
    actor !== 'system' ||
    !timeoutDedicatedAnswer ||
    !expectedQuestion ||
    expectedQuestion.pauseTransitionId !== pause.id ||
    params.stopOverride ||
    params.resumeImplementer ||
    !params.answer ||
    selections?.length !== 1
  )
    return undefined;
  const task = await prisma.task.findUnique({
    where: { id: params.taskId },
    select: { themeId: true },
  });
  if (!task) return undefined;
  const autoRun =
    task.themeId == null
      ? null
      : await prisma.themeAutoRun.findFirst({
          where: { themeId: task.themeId },
          select: { enabled: true },
        });
  const decision = classifyStaleQuestion({
    content: expectedQuestion.content,
    pause,
    themeAutoRunStopped: autoRun?.enabled === false,
    adoptedCount: 0,
    overrideHold: (await resolveHumanOverrideHold(params.taskId)).hold,
  });
  if (decision.action !== 'adopt' || !decision.dedicated) return undefined;
  const [question] = decision.block.questions;
  if (
    selections[0].questionId !== question.id ||
    selections[0].selectedKey !== decision.dedicated.choice
  )
    return undefined;
  return {
    dedicated: decision.dedicated,
    question,
    write: {
      ...timeoutDedicatedAnswer,
      version: { ...expectedQuestion, updatedAt: timeoutDedicatedAnswer.updatedAt },
      cause: pause.cause,
      recommendedReason: question.recommendedReason,
      answer: params.answer,
    },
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
  const timeout = params.timeoutDedicatedAnswer
    ? await readDedicatedTimeoutAnswer(params, pause)
    : undefined;
  const timeoutAnswer = timeout?.dedicated.kind === 'file_split' ? timeout.write : undefined;
  const choice = params.timeoutDedicatedAnswer
    ? timeout?.dedicated.kind === 'file_split' && timeout.dedicated.choice
    : readFileSplitChoice({ actor, selections, meta });
  if (!choice) {
    throw new ValidationError('この質問は、示した選択肢を選んで回答してください。');
  }
  if (!timeoutAnswer) await claimQuestionAnswerSlot(taskId);
  const toStatus = await applyFileSplitAnswer({
    taskId,
    choice,
    answer,
    meta,
    timeoutAnswer,
    extraMetadata: { ...(extraMetadata ?? {}), ...audit, ...(sourceLabel ? { sourceLabel } : {}) },
  });
  if (!toStatus) throw questionAlreadyAnswered();
  const redispatch = () =>
    import('../workflow-handlers-resume-redispatch').then(({ triggerRedispatchAfterResume }) =>
      triggerRedispatchAfterResume(taskId),
    );
  if (timeoutAnswer) {
    await redispatch().catch((err) => log.warn({ err, taskId }, '[task-fit] 再ディスパッチに失敗'));
  } else {
    await redispatch();
  }
  return { taskId, ok: true, toStatus, kind: audit.kind };
}
