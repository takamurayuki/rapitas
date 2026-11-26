/**
 * ci-wait-outcome
 *
 * Scheduler-side resolution for items that ended without finishing their task
 * (task 1554): a verify_done item released while its PR waits for CI (or for a
 * conflict resolver / review decision) frees only the theme slot and is not
 * counted as completed, and a task force-stopped for a CI repair is requeued
 * instead of blocked. Also hosts the held-task release moved out of
 * auto-run-resolve-outcome for the file-size limit.
 * Not responsible for selecting the next task — callers do that.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { logCycleEvent } from '../../../observability';
import { WorkflowQueueService } from '../../workflow-queue';
import { readAutoRunHold } from '../auto-run-hold-check';
import { releaseThemeSlot, retrackThemeSlot } from '../parallel/theme-active-set';
import { getPreemptMark, updatePreemptState } from './ci-repair-preempt-state';
import { CI_WAIT_PHASE } from './ci-wait-status';

const log = createLogger('theme-auto-run-scheduler');

export { CI_WAIT_PHASE };

/** Item phases that release a slot while the task stays verify_done. */
const RELEASED_ITEM_PHASES = new Set([CI_WAIT_PHASE, 'awaiting_merge', 'awaiting_review']);

/** The terminal queue item fields this module reads. */
export interface TerminalItemLike {
  status: string;
  currentPhase?: string | null;
}

/** The task fields this module reads. */
export interface TaskStateLike {
  status: string;
  workflowStatus?: string | null;
}

/**
 * Whether the item finished as a slot release while its task is still open
 * (CI wait, conflict resolver, review hold). A missing phase keeps the old path.
 *
 * @param item - Latest terminal queue item. / 最新の終端キュー項目
 * @param task - Current task state. / タスク状態
 * @returns true when the slot must be released without completing. / 完了扱いせず解放すべきなら true
 */
export function isReleasedWithoutCompletion(
  item: TerminalItemLike | null | undefined,
  task: TaskStateLike | null | undefined,
): boolean {
  if (item?.status !== 'completed' || typeof item.currentPhase !== 'string') return false;
  if (!RELEASED_ITEM_PHASES.has(item.currentPhase) || !task) return false;
  return task.status !== 'done' && task.workflowStatus !== 'completed';
}

/**
 * Release a CI-waiting task's slot, or requeue a task force-stopped for a CI
 * repair. Runs right after the cancelled branch of resolveCurrentTaskOutcome.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @param taskId - Task being resolved / 解決対象のタスク
 * @param item - Latest terminal queue item / 最新の終端キュー項目
 * @param task - Current task state / タスク状態
 * @returns `released` (caller selects the next task), `requeued` (caller
 *   returns), or null when neither applies. / 処理結果
 */
export async function handleDeferredOrPreemptedOutcome(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
  item: TerminalItemLike | null | undefined,
  task: TaskStateLike | null | undefined,
): Promise<'released' | 'requeued' | null> {
  if (isReleasedWithoutCompletion(item, task)) {
    await releaseThemeSlot(prisma, themeId, taskId, 'released');
    logCycleEvent('theme.slot_released_for_ci', {
      theme: themeId,
      task: taskId,
      phase: item?.currentPhase ?? undefined,
      cause: item?.currentPhase === CI_WAIT_PHASE ? 'ci_wait' : (item?.currentPhase ?? undefined),
      msg: 'slot released while the PR waits — the merge watcher completes the task',
    });
    return 'released';
  }
  const mark = getPreemptMark(taskId);
  const stoppedForRepair =
    mark?.state === 'forced' &&
    (item?.status === 'failed' || item?.status === 'cancelled') &&
    !!task &&
    (task.status === 'in-progress' || task.status === 'todo');
  if (!stoppedForRepair) return null;
  try {
    await WorkflowQueueService.getInstance().enqueue({ taskId, themeId, priority: 50 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('already in the queue')) {
      log.warn({ err, taskId }, '[ci-wait] requeue of a preempted task failed');
      return null;
    }
  }
  // A later real failure of this run must block as usual — only this one was ours.
  updatePreemptState(taskId, 'parked');
  await retrackThemeSlot(prisma, themeId, taskId);
  logCycleEvent('task.preempted_for_ci_repair', {
    theme: themeId,
    task: taskId,
    via: 'ceiling',
    requeued: true,
    repairTask: mark?.repairTaskId,
    msg: 'stopped for a CI repair — requeued instead of blocked',
  });
  return 'requeued';
}

/**
 * Release a task the operator parked (autoRunExcluded / workflowDisabled /
 * halted) instead of resuming it. Moved from auto-run-resolve-outcome.
 *
 * Measured 2026-10-13: setting autoRunExcluded on #1214 was followed within
 * seconds by a fresh queue item and a $8.86 execution, so the resume branch
 * must honour the hold the selection side already honours.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @param taskId - Task about to be resumed / 再開しようとしているタスク
 * @returns true when the task was released (caller selects the next one). / 解放したら true
 */
export async function releaseIfHeldOut(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
): Promise<boolean> {
  const hold = await readAutoRunHold(prisma, taskId);
  if (!hold.held) return false;
  log.warn(
    `[ThemeAutoRunScheduler] Task ${taskId} is held out of auto-run (${hold.reason}) — not resuming it (theme ${themeId})`,
  );
  logCycleEvent('task.skipped', {
    theme: themeId,
    task: taskId,
    cause: `held_${hold.reason}`,
    msg: 'task is held out of auto-run — released so the theme can move on',
  });
  await releaseThemeSlot(prisma, themeId, taskId, 'released');
  return true;
}

/**
 * Whether a task is waiting for CI: open, verify_done, no active queue item,
 * and its latest terminal item was released as `awaiting_ci`. Any read
 * failure answers false (the caller keeps its normal behaviour).
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Task to check / 対象タスク
 * @returns true when the task waits for CI. / CI 待ちなら true
 */
export async function isTaskAwaitingCi(prisma: PrismaClient, taskId: number): Promise<boolean> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { status: true, workflowStatus: true },
    });
    if (task?.status !== 'in-progress' || task.workflowStatus !== 'verify_done') return false;
    const items = await prisma.workflowQueueItem.findMany({
      where: { taskId },
      orderBy: { queuedAt: 'desc' },
      take: 1,
      select: { status: true, currentPhase: true },
    });
    const latest = items[0];
    return latest?.status === 'completed' && latest.currentPhase === CI_WAIT_PHASE;
  } catch {
    return false;
  }
}
