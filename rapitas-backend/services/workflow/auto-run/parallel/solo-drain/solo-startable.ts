/**
 * solo-startable
 *
 * Task 1809: which condition keeps an any-scoped task from starting alone. The
 * same answer is used before a solo wait starts and while it is open, so a task
 * is not waited for again while the reason lasts. Not responsible for writing
 * wait rows or holding new work back.
 */
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import type { ScopeOverlapContext } from '../../auto-run-selection-types';
import { hasScopeOverlap, openPrFilesExcept, overlappingFiles } from '../../auto-run-scope-overlap';
import { fetchSelectionCandidates } from '../../tick/candidate-query';
import { dependencyRefsOf } from '../dependency-refs';
import { dropRefsWaitingOnSelf } from '../dependency-refs-table';
import { isParkedItemStillHeld, readParkedItems, type ParkInputDeps } from '../parked-item';
import type { PlanReader } from './solo-wait-observe';

/** Overlapping files kept in a record; the metadata row stays small. */
const MAX_RECORDED_FILES = 20;

/** Why a task cannot start alone, in the order the conditions are checked. */
export type SoloBlockerCondition =
  | 'theme_stopped'
  | 'task_missing'
  | 'halted'
  | 'awaiting_answer'
  | 'plan_approval'
  | 'auto_run_excluded'
  | 'workflow_disabled'
  | 'task_status'
  | 'dependency_table'
  | 'not_candidate'
  | 'dependency_text'
  | 'parked'
  | 'open_pr_overlap';

/** The first condition that blocks a task. */
export interface SoloBlocker {
  condition: SoloBlockerCondition;
  /** What the condition is about, when there is something to name. / 条件の内訳 */
  detail?: { status?: string; taskIds?: number[]; parkKind?: string; files?: string[] };
}

/** What {@link findSoloBlocker} needs besides the task. */
export interface StartableContext {
  prisma: PrismaClient;
  plans: PlanReader;
  /** Open-PR context of the repository. / リポジトリのオープンPRの文脈 */
  scopeOverlap?: ScopeOverlapContext;
  parked?: ParkInputDeps;
}

/**
 * Find what keeps the task from taking a slot if nothing else ran.
 *
 * @param ctx - Client and context / 判定の材料
 * @param taskId - Task / タスクID
 * @param themeId - Theme of the task / タスクのテーマ
 * @returns The first blocking condition, or null when startable / 阻む条件。開始可能なら null
 * @throws {Error} When a read fails / 読み取り失敗時
 */
export async function findSoloBlocker(
  ctx: StartableContext,
  taskId: number,
  themeId: number,
): Promise<SoloBlocker | null> {
  const { prisma } = ctx;
  const run = await prisma.themeAutoRun.findFirst({ where: { themeId } });
  if (!run || run.status !== 'running' || run.enabled === false) {
    return { condition: 'theme_stopped' };
  }
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      status: true,
      workflowStatus: true,
      haltReason: true,
      description: true,
      autoRunExcluded: true,
      workflowDisabled: true,
      dependencies: {
        where: { dependsOn: { status: { not: 'done' } } },
        select: { dependsOnTaskId: true },
      },
    },
  });
  if (!task) return { condition: 'task_missing' };
  if (task.haltReason) return { condition: 'halted' };
  if (task.workflowStatus === 'awaiting_question') return { condition: 'awaiting_answer' };
  if (task.workflowStatus === 'plan_created') return { condition: 'plan_approval' };
  if (task.autoRunExcluded) return { condition: 'auto_run_excluded' };
  if (task.workflowDisabled) return { condition: 'workflow_disabled' };
  if (task.status !== 'todo' && task.status !== 'in-progress') {
    return { condition: 'task_status', detail: { status: task.status } };
  }
  if (task.dependencies.length > 0) {
    const taskIds = task.dependencies.map((d) => d.dependsOnTaskId);
    return { condition: 'dependency_table', detail: { taskIds } };
  }
  // Last line of defence: whatever else the candidate query refuses (subtask, 100-row cap).
  const candidates = await fetchSelectionCandidates(prisma, themeId, []);
  if (!candidates.some((c) => c.id === taskId)) return { condition: 'not_candidate' };

  const plan = (await ctx.plans([taskId])).get(taskId);
  const refs = await dropRefsWaitingOnSelf(
    prisma,
    taskId,
    dependencyRefsOf({
      taskId,
      plan,
      description: task.description,
      workflowStatus: task.workflowStatus,
    }),
  );
  if (refs.length > 0) {
    const rows = await prisma.task.findMany({
      where: { id: { in: refs } },
      select: { id: true, status: true },
    });
    const taskIds = rows.filter((r) => r.status !== 'done').map((r) => r.id);
    if (taskIds.length > 0) return { condition: 'dependency_text', detail: { taskIds } };
  }

  for (const item of await readParkedItems(prisma, [taskId])) {
    // A re-check mark clears by itself once nothing runs; the other kinds may not.
    if (item.mark.kind !== 'recheck' && (await isParkedItemStillHeld(prisma, item, ctx.parked))) {
      return { condition: 'parked', detail: { parkKind: item.mark.kind } };
    }
  }

  // NOTE: Checked with or without a CI wait (task 1809): a wait begun while nothing awaited CI
  // held new work back and then ended unstartable as soon as one did. An in-progress task owns
  // a worktree with partial work and is never kept off the open PRs (task 905).
  const scope = ctx.scopeOverlap;
  if (scope && task.status !== 'in-progress') {
    const planFiles = await scope.getPlanFiles(taskId);
    if (hasScopeOverlap(planFiles, openPrFilesExcept(scope, taskId))) {
      const files = overlappingFiles(planFiles, openPrFilesExcept(scope, taskId)).slice(
        0,
        MAX_RECORDED_FILES,
      );
      return { condition: 'open_pr_overlap', detail: { files } };
    }
  }
  return null;
}
