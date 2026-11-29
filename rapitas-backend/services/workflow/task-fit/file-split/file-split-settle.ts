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
import {
  raiseFileSplitQuestion,
  raiseFileSplitQuestionLocked,
  type QuestionSwitch,
} from './file-split-question';
import {
  detectImplementationProgress,
  type ImplementationProgress,
} from './implementation-progress';
import { hasRecord, recordJudged, splitAfterPlan, type PlanFitOutcome } from './plan-rollback';
import type { ResearchFileFit } from './research-file-fit';
import { buildSubsystemParts, fileSplitReasons } from './subsystem-parts';

const log = createLogger('task-fit-file-split');

type Judgement =
  | { action: 'kept' | 'declined' }
  | {
      action: 'split' | 'ask' | 'question_budget';
      parts: SplitPart[];
      progress: ImplementationProgress;
    };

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
  if (!('parts' in judged)) return only(judged.action);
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
  if (asked === 'asked') return { result: 'asked', rolledBack: false, asked: true, metrics };
  return only(asked === 'budget' ? 'question_budget' : 'status_moved');
}

/** Once per task, except that a failed split is tried again on the next pass. */
async function judgedForGood(taskId: number): Promise<boolean> {
  const row = await prisma.workflowTransition.findFirst({
    where: { taskId, cause: FILE_SPLIT_CAUSES.researchJudged },
    orderBy: { createdAt: 'desc' },
    select: { metadata: true },
  });
  if (!row) return false;
  try {
    return (JSON.parse(row.metadata ?? '{}') as { result?: unknown }).result !== 'split_failed';
  } catch {
    return true;
  }
}

/**
 * The same judgement right after research, for a task no plan stage will look
 * at (research-file-fit.ts decides which). Runs once per task. An unreadable
 * file list is never counted as zero: the person is asked, or the budget hit
 * is recorded. With `switchFrom` the caller holds the lifecycle lock and is
 * answering another question, which this one replaces.
 *
 * @param taskId - Task at research_done, or answering at awaiting_question / 対象タスク
 * @param fileFit - Settings and the declared files / 設定と宣言ファイル
 * @param switchFrom - The question being answered, if any / 回答中の質問
 * @returns True when the task was stopped for the person / 人の確認待ちにした場合 true
 */
export function settleResearchByFiles(
  taskId: number,
  fileFit: ResearchFileFit,
  switchFrom?: QuestionSwitch,
): Promise<boolean> {
  // NOTE: The HTTP save and the CLI epilogue can both judge the same report;
  // the second then sees the record. The answer path holds the lifecycle lock
  // and is not chained, so a chained save waiting on that lock cannot deadlock it.
  if (switchFrom) return settleResearch(taskId, fileFit, switchFrom);
  const run = (chains.get(taskId) ?? Promise.resolve()).then(
    () => settleResearch(taskId, fileFit),
    () => settleResearch(taskId, fileFit),
  );
  const tail = run.catch(() => undefined);
  chains.set(taskId, tail);
  void tail.then(() => {
    if (chains.get(taskId) === tail) chains.delete(taskId);
  });
  return run;
}

const chains = new Map<number, Promise<unknown>>();

async function settleResearch(
  taskId: number,
  fileFit: ResearchFileFit,
  switchFrom?: QuestionSwitch,
): Promise<boolean> {
  const { files, purposeUnreadable } = fileFit;
  const metrics = files ? measureTaskFit({ plannedFiles: files, purposes: [] }) : null;
  const over = metrics ? fileSplitReasons(metrics) : ['file_list_unavailable'];
  if (over.length === 0) return false;
  if (await judgedForGood(taskId)) return false;
  const reasons = [purposeUnreadable, ...over];
  const extra = {
    mode: fileFit.mode,
    includePlan: fileFit.includePlan,
    fileSource: fileFit.fileSource,
    filesReadable: files !== null,
  };
  const judged = await judge(taskId, files ?? []);
  const record = (result: string, more: Record<string, unknown> = {}) =>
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
        ...extra,
        ...('progress' in judged ? { progress: judged.progress } : {}),
        ...more,
      },
    }).catch((err) => log.warn({ err, taskId }, '[task-fit] could not record'));
  if (!('parts' in judged)) {
    await record(judged.action);
    return false;
  }
  const { parts, progress } = judged;
  if (judged.action === 'split') {
    // The checks above take time: a task stopped or started meanwhile is not split.
    const now = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true },
    });
    if (now?.workflowStatus !== (switchFrom ? 'awaiting_question' : 'research_done')) {
      await record('status_moved');
      return false;
    }
    const done = await runTaskFitSplit(taskId, parts, { stage: 'research' });
    if (!done.ok && !done.skipped) await noteSplitFailure(taskId, done);
    await record(done.ok ? 'split' : done.skipped ? 'kept' : 'split_failed', {
      followUpTaskIds: done.followUpTaskIds,
    });
    // Answering: the task must not resume on a half-done split.
    if (switchFrom && !done.ok && !done.skipped) {
      throw new Error(
        `分割に失敗しました（${done.error ?? '理由不明'}）。もう一度回答してください。`,
      );
    }
    return false;
  }
  if (judged.action === 'question_budget') {
    await record('question_budget');
    return false;
  }
  const ask = {
    taskId,
    stage: 'research' as const,
    parts,
    reasons,
    metrics,
    purposeUnreadable,
    progress,
    extra,
  };
  const raised = switchFrom
    ? await raiseFileSplitQuestionLocked(ask, switchFrom)
    : await raiseFileSplitQuestion(ask);
  await record(
    raised === 'asked' ? 'asked' : raised === 'budget' ? 'question_budget' : 'status_moved',
  );
  return raised === 'asked';
}
