/**
 * iteration-halt
 *
 * The iteration-budget halt of one auto-run task (task 881): records the halt
 * on the task, stops its agent and releases its slot. Moved out of
 * theme-auto-run-scheduler.ts (file-size limit, task 1673). Not responsible
 * for computing the budget itself — see task-iteration-budget.
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { resolveIterationBudgetForTask } from '../../task-iteration-budget';
import { recordTransition } from '../../transition-recorder';
import { releaseThemeSlot } from '../parallel/theme-active-set';
import { stopAutoRunTaskOrTheme } from '../parallel/per-task-stop';

// NOTE: same logger name as the scheduler so log filters and suppressions keep matching.
const log = createLogger('theme-auto-run-scheduler');

/**
 * Evaluate the combined iteration budget for a task about to advance, and halt
 * it when exceeded: records haltReason/haltedAt/resumeCondition on the task,
 * stops the in-flight agent the same way a user stop does, and releases the
 * slot so the theme's next tick picks a different task
 * (auto-run-advance-select.ts skips haltReason tasks).
 *
 * @param themeId - Theme currently running the task / 実行中テーマID
 * @param currentTaskId - The task being advanced this tick / 現在のタスクID
 * @param broadcast - SSE update for the theme / テーマの更新通知
 * @returns true when the task was halted (caller must not advance it further this tick) / 停止した場合true
 */
export async function haltIfIterationBudgetExceededImpl(
  themeId: number,
  currentTaskId: number,
  broadcast: (themeId: number) => void,
): Promise<boolean> {
  const state = await resolveIterationBudgetForTask(currentTaskId, { themeAutoRunEnabled: true });
  if (!state.shouldHalt || !state.haltReason) return false;

  const task = await prisma.task
    .findUnique({ where: { id: currentTaskId }, select: { workflowStatus: true } })
    .catch(() => null);
  // Task.haltReason/haltedAt/resumeCondition were just added to
  // prisma/schema/core.prisma — the generated client is pending regen until
  // the next server restart (CLAUDE.md forbids running `prisma generate`
  // manually). Narrow cast on the model only, same pending-column pattern as
  // stale-recovery-helpers.ts / task-execution-lock.ts.
  const taskModelWithHalt = prisma.task as unknown as {
    update: (args: {
      where: { id: number };
      data: { haltReason: string; haltedAt: Date; resumeCondition: string | null };
    }) => Promise<unknown>;
  };
  await taskModelWithHalt
    .update({
      where: { id: currentTaskId },
      data: {
        haltReason: state.haltReason,
        haltedAt: new Date(),
        resumeCondition: state.resumeCondition ? JSON.stringify(state.resumeCondition) : null,
      },
    })
    .catch((err) => {
      log.error({ err, taskId: currentTaskId }, '[ThemeAutoRunScheduler] Failed to record halt');
    });
  await recordTransition({
    taskId: currentTaskId,
    fromStatus: task?.workflowStatus ?? null,
    toStatus: task?.workflowStatus ?? 'draft',
    actor: 'system',
    cause: 'iteration_budget_halted',
    metadata: { reason: state.haltReason, ...state.diagnostics },
  }).catch(() => {});
  log.warn(
    { taskId: currentTaskId, themeId, haltReason: state.haltReason, ...state.diagnostics },
    `[ThemeAutoRunScheduler] Task ${currentTaskId} halted by iteration budget (${state.haltReason})`,
  );
  // NOTE: workflow-reconciler-requeue.ts excludes haltReason tasks (task 1002), so a halted task is not re-queued and re-executed after this stop.
  // Task 1552: a halt is about this task alone — with companions running it
  // stops only this task's tree (alone it is the pre-task theme stop).
  await stopAutoRunTaskOrTheme(prisma, themeId, currentTaskId);
  // Release the theme's current task: advanceTheme() re-runs this check on
  // currentTaskId every tick, so leaving it set re-halted the same task every
  // 12s and never reached selection (task 984/985, 2026-09-20).
  await releaseThemeSlot(prisma, themeId, currentTaskId, 'released');
  broadcast(themeId);
  return true;
}
