/**
 * auto-run-stall-guard
 *
 * Scheduler-tick release of queue-item residue pinning a TERMINAL task as a
 * theme's currentTaskId (task 618, 事例2: a done task held for 8+ minutes).
 * The scheduler's wait branch returns silently while ANY active item exists,
 * so a leftover 'running'/'queued'/'waiting_approval' item of an already-done
 * task wedged the theme forever. Not responsible for non-terminal tasks —
 * those are the reconciler sweep's job (workflow-reconciler-queue-stall).
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { resolveTaskWorkflowState } from '../../task/task-resolver';
import { isTaskTerminalForQueue } from '../workflow-queue';
import { logCycleEvent } from '../../observability';
import { notifyStallReleased } from './auto-run-notifications';
import { releaseCurrentTaskIfMatches } from '../../task/task-terminal-current-release';
import { isTaskAwaitingCi } from '../awaiting-ci-lookup';

const log = createLogger('auto-run-stall-guard');

// Consecutive residue detections per theme. In-memory on purpose: a restart
// merely delays the release, and the scheduler's cancelled-current handling is
// the primary defence. Deliberately not a time window (windows reset the guard).
// NOTE: Keyed per theme AND task (task 1552) — the head and its companions are
// all checked every tick, and a per-theme entry was reset by the other task
// each time, so a terminal companion's slot was never freed.
const residueStreak = new Map<number, Map<number, number>>();
const RESIDUE_RELEASE_STREAK = 2;

function noteResidue(themeId: number, taskId: number): number {
  const perTask = residueStreak.get(themeId) ?? new Map<number, number>();
  // A task that left its slot is no longer checked, so its entry just idles.
  const count = (perTask.get(taskId) ?? 0) + 1;
  perTask.set(taskId, count);
  residueStreak.set(themeId, perTask);
  return count;
}

function clearResidue(themeId: number, taskId: number): void {
  const perTask = residueStreak.get(themeId);
  if (!perTask) return;
  perTask.delete(taskId);
  if (perTask.size === 0) residueStreak.delete(themeId);
}

/**
 * Cancel the active queue items of a theme's current task IF that task is
 * already terminal (done/cancelled/wf=completed). CAS on the active statuses so
 * a concurrent stop/dequeue is never clobbered — a lost race is a safe no-op.
 * Non-terminal tasks (the normal in-flight case) are left completely untouched.
 *
 * @param prisma - Prisma client instance
 * @param themeId - Theme holding the task. / 対象テーマ
 * @param currentTaskId - The theme's current task. / current タスク
 * @param currentItems - Active queue items of that task. / アクティブ項目
 * @returns Items cancelled (0 = task not terminal or CAS lost). / 解除件数
 */
export async function releaseStaleActiveItems(
  prisma: PrismaClient,
  themeId: number,
  currentTaskId: number,
  currentItems: Array<{ id: number; taskId: number; status: string }>,
): Promise<number> {
  // Task 1571: the items of a CI-waiting task are not residue. A read error falls through —
  // releasing still needs the positive terminal evidence below.
  if (await isTaskAwaitingCi(currentTaskId, prisma)) {
    clearResidue(themeId, currentTaskId);
    return 0;
  }

  const task = await resolveTaskWorkflowState(currentTaskId);
  // Positive terminal evidence only — a null lookup can be a transient DB
  // error and must never cancel a live task's items.
  if (!isTaskTerminalForQueue(task)) {
    clearResidue(themeId, currentTaskId);
    return 0;
  }

  const ids = currentItems.map((i) => i.id);
  if (ids.length === 0) {
    clearResidue(themeId, currentTaskId); // no residue this tick: the streak is broken
    return 0;
  }

  const updated = await prisma.workflowQueueItem
    .updateMany({
      where: { id: { in: ids }, status: { in: ['queued', 'running', 'waiting_approval'] } },
      data: {
        status: 'cancelled',
        completedAt: new Date(),
        errorMessage:
          'タスクは既に終端状態のため、残留キュー項目を自動キャンセルしました（停滞ガード）',
      },
    })
    .catch(() => ({ count: 0 }));
  if (updated.count === 0) {
    clearResidue(themeId, currentTaskId); // nothing was released (lost CAS): not a recorded residue
    return 0;
  }

  log.warn(
    { themeId, taskId: currentTaskId, released: updated.count },
    '[stall-guard] Released active queue-item residue of a terminal current task',
  );
  logCycleEvent('task.stall_released', {
    theme: themeId,
    task: currentTaskId,
    ok: true,
    cause: 'terminal_task_active_item_residue',
    count: updated.count,
    msg: 'terminal current task held active queue items — released',
  });
  await notifyStallReleased(
    themeId,
    currentTaskId,
    updated.count,
    'terminal_task_active_item_residue',
  );
  // The residue's execution keeps running unless told otherwise: task 856
  // (2026-09-05) was set done mid-implementation, its item was released here,
  // and the implementer ran on for 30 more minutes against a done task.
  // Lazy import — stop-task-agents pulls the orchestrator graph.
  const { stopTaskAgents } = await import('../../agents/stop-task-agents');
  await stopTaskAgents(currentTaskId, {
    errorMessage: 'タスクは既に終端状態のため、残留実行を停止しました（停滞ガード）',
  }).catch((err) => {
    log.warn({ err, taskId: currentTaskId }, '[stall-guard] stopTaskAgents failed');
  });
  // Counted only when a stall_released was recorded above; the same terminal task
  // pinned again on the next tick means the theme slot itself must be freed.
  if (noteResidue(themeId, currentTaskId) >= RESIDUE_RELEASE_STREAK) {
    await releaseCurrentTaskIfMatches(prisma, currentTaskId).catch(() => 0);
    clearResidue(themeId, currentTaskId);
  }
  return updated.count;
}
