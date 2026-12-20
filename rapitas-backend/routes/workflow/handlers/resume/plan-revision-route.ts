/**
 * Resume / Plan Revision Route
 *
 * Sends an answer that requires a new plan back to the planner. Split out of
 * workflow-handlers-resume-dispatch.ts for file size (#1632). Not responsible
 * for deciding which answers need it.
 */
import { prisma } from '../../../../config';
import { NotFoundError } from '../../../../middleware/error-handler';
import type { WorkflowStatus } from '../../../../services/workflow/workflow-types';
import type {
  AnswerRoutingReason,
  SelectedOption,
} from '../../../../services/workflow/question-answer-routing';
import {
  persistPlanRevisionCore,
  mapAnswerSourceLabelToRevisionSource,
} from '../../../../services/workflow/plan-revision-persistence';
import { questionAlreadyAnswered } from '../workflow-handlers-resume-guards';

/**
 * 改訂の起点となった選択肢と回答本文を指示に含める。
 *
 * @param match - The matched question/option. / 一致した質問と選択肢
 * @param answer - The raw answer body, if any. / 回答本文
 * @returns The instruction text persisted onto the transition. / 合成した指示文
 */
export function composePlanRevisionInstruction(
  match: SelectedOption,
  answer: string | undefined,
): string {
  const consequencePart = match.option.consequence ? `（${match.option.consequence}）` : '';
  const answerBody = answer && answer.trim() ? answer.trim() : 'なし';
  return (
    `質問「${match.question.summary}」への回答により計画改訂が要求されました。` +
    `選択: ${match.option.label}${consequencePart}。回答本文: ${answerBody}`
  );
}

/**
 * 質問待ちを確認し、改訂を既存の状態更新と同じトランザクションで記録する。
 *
 * @param taskId - Task being answered. / 対象タスク
 * @param match - The option that forced the revision. / 改訂の契機の選択肢
 * @param reason - Routing reason recorded on the transition. / 振り分け理由
 * @param answer - The raw answer body, if any. / 回答本文
 * @param sourceLabel - Label describing who/what answered. / 回答元ラベル
 * @param audit - Extra fields recorded on the transition. / 遷移に残す追加情報
 * @returns 改訂への遷移結果。
 * @throws {NotFoundError} タスクが無い場合。
 * @throws {ConflictError} 質問が回答済みの場合。
 */
export async function tryRoutePlanRevision(
  taskId: number,
  match: SelectedOption,
  reason: AnswerRoutingReason,
  answer: string | undefined,
  sourceLabel: string | undefined,
  audit: Record<string, unknown> = {},
): Promise<{ taskId: number; ok: true; toStatus: WorkflowStatus; kind: 'plan_revision' }> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { updatedAt: true, workflowStatus: true },
  });
  if (!task) throw new NotFoundError('Task not found');
  if (task.workflowStatus !== 'awaiting_question') throw questionAlreadyAnswered();

  const instruction = composePlanRevisionInstruction(match, answer);
  const source = mapAnswerSourceLabelToRevisionSource(sourceLabel ?? 'ユーザー選択');

  try {
    await persistPlanRevisionCore(prisma, {
      taskId,
      expectedUpdatedAt: task.updatedAt,
      expectedWorkflowStatus: task.workflowStatus,
      instruction,
      source,
      extraMetadata: { routing: 'revision', routingReason: reason, ...audit },
    });
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'P2025')
      throw questionAlreadyAnswered();
    throw err;
  }

  return { taskId, ok: true, toStatus: 'research_done', kind: 'plan_revision' };
}
