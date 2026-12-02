/**
 * keep-plan-approval
 *
 * Runs the auto-approval judgement after a person answered the plan/decision
 * question with `keep`. It decides nothing itself — every gate stays inside
 * maybeAutoApprovePlan.
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import type { TransitionActor } from '../../../../services/workflow/transition-recorder';
import {
  PLAN_DECISION_QUESTION_CAUSE,
  PLAN_DECISION_QUESTION_ID,
} from '../../../../services/workflow/plan-decision/plan-decision-causes';
import type { WorkflowStatus } from '../../../../services/workflow/workflow-types';
import { narrowWorkflowStatus } from '../../../../services/workflow/workflow-types.guards.generated';

const log = createLogger('workflow:keep-plan-approval');

/**
 * Whether this answer is a person keeping the plan on the decision question.
 *
 * @param cause - Cause of the pause being answered. / 質問の cause
 * @param actor - Who answered. / 回答者
 * @param selections - Picked options. / 選択肢
 * @returns True only for a user's `keep`. / ユーザーの keep なら true
 */
export function isPlanDecisionKeep(
  cause: string,
  actor: TransitionActor,
  selections?: { questionId: string; selectedKey: string | null }[],
): boolean {
  return (
    cause === PLAN_DECISION_QUESTION_CAUSE &&
    actor === 'user' &&
    selections?.find((s) => s.questionId === PLAN_DECISION_QUESTION_ID)?.selectedKey === 'keep'
  );
}

/**
 * Judge a kept plan for auto-approval. Must NOT be called while holding the task
 * lifecycle lock: the judgement may raise the question again, which takes it.
 * Never throws — the answer is already recorded.
 *
 * @param taskId - Task whose plan was kept. / 対象タスク
 * @param resumedStatus - Status the resume restored. / 復帰した状態
 * @returns The status after the judgement. / 判定後の状態
 */
export async function approveKeptPlan(
  taskId: number,
  resumedStatus: WorkflowStatus,
): Promise<WorkflowStatus> {
  let judged = resumedStatus;
  try {
    // NOTE: Lazy so tests of the dispatcher need not mock the approval's dependencies.
    const { maybeAutoApprovePlan } =
      await import('../../../../services/workflow/plan-auto-approve');
    judged = (await maybeAutoApprovePlan(taskId, 'ja', { autoAdvance: true })).newStatus;
  } catch (err) {
    log.warn({ err, taskId }, '[keep-plan-approval] approval judgement failed after keep');
  }
  // Re-read: the runner may have approved first, and then the judgement still says plan_created.
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true },
    });
    return narrowWorkflowStatus(task?.workflowStatus, judged);
  } catch (err) {
    log.warn({ err, taskId }, '[keep-plan-approval] status re-read failed');
    return judged;
  }
}
