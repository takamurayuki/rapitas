/**
 * plan-rollback
 *
 * Withdraws a plan to split its task and records the plan-stage judgement
 * (#1615, moved out of task-fit-plan-split.ts for #1632). Not responsible for
 * deciding whether to split.
 */
import { createHash } from 'crypto';
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { recordTransition } from '../../transition-recorder';
import { archiveWorkflowFile } from '../../workflow-file-utils';
import type { Prisma } from '../../../../generated/prisma-postgres';
import { questionChanged } from './file-split-timeout-keep';
import { scheduleWorkflowRedispatch } from '../../workflow-redispatch';
import type { TaskFitMetrics } from '../auto-split/task-fit-measure';
import type { AutoSplitJudgement } from '../auto-split/task-fit-split-judge';
import { noteSplitFailure, runTaskFitSplit } from '../auto-split/task-fit-split';
import { TASK_FIT_PLAN_CAUSES } from './file-split-causes';

const log = createLogger('task-fit-plan-split');

/** What the check did; null when the plan was not judged at all. */
export type PlanFitResult =
  | 'split'
  | 'split_failed'
  | 'kept'
  | 'passed'
  | 'declined'
  | 'unjudged'
  | 'status_moved'
  | 'asked'
  | 'question_budget'
  | 'exempt';

/** Outcome of settleFirstPlanFit. */
export interface PlanFitOutcome {
  result: PlanFitResult | null;
  /** The plan was withdrawn: the task is at research_done and must not be approved. */
  rolledBack: boolean;
  /** A person is asked about the split: the plan must not be approved meanwhile. */
  asked: boolean;
  metrics: TaskFitMetrics | null;
}

/** Hash of a plan, ignoring surrounding whitespace. */
export const hashOf = (content: string) =>
  createHash('sha256').update(content.trim()).digest('hex');

/**
 * Whether the task has a transition with this cause.
 *
 * @param taskId - Task id / タスクID
 * @param cause - Transition cause / 遷移の原因
 * @returns True when one exists / あれば true
 */
export async function hasRecord(taskId: number, cause: string): Promise<boolean> {
  const row = await prisma.workflowTransition.findFirst({
    where: { taskId, cause },
    select: { id: true },
  });
  return row !== null && row !== undefined;
}

/**
 * Record the plan-stage judgement. A failed record never stops the task.
 *
 * @param taskId - Task id / タスクID
 * @param status - Workflow status at the time / その時点の状態
 * @param metadata - What to keep / 残す内容
 */
export async function recordJudged(
  taskId: number,
  status: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await recordTransition({
    taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause: TASK_FIT_PLAN_CAUSES.judged,
    phase: 'plan',
    metadata: { stage: 'plan', ...metadata },
  }).catch((err) => log.warn({ err, taskId }, '[task-fit-plan] could not record'));
}

/** What the record keeps of a split judgement. */
export const summary = (auto: AutoSplitJudgement) => ({
  reasons: auto.decision.reasons,
  metrics: auto.decision.metrics,
  splitProposal: auto.parts.length > 0 ? auto.parts : null,
  ...(auto.decision.keepReason
    ? { keepReason: auto.decision.keepReason, keepReasonText: auto.decision.keepReasonText }
    : {}),
});

/** Input to {@link splitAfterPlan}. */
export interface SplitAfterPlanInput {
  taskId: number;
  planContent: string;
  language: 'ja' | 'en';
  auto: AutoSplitJudgement;
  /** Status the plan is withdrawn from (awaiting_question after an answer). */
  from?: 'plan_created' | 'awaiting_question';
  /** Extra fields of the judgement record. */
  extra?: Record<string, unknown>;
  /** Who narrows the criteria. */
  actor?: string;
  /** False when the caller redispatches itself. */
  redispatch?: boolean;
}

function rollbackRow(taskId: number, fromStatus: string, content: string, reasons: string[]) {
  return {
    taskId,
    fromStatus,
    toStatus: 'research_done',
    actor: 'system',
    cause: TASK_FIT_PLAN_CAUSES.rollback,
    phase: 'plan',
    metadata: JSON.stringify({ contentHash: hashOf(content), reasons }),
  };
}

/** 版を確認して計画を退避し、未承認のまま取り下げた履歴を残す。 */
export async function withdrawPlanForTimeoutSplit(
  tx: Prisma.TransactionClient,
  taskId: number,
  plan: { content: string; updatedAt: Date },
  reasons: string[],
) {
  const { archiveWorkflowFileInTransaction } = await import('../../workflow-file-utils');
  if (!(await archiveWorkflowFileInTransaction(tx, taskId, 'plan', plan))) throw questionChanged();
  await tx.workflowTransition.create({
    data: rollbackRow(taskId, 'awaiting_question', plan.content, reasons),
  });
}

/**
 * d2: withdraw the plan first, so a stop at any point leaves nothing at
 * plan_created for the reconciler to approve.
 *
 * @param input - Task, plan and the split / タスク・計画・分割内容
 * @returns What was done / 結果
 * @throws When the rollback cannot be written or the plan cannot be archived / 巻き戻し・退避の失敗
 */
export async function splitAfterPlan(input: SplitAfterPlanInput): Promise<PlanFitOutcome> {
  const { taskId, planContent, language, auto } = input;
  const from = input.from ?? 'plan_created';
  const extra = input.extra ?? {};
  const { metrics } = auto.decision;
  // NOTE: The state change and the guard's record commit together (Q1).
  // recordTransition swallows write failures, so a separate record could be
  // lost and leave research_done with nothing for the harvest guard or the
  // re-save check to read — the withdrawn plan was then saved and approved.
  // A failed create rolls the state back too and throws to the fail-open catch.
  const rolled = await prisma.$transaction(async (tx) => {
    const moved = await tx.task.updateMany({
      where: { id: taskId, workflowStatus: from },
      data: { workflowStatus: 'research_done', updatedAt: new Date() },
    });
    if (moved.count === 0) return false;
    await tx.workflowTransition.create({
      data: rollbackRow(taskId, from, planContent, auto.decision.reasons),
    });
    return true;
  });
  if (!rolled) {
    // Approved, bounced or answered meanwhile: the moved state is kept.
    const now = await prisma.task
      .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
      .catch(() => null);
    await recordJudged(taskId, now?.workflowStatus ?? from, {
      result: 'status_moved',
      ...summary(auto),
      ...extra,
    });
    return { result: 'status_moved', rolledBack: false, asked: false, metrics };
  }
  await archiveWorkflowFile(taskId, 'plan');
  const done = await runTaskFitSplit(taskId, auto.parts, {
    stage: 'plan',
    droppedDependencies: auto.droppedDependencies,
    ...(input.actor ? { actor: input.actor } : {}),
  });
  if (!done.ok && !done.skipped) await noteSplitFailure(taskId, done);
  const result: PlanFitResult = done.ok ? 'split' : done.skipped ? 'kept' : 'split_failed';
  await recordJudged(taskId, 'research_done', {
    result,
    ...summary(auto),
    ...extra,
    followUpTaskIds: done.followUpTaskIds,
  });
  log.info(
    { taskId, result, followUpTaskIds: done.followUpTaskIds },
    '[task-fit-plan] withdrew the first plan to split the task',
  );
  if (input.redispatch !== false) {
    scheduleWorkflowRedispatch(taskId, 'task_fit_plan_split', language);
  }
  return { result, rolledBack: true, asked: false, metrics };
}
