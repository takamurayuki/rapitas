/**
 * file-split-settle
 *
 * The size check from the declared files alone (#1632), for a task whose
 * purposes cannot be read: split, ask, or only record. Runs after the first
 * plan, and after research for a lightweight task, which has no plan stage.
 * Not responsible for the question text or its answer (file-split-question.ts).
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { parseSpecArray } from '../../../intake/spec-quality-checker';
import { recordTransition } from '../../transition-recorder';
import { TASK_FIT_CAUSES } from '../task-fit-apply';
import { measureTaskFit, type TaskFitMetrics } from '../auto-split/task-fit-measure';
import { hasBeenSplit, isSplitChild } from '../auto-split/task-fit-split-judge';
import { noteSplitFailure, runTaskFitSplit } from '../auto-split/task-fit-split';
import type { SplitPart } from '../auto-split/task-fit-split-parts';
import { FILE_SPLIT_BASIS, FILE_SPLIT_CAUSES } from './file-split-causes';
import { raiseFileSplitQuestion } from './file-split-question';
import { detectImplementationProgress, type ImplementationProgress } from './implementation-progress';
import { hasRecord, recordJudged, splitAfterPlan, type PlanFitOutcome } from './plan-rollback';
import { buildSubsystemParts, fileSplitReasons } from './subsystem-parts';

const log = createLogger('task-fit-file-split');

type Judgement =
  | { action: 'kept' | 'declined' }
  | { action: 'split' | 'ask' | 'question_budget'; parts: SplitPart[]; progress: ImplementationProgress };

/** The first matching row decides: kept, declined, split, ask, budget. */
async function judge(taskId: number, files: string[]): Promise<Judgement> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { title: true, description: true, acceptanceCriteria: true },
  });
  if (!task) throw new Error('task not found');
  if (isSplitChild(task.description) || (await hasBeenSplit(taskId))) return { action: 'kept' };
  if (await hasRecord(taskId, TASK_FIT_CAUSES.splitDeclined)) return { action: 'declined' };
  const progress = await detectImplementationProgress(taskId);
  const parts = buildSubsystemParts({
    taskId,
    title: task.title,
    files,
    criteria: parseSpecArray(task.acceptanceCriteria),
  });
  if (progress === 'none' && parts.length >= 2) return { action: 'split', parts, progress };
  const { checkPlanQuestionBudget } = await import('../../workflow-plan-question-guard');
  const { allowed } = await checkPlanQuestionBudget(taskId);
  return { action: allowed ? 'ask' : 'question_budget', parts, progress };
}

/** Input to {@link settlePlanByFiles}. */
export interface SettlePlanByFilesInput {
  taskId: number;
  planContent: string;
  language: 'ja' | 'en';
  planFiles: string[];
  metrics: TaskFitMetrics;
  /** no_readable_block or no_purposes. */
  purposeUnreadable: string;
}

/**
 * Judge a first plan over a limit whose purposes cannot be read.
 *
 * @param input - Task, plan and its measures / タスク・計画・指標
 * @returns What was done / 結果
 */
export async function settlePlanByFiles(input: SettlePlanByFilesInput): Promise<PlanFitOutcome> {
  const { taskId, planContent, language, planFiles, metrics, purposeUnreadable } = input;
  const reasons = [purposeUnreadable, ...fileSplitReasons(metrics)];
  const basis = { basis: FILE_SPLIT_BASIS, purposeUnreadable };
  const judged = await judge(taskId, planFiles);
  const only = async (result: 'kept' | 'declined' | 'question_budget' | 'status_moved') => {
    await recordJudged(taskId, 'plan_created', {
      result,
      reasons,
      metrics,
      ...basis,
      ...('progress' in judged ? { progress: judged.progress } : {}),
    });
    return { result, rolledBack: false, asked: false, metrics };
  };
  if (judged.action === 'kept' || judged.action === 'declined') return only(judged.action);
  const { parts, progress } = judged;
  if (judged.action === 'split') {
    return splitAfterPlan({
      taskId,
      planContent,
      language,
      auto: {
        decision: { action: 'split', reasons, metrics, groups: [] },
        parts,
        droppedDependencies: [],
      },
      extra: { ...basis, progress },
    });
  }
  if (judged.action === 'question_budget') return only('question_budget');
  const asked = await raiseFileSplitQuestion({
    taskId,
    stage: 'plan',
    parts,
    reasons,
    metrics,
    purposeUnreadable,
    progress,
  });
  return asked ? { result: 'asked', rolledBack: false, asked, metrics } : only('status_moved');
}

/**
 * The same judgement right after research, for a lightweight task only: no
 * plan stage will ever look at it again. Runs once per task and fails open.
 *
 * @param taskId - Task at research_done / research_done のタスク
 * @param plannedFiles - Files the researcher declared / 調査の宣言ファイル
 * @returns True when the task was stopped for the person / 人の確認待ちにした場合 true
 */
export async function settleResearchByFiles(
  taskId: number,
  plannedFiles: string[],
): Promise<boolean> {
  const metrics = measureTaskFit({ plannedFiles, purposes: [] });
  const over = fileSplitReasons(metrics);
  if (over.length === 0) return false;
  if (await hasRecord(taskId, FILE_SPLIT_CAUSES.researchJudged)) return false;
  const purposeUnreadable = 'no_purposes';
  const reasons = [purposeUnreadable, ...over];
  const judged = await judge(taskId, plannedFiles);
  const record = (result: string, extra: Record<string, unknown> = {}) =>
    recordTransition({
      taskId,
      fromStatus: 'research_done',
      toStatus: 'research_done',
      actor: 'system',
      cause: FILE_SPLIT_CAUSES.researchJudged,
      phase: 'research',
      metadata: {
        stage: 'research',
        result,
        reasons,
        metrics,
        basis: FILE_SPLIT_BASIS,
        purposeUnreadable,
        ...('progress' in judged ? { progress: judged.progress } : {}),
        ...extra,
      },
    }).catch((err) => log.warn({ err, taskId }, '[task-fit] could not record'));
  if (judged.action === 'kept' || judged.action === 'declined') {
    await record(judged.action);
    return false;
  }
  const { parts, progress } = judged;
  if (judged.action === 'split') {
    const done = await runTaskFitSplit(taskId, parts, { stage: 'research' });
    if (!done.ok && !done.skipped) await noteSplitFailure(taskId, done);
    await record(done.ok ? 'split' : done.skipped ? 'kept' : 'split_failed', {
      followUpTaskIds: done.followUpTaskIds,
    });
    return false;
  }
  if (judged.action === 'question_budget') {
    await record('question_budget');
    return false;
  }
  const asked = await raiseFileSplitQuestion({
    taskId,
    stage: 'research',
    parts,
    reasons,
    metrics,
    purposeUnreadable,
    progress,
  });
  await record(asked ? 'asked' : 'status_moved');
  return asked;
}
