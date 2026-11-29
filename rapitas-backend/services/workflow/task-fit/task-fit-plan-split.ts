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
import { createHash } from 'crypto';
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { recordTransition } from '../transition-recorder';
import { archiveWorkflowFile, readWorkflowFile } from '../workflow-file-utils';
import { scheduleWorkflowRedispatch } from '../workflow-redispatch';
import { parsePlanDeclaration } from '../plan-deviation/declaration-parser';
import { extractTaskFit, type TaskFit } from './task-fit';
import { TASK_FIT_CAUSES } from './task-fit-apply';
import {
  measureTaskFit,
  normalizeFitPath,
  type TaskFitMetrics,
} from './auto-split/task-fit-measure';
import { judgeAutoSplit, type AutoSplitJudgement } from './auto-split/task-fit-split-judge';
import { noteSplitFailure, runTaskFitSplit } from './auto-split/task-fit-split';

const log = createLogger('task-fit-plan-split');

/** Transition causes of the check after the first plan. */
export const TASK_FIT_PLAN_CAUSES = {
  judged: 'task_fit_plan_judged',
  // NOTE: requirement-replan-guard.ts keeps the same string; change both.
  rollback: 'task_fit_plan_split_rollback',
  resaveBlocked: 'superseded_plan_resave_blocked',
} as const;

/** What the check did; null when the plan was not judged at all. */
export type PlanFitResult =
  | 'split'
  | 'split_failed'
  | 'kept'
  | 'passed'
  | 'declined'
  | 'unjudged'
  | 'status_moved';

/** Outcome of settleFirstPlanFit. */
export interface PlanFitOutcome {
  result: PlanFitResult | null;
  /** The plan was withdrawn: the task is at research_done and must not be approved. */
  rolledBack: boolean;
  metrics: TaskFitMetrics | null;
}

const SKIPPED: PlanFitOutcome = { result: null, rolledBack: false, metrics: null };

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

const hashOf = (content: string) => createHash('sha256').update(content.trim()).digest('hex');

async function hasRecord(taskId: number, cause: string): Promise<boolean> {
  const row = await prisma.workflowTransition.findFirst({
    where: { taskId, cause },
    select: { id: true },
  });
  return row !== null && row !== undefined;
}

async function recordJudged(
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

const summary = (auto: AutoSplitJudgement) => ({
  reasons: auto.decision.reasons,
  metrics: auto.decision.metrics,
  splitProposal: auto.parts.length > 0 ? auto.parts : null,
  ...(auto.decision.keepReason
    ? { keepReason: auto.decision.keepReason, keepReasonText: auto.decision.keepReasonText }
    : {}),
});

async function settle(
  taskId: number,
  planContent: string,
  language: 'ja' | 'en',
): Promise<PlanFitOutcome> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { description: true, workflowStatus: true, theme: { select: { isDevelopment: true } } },
  });
  if (!task?.theme?.isDevelopment || task.workflowStatus !== 'plan_created') return SKIPPED;
  // d3: one check per task, on the first plan that passed the critic.
  if (await hasRecord(taskId, TASK_FIT_PLAN_CAUSES.judged)) return SKIPPED;

  const planFiles = planFilesOf(planContent);
  const research = await readWorkflowFile(taskId, 'research').catch(() => null);
  const fit = research ? extractTaskFit(research) : null;
  const outcome = async (result: PlanFitResult, metrics: TaskFitMetrics, extra = {}) => {
    await recordJudged(taskId, 'plan_created', { result, metrics, ...extra });
    return { result, rolledBack: false, metrics };
  };
  if (planFiles.length === 0) {
    return outcome('unjudged', measureTaskFit({ plannedFiles: [], purposes: [] }), {
      reasons: ['no_plan_files'],
    });
  }
  if (!fit) {
    return outcome('unjudged', measureTaskFit({ plannedFiles: planFiles, purposes: [] }), {
      reasons: ['no_readable_block'],
    });
  }
  const narrowed = narrowToPlan(fit, planFiles);
  if (narrowed.purposes.length === 0) {
    return outcome('passed', measureTaskFit(narrowed), { reasons: ['no_purposes'] });
  }
  const auto = await judgeAutoSplit(taskId, task.description, narrowed);
  const { metrics } = auto.decision;
  if (auto.decision.action === 'keep') return outcome('kept', metrics, summary(auto));
  if (auto.decision.action !== 'split') return outcome('passed', metrics, summary(auto));
  // d5: a person who chose to keep the task whole is not overruled.
  if (await hasRecord(taskId, TASK_FIT_CAUSES.splitDeclined)) {
    return outcome('declined', metrics, summary(auto));
  }
  return splitAfterPlan(taskId, planContent, language, auto);
}

/**
 * d2: withdraw the plan first, so a stop at any point leaves nothing at
 * plan_created for the reconciler to approve.
 */
async function splitAfterPlan(
  taskId: number,
  planContent: string,
  language: 'ja' | 'en',
  auto: AutoSplitJudgement,
): Promise<PlanFitOutcome> {
  const { metrics } = auto.decision;
  // NOTE: The state change and the guard's record commit together (Q1).
  // recordTransition swallows write failures, so a separate record could be
  // lost and leave research_done with nothing for the harvest guard or the
  // re-save check to read — the withdrawn plan was then saved and approved.
  // A failed create rolls the state back too and throws to the fail-open catch.
  const rolled = await prisma.$transaction(async (tx) => {
    const moved = await tx.task.updateMany({
      where: { id: taskId, workflowStatus: 'plan_created' },
      data: { workflowStatus: 'research_done', updatedAt: new Date() },
    });
    if (moved.count === 0) return false;
    await tx.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_created',
        toStatus: 'research_done',
        actor: 'system',
        cause: TASK_FIT_PLAN_CAUSES.rollback,
        phase: 'plan',
        metadata: JSON.stringify({
          contentHash: hashOf(planContent),
          reasons: auto.decision.reasons,
        }),
      },
    });
    return true;
  });
  if (!rolled) {
    // Approved, bounced or answered meanwhile: the moved state is kept.
    const now = await prisma.task
      .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
      .catch(() => null);
    await recordJudged(taskId, now?.workflowStatus ?? 'plan_created', {
      result: 'status_moved',
      ...summary(auto),
    });
    return { result: 'status_moved', rolledBack: false, metrics };
  }
  await archiveWorkflowFile(taskId, 'plan');
  const done = await runTaskFitSplit(taskId, auto.parts, {
    stage: 'plan',
    droppedDependencies: auto.droppedDependencies,
  });
  if (!done.ok && !done.skipped) await noteSplitFailure(taskId, done);
  const result: PlanFitResult = done.ok ? 'split' : done.skipped ? 'kept' : 'split_failed';
  await recordJudged(taskId, 'research_done', {
    result,
    ...summary(auto),
    followUpTaskIds: done.followUpTaskIds,
  });
  log.info(
    { taskId, result, followUpTaskIds: done.followUpTaskIds },
    '[task-fit-plan] withdrew the first plan to split the task',
  );
  scheduleWorkflowRedispatch(taskId, 'task_fit_plan_split', language);
  return { result, rolledBack: true, metrics };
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
      return { ...SKIPPED, rolledBack };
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
