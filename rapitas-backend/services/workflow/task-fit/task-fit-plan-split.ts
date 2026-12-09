/**
 * task-fit-plan-split
 *
 * The size check after the first plan (#1615): once a task's first plan has
 * passed the critic, measure it again — the researcher's purposes narrowed to
 * the files the plan declares — record the four measures, and when it splits,
 * withdraw the plan before anything can approve it: roll back to research_done,
 * archive plan.md, split, and have the planner run again. Shared by the HTTP
 * save (plan-post-processing.ts) and the CLI epilogue. Not responsible for the
 * critic reservation, which the callers hold, or for approving the plan.
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import {
  CONFLICT_TASK_EXEMPT_REASON,
  isConflictResolutionTask,
} from '../../github/conflict-task-identity';
import { readWorkflowFile } from '../workflow-file-utils';
import { parsePlanDeclaration } from '../plan-deviation/declaration-parser';
import { extractTaskFit, type TaskFit } from './task-fit';
import { TASK_FIT_CAUSES } from './task-fit-apply';
import {
  measureTaskFit,
  normalizeFitPath,
  type TaskFitMetrics,
} from './auto-split/task-fit-measure';
import { judgeAutoSplit } from './auto-split/task-fit-split-judge';
import { TASK_FIT_PLAN_CAUSES } from './file-split/file-split-causes';
import { fileSplitReasons } from './file-split/subsystem-parts';
import {
  hashOf,
  hasRecord,
  recordJudged,
  splitAfterPlan,
  summary,
  type PlanFitOutcome,
  type PlanFitResult,
} from './file-split/plan-rollback';

// NOTE: Moved to file-split/ for file size (#1632); re-exported so existing
// importers (content-prep.ts, tests) keep their paths.
export { TASK_FIT_PLAN_CAUSES } from './file-split/file-split-causes';
export type { PlanFitOutcome, PlanFitResult } from './file-split/plan-rollback';

const log = createLogger('task-fit-plan-split');

const SKIPPED: PlanFitOutcome = { result: null, rolledBack: false, asked: false, metrics: null };

// One check at a time per task: the HTTP save and the CLI epilogue can both
// arrive with the same plan. The second then sees research_done or the record.
const chains = new Map<number, Promise<unknown>>();
function serialized<T>(taskId: number, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(taskId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  chains.set(taskId, tail);
  void tail.then(() => {
    if (chains.get(taskId) === tail) chains.delete(taskId);
  });
  return run;
}

/** The plan's declared files, normalised and unique (d4: the fence first). */
function planFilesOf(planContent: string): string[] {
  const files = parsePlanDeclaration(planContent).declaration.files;
  return [...new Set(files.map(normalizeFitPath).filter(Boolean))];
}

/** The researcher's report narrowed to the plan's files (d1). */
function narrowToPlan(fit: TaskFit, planFiles: string[]): TaskFit {
  const inPlan = new Set(planFiles);
  const purposes = fit.purposes
    .map((p) => ({ ...p, files: p.files.filter((f) => inPlan.has(normalizeFitPath(f))) }))
    .filter((p) => p.files.length > 0);
  return { ...fit, plannedFiles: planFiles, purposes };
}

async function settle(
  taskId: number,
  planContent: string,
  language: 'ja' | 'en',
): Promise<PlanFitOutcome> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      title: true,
      githubPrId: true,
      description: true,
      workflowStatus: true,
      theme: { select: { isDevelopment: true } },
    },
  });
  if (!task?.theme?.isDevelopment || task.workflowStatus !== 'plan_created') return SKIPPED;
  // d3: one check per task, on the first plan that passed the critic.
  if (await hasRecord(taskId, TASK_FIT_PLAN_CAUSES.judged)) return SKIPPED;

  const planFiles = planFilesOf(planContent);
  const research = await readWorkflowFile(taskId, 'research').catch(() => null);
  const fit = research ? extractTaskFit(research) : null;
  const outcome = async (result: PlanFitResult, metrics: TaskFitMetrics, extra = {}) => {
    await recordJudged(taskId, 'plan_created', { result, metrics, ...extra });
    return { result, rolledBack: false, asked: false, metrics };
  };
  // NOTE: #1856 — the files a conflict resolution merges are not its size.
  if (isConflictResolutionTask(task)) {
    return outcome('exempt', measureTaskFit({ plannedFiles: [], purposes: [] }), {
      reasons: [CONFLICT_TASK_EXEMPT_REASON],
    });
  }
  if (planFiles.length === 0) {
    return outcome('unjudged', measureTaskFit({ plannedFiles: [], purposes: [] }), {
      reasons: ['no_plan_files'],
    });
  }
  // NOTE: #1632 — without readable purposes the plan used to pass unjudged.
  // Over a limit, it is now judged by its files and subsystems alone.
  const byFiles = async (purposeUnreadable: string, metrics: TaskFitMetrics) => {
    if (fileSplitReasons(metrics).length === 0) return null;
    const { settlePlanByFiles } = await import('./file-split/file-split-settle');
    return settlePlanByFiles({
      taskId,
      planContent,
      language,
      planFiles,
      metrics,
      purposeUnreadable,
    });
  };
  if (!fit) {
    const metrics = measureTaskFit({ plannedFiles: planFiles, purposes: [] });
    return (
      (await byFiles('no_readable_block', metrics)) ??
      outcome('unjudged', metrics, { reasons: ['no_readable_block'] })
    );
  }
  const narrowed = narrowToPlan(fit, planFiles);
  if (narrowed.purposes.length === 0) {
    const metrics = measureTaskFit(narrowed);
    return (
      (await byFiles('no_purposes', metrics)) ??
      outcome('passed', metrics, { reasons: ['no_purposes'] })
    );
  }
  const auto = await judgeAutoSplit(taskId, task.description, narrowed);
  const { metrics } = auto.decision;
  if (auto.decision.action === 'keep') return outcome('kept', metrics, summary(auto));
  if (auto.decision.action !== 'split') return outcome('passed', metrics, summary(auto));
  // d5: a person who chose to keep the task whole is not overruled.
  if (await hasRecord(taskId, TASK_FIT_CAUSES.splitDeclined)) {
    return outcome('declined', metrics, summary(auto));
  }
  return splitAfterPlan({ taskId, planContent, language, auto });
}

/**
 * Measure the first plan that passed the critic and split the task when it is
 * too large, withdrawing the plan first. Fails open before the rollback: a
 * broken check never stops the task, and nothing was split.
 *
 * @param params - Task, the saved plan and the agent language / タスク・保存した計画・言語
 * @returns What was done; `rolledBack` forbids approving / 結果（rolledBack なら承認しない）
 */
export function settleFirstPlanFit(params: {
  taskId: number;
  planContent: string;
  language: 'ja' | 'en';
}): Promise<PlanFitOutcome> {
  const { taskId, planContent, language } = params;
  return serialized(taskId, async () => {
    try {
      return await settle(taskId, planContent, language);
    } catch (err) {
      log.warn({ err, taskId }, '[task-fit-plan] check failed — going on (fail-open)');
      // A rollback that already committed must still forbid the approval.
      const now = await prisma.task
        .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
        .catch(() => null);
      const rolledBack =
        now?.workflowStatus === 'research_done' &&
        (await hasRecord(taskId, TASK_FIT_PLAN_CAUSES.rollback).catch(() => false));
      // A question that already parked the task must not be approved over either.
      return { ...SKIPPED, rolledBack, asked: now?.workflowStatus === 'awaiting_question' };
    }
  });
}

/**
 * Whether a plan save is the plan the check withdrew, byte for byte (ignoring
 * surrounding whitespace). Read errors count as not: the guard fails open.
 *
 * @param taskId - Task id / タスクID
 * @param content - The plan being saved / 保存しようとしている計画
 * @returns True for a re-save of the withdrawn plan / 退避した計画の再保存なら true
 */
export async function isSupersededPlanResave(taskId: number, content: string): Promise<boolean> {
  try {
    const row = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: TASK_FIT_PLAN_CAUSES.rollback },
      orderBy: { createdAt: 'desc' },
      select: { metadata: true },
    });
    if (!row?.metadata) return false;
    const meta = JSON.parse(row.metadata) as { contentHash?: unknown };
    return typeof meta.contentHash === 'string' && meta.contentHash === hashOf(content);
  } catch (err) {
    log.warn({ err, taskId }, '[task-fit-plan] could not read the rollback — going on');
    return false;
  }
}
