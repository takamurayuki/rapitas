/** 計画の決定事項に対する時間切れ回答を、観測した計画と決定の版に結び付ける。 */
import { createLogger, prisma } from '../../../../config';
import { ValidationError } from '../../../../middleware/error-handler';
import { applyPlanDecisionAnswer } from '../../../../services/workflow/plan-decision/plan-decision-question';
import {
  collectOperatorDecisions,
  hashDecisions,
  hashText,
} from '../../../../services/workflow/plan-decision/operator-decisions';
import {
  mapAnswerSourceLabelToRevisionSource,
  persistPlanRevisionInTransaction,
} from '../../../../services/workflow/plan-revision-persistence';
import { readQuestionMetadata } from '../../../../services/workflow/question-kind-resolver';
import {
  pinDedicatedAnswer,
  questionChanged,
  recordDedicatedAdoption,
  type FileSplitPause,
} from '../../../../services/workflow/task-fit/file-split/file-split-timeout-keep';
import type { ApplyQuestionAnswerByKindParams } from '../workflow-handlers-resume-dispatch';
import { readDedicatedTimeoutAnswer } from './file-split-route';
import { composePlanRevisionInstruction } from './plan-revision-route';

const log = createLogger('plan-decision-timeout');

export async function answerPlanDecisionOnTimeout(
  params: ApplyQuestionAnswerByKindParams,
  pause: FileSplitPause,
) {
  const timeout = await readDedicatedTimeoutAnswer(params, pause);
  if (timeout?.dedicated.kind !== 'plan_decision')
    throw new ValidationError('計画の決定事項に対応する推奨を選んでください。');
  const { taskId } = params;
  const {
    dedicated: { choice },
    question,
    write,
  } = timeout;
  const { planHash, decisionsHash } = readQuestionMetadata(pause.metadata);
  const revise = choice === 'revise';
  const toStatus: 'research_done' | 'plan_created' = revise ? 'research_done' : 'plan_created';
  await prisma.$transaction(async (tx) => {
    await pinDedicatedAnswer(tx, taskId, write);
    const plan = await tx.workflowFile.findUnique({
      where: { taskId_fileType: { taskId, fileType: 'plan' } },
    });
    if (
      !plan ||
      hashText(plan.content) !== planHash ||
      hashDecisions(await collectOperatorDecisions(taskId, tx)) !== decisionsHash
    ) {
      throw questionChanged();
    }
    const pinned = await tx.workflowFile.updateMany({
      where: { id: plan.id, content: plan.content, updatedAt: plan.updatedAt },
      data: { updatedAt: plan.updatedAt },
    });
    if (pinned.count !== 1) throw questionChanged();

    if (revise) {
      const option = question.options.find((candidate) => candidate.key === choice);
      if (!option) throw questionChanged();
      const task = await tx.task.findUniqueOrThrow({
        where: { id: taskId },
        select: { updatedAt: true },
      });
      await persistPlanRevisionInTransaction(tx, {
        taskId,
        expectedUpdatedAt: task.updatedAt,
        expectedWorkflowStatus: 'awaiting_question',
        instruction: composePlanRevisionInstruction({ question, option }, write.answer),
        source: mapAnswerSourceLabelToRevisionSource('自動採用'),
        actor: 'system',
        extraMetadata: { routing: 'revision', routingReason: 'approach_change' },
      });
    } else {
      const outcome = await applyPlanDecisionAnswer({
        taskId,
        actor: 'system',
        selections: params.selections,
        questionMeta: { planHash, decisionsHash },
        timeoutDb: tx,
      });
      if (outcome !== 'override') throw questionChanged();
      await tx.task.update({
        where: { id: taskId },
        data: { workflowStatus: toStatus, status: 'in-progress' },
      });
    }
    await tx.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'awaiting_question',
        toStatus,
        actor: 'system',
        cause: 'question_resolved',
        phase: 'plan',
        metadata: JSON.stringify({
          ...params.extraMetadata,
          kind: 'execution_continuation',
          choice,
          selections: params.selections,
          sourceLabel: params.sourceLabel,
        }),
      },
    });
    await recordDedicatedAdoption(tx, taskId, toStatus, write, question.id, choice);
  });
  if (!revise) {
    await import('../workflow-handlers-resume-redispatch')
      .then(({ triggerRedispatchAfterResume }) => triggerRedispatchAfterResume(taskId))
      .catch((err) => log.warn({ err, taskId }, '[plan-decision] 再ディスパッチに失敗'));
  }
  return {
    taskId,
    ok: true as const,
    toStatus,
    kind: revise ? ('plan_revision' as const) : ('execution_continuation' as const),
  };
}
