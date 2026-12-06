/**
 * solo-wait-observe
 *
 * Task 1777: which refused or never-judged candidates of a selection start a solo
 * wait. Not responsible for judging whether a task could start at all
 * (solo-startable), for ending waits or for holding new work back (solo-drain).
 */
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import type { SelectionResult } from '../../auto-run-selection-types';
import { PARKED_STILL_HELD } from '../parked-selection';
import { findSoloBlocker, type StartableContext } from './solo-startable';
import { writeSoloWait } from './solo-wait-state';

// NOTE: parallel-safety-rules and parallel-filter are loaded with `await import()` on purpose:
// parallel-safety-rules imports auto-run-selection, which reaches this module.

/** Refusals that mean "cannot start because of what runs beside it". */
const PARALLEL_REASONS: ReadonlySet<string> = new Set([
  'conflict_prone_file',
  'file_overlap',
  'same_directory',
  'import_relation',
  'candidate_plan_missing',
  'active_plan_missing',
  // Counted only after findSoloBlocker, which leaves re-check marks as the sole held kind.
  PARKED_STILL_HELD,
]);

/** CI repair queue items carry this priority (ci-repair-admission). */
const CI_REPAIR_PRIORITY = 60;

/** Plan text by task id; each plan is read once per selection. */
export type PlanReader = (taskIds: number[]) => Promise<Map<number, string | null>>;

/**
 * Cached plan reader over the injected client.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @returns Reader / 読み取り関数
 */
export function createPlanReader(prisma: PrismaClient): PlanReader {
  const cache = new Map<number, string | null>();
  return async (taskIds) => {
    const missing = taskIds.filter((id) => !cache.has(id));
    if (missing.length > 0) {
      const rows = await prisma.workflowFile.findMany({
        where: { taskId: { in: missing }, fileType: 'plan' },
        select: { taskId: true, content: true },
      });
      for (const id of missing) cache.set(id, rows.find((r) => r.taskId === id)?.content ?? null);
    }
    return cache;
  };
}

/**
 * Whether the plan touches a file that can run beside nothing.
 *
 * @param plan - plan.md text / 計画本文
 * @returns True for an any-scoped plan / any の種類なら true
 */
export async function isAnyScopedPlan(plan: string | null | undefined): Promise<boolean> {
  if (!plan) return false;
  const { collectPlanFiles, conflictProneHits } = await import('../parallel-safety-rules');
  return conflictProneHits(collectPlanFiles(plan)).some((h) => h.scope === 'any');
}

// NOTE: Removed isSoloStartable (task 1809) — a boolean could not say why a wait ended, and it
// read the open PRs only during a CI wait. findSoloBlocker (solo-startable) replaces it.

/** Tasks running on the repository, and those of the selecting theme. */
export interface RunningTasks {
  running: ReadonlySet<number>;
  own: ReadonlySet<number>;
}

/** Facts of one selection to observe. */
export interface ObserveInput extends StartableContext {
  candidateIds: number[];
  result: SelectionResult;
  /** Waits already open; not judged again. / 開いている待ち */
  waitingIds: ReadonlySet<number>;
  /** Read only when there is an any-scoped candidate. / 必要時のみ読む */
  loadRunning: () => Promise<RunningTasks>;
  perThemeLimit: number;
  cwd: string | null;
  now: Date;
}

/**
 * Start the wait of every any-scoped, startable candidate this selection could
 * not run for a parallel reason — including the ones the walk never reached
 * because an earlier candidate passed.
 *
 * @param input - The selection and its context / 選定と文脈
 * @throws {Error} When a read or write fails / 読み書き失敗時
 */
export async function observeSoloWaits(input: ObserveInput): Promise<void> {
  const { prisma, result } = input;
  const chosen = result.found ? result.taskId : null;
  const ids = input.candidateIds.filter((id) => id !== chosen && !input.waitingIds.has(id));
  if (ids.length === 0) return;
  const plans = await input.plans(ids);
  const anyIds: number[] = [];
  for (const id of ids) if (await isAnyScopedPlan(plans.get(id))) anyIds.push(id);
  if (anyIds.length === 0) return;
  const { running, own } = await input.loadRunning();

  const items = await prisma.workflowQueueItem.findMany({
    where: { taskId: { in: anyIds }, status: { in: ['queued', 'running', 'waiting_approval'] } },
    select: { taskId: true, priority: true, result: true },
  });
  // A CI repair is the continuation of work already admitted, never a new start.
  const repairing = new Set(
    items
      .filter((i) => i.priority === CI_REPAIR_PRIORITY || i.result?.includes('"ciRepairAdmission"'))
      .map((i) => i.taskId),
  );

  const opponents = [...running].map((taskId) => ({ taskId, sameTheme: own.has(taskId) }));
  // With a per-theme limit of 1 the chosen task is never a neighbour of its own theme's tasks.
  if (chosen != null && input.perThemeLimit >= 2) {
    opponents.push({ taskId: chosen, sameTheme: true });
  }
  const { buildParallelFilter } = await import('../parallel-filter');
  const judge = buildParallelFilter(prisma, opponents, input.cwd, {
    readPlan: async (taskId) => (await input.plans([taskId])).get(taskId) ?? null,
  });

  for (const taskId of anyIds) {
    if (repairing.has(taskId) || running.has(taskId)) continue;
    const refused = result.rejected?.find((r) => r.taskId === taskId);
    let reason = refused?.reason;
    // Deferred candidates passed the filter already; the rest were never reached.
    if (!reason && !result.deferred?.includes(taskId)) {
      const verdict = await judge({ id: taskId, status: 'todo' });
      if (!verdict.ok) reason = verdict.reason;
    }
    if (!reason || !PARALLEL_REASONS.has(reason)) continue;
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { themeId: true },
    });
    if (task?.themeId == null || (await findSoloBlocker(input, taskId, task.themeId))) continue;
    await writeSoloWait(prisma, {
      edge: 'started',
      taskId,
      themeId: task.themeId,
      reason,
      now: input.now,
    });
  }
}
