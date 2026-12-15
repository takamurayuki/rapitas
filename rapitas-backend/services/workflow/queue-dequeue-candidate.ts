/**
 * queue-dequeue-candidate
 *
 * Per-candidate dispatch evaluation for WorkflowQueueService.dequeue():
 * dependency completion, the confirmed-vanished-task guard, the terminal-task
 * guard, sibling-subtask serialization, and the transactional acquire.
 * Extracted from workflow-queue.ts (file-size split); the candidate loop in
 * workflow-queue.ts calls this once per candidate and moves to the next one
 * when it returns null.
 */
import type { Prisma, WorkflowQueueItem } from '../../generated/prisma-postgres';
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { resolveTaskWorkflowState, taskRowConfirmedAbsent } from '../task/task-resolver';
import { isTaskTerminalForQueue } from './queue-terminal-task-guard';
import { mapToQueueItem } from './queue-item-mapper';
import { taskVanishedMessage } from './queue-vanished-task-policy';
import type { QueueItem, WorkflowQueueItemRow } from './workflow-queue.types';
import { readClaimDecision } from './queue-dequeue-candidate-decision';
import { logCycleEvent } from '../observability';
import { isDispatchHeldByRestartWait } from '../scheduling/auto-restart-merged-code/boundary/restart-hold-state';
import {
  acquireDequeueCandidate,
  mayNeedCiRepairReservation,
  noteDequeueSkipIfOverlapHeld,
} from './queue-dequeue-acquire';
import { isAwaitingThemeSlot } from './auto-run/parallel/slot/theme-slot-policy';
import { isIdleDependencyWait } from './auto-run/parallel/slot/dependency-wait';
import { isParkedResult } from './auto-run/parallel/parked-mark';

const log = createLogger('workflow-queue');

/**
 * Evaluate one dequeue candidate: dependency check, vanished/terminal-task
 * guards, sibling-subtask serialization, and (if all pass) the transactional
 * acquire that promotes it to 'running'.
 *
 * @param candidate - Candidate queue item row. / 候補キュー項目行
 * @param maxConcurrency - Current concurrency limit for the re-check inside
 *   the transaction. / トランザクション内再チェック用の同時実行上限
 * @returns The acquired QueueItem, or null when this candidate cannot be
 *   dispatched (caller should try the next candidate). / 取得できなければ null
 */
export async function tryDequeueCandidate(
  candidate: WorkflowQueueItemRow & Partial<Pick<WorkflowQueueItem, 'themeId' | 'result'>>,
  maxConcurrency: number,
): Promise<QueueItem | null> {
  // A restart wait is draining the running work so merged code can activate; nothing new may start.
  if (isDispatchHeldByRestartWait()) return null;
  // Task 1600: a parked item gave its theme slot back; it waits queued until selection unparks it.
  if (isParkedResult((candidate as { result?: string | null }).result)) return null;
  const deps = JSON.parse(candidate.dependencies || '[]') as number[];

  // Check if all dependency tasks are completed (or cancelled)
  if (deps.length > 0) {
    const incompleteDeps = await prisma.workflowQueueItem.count({
      where: {
        taskId: { in: deps },
        orchestraSessionId: candidate.orchestraSessionId,
        status: { notIn: ['completed', 'cancelled'] },
      },
    });
    if (incompleteDeps > 0) {
      noteDequeueSkipIfOverlapHeld(candidate.taskId, 'dependency_incomplete');
      return null;
    }
  }

  const candidateTask = await resolveTaskWorkflowState(candidate.taskId);

  // Confirmed-vanished-task guard: the task row was CONFIRMED absent (not a
  // transient lookup failure — see taskRowConfirmedAbsent) between enqueue and
  // dequeue. Dispatching would only fail with "Task not found" after burning a
  // retry and writing a meaningless task.blocked (task 651: task 648).
  // Cancel here, before the costliest step (spawning a phase's agent).
  if (!candidateTask && (await taskRowConfirmedAbsent(candidate.taskId))) {
    await prisma.workflowQueueItem
      .update({
        where: { id: candidate.id },
        data: {
          status: 'cancelled',
          completedAt: new Date(),
          errorMessage: taskVanishedMessage(candidate.taskId),
        },
      })
      .catch(() => {});
    log.info(
      `[WorkflowQueue] Cancelled queue item ${candidate.id} — task ${candidate.taskId} row confirmed absent`,
    );
    return null;
  }

  // Terminal-task guard: a queue item can outlive its task (a
  // completion-era re-dispatch raced the task finishing — task 537 left
  // one 'queued' forever, pinning queueDepth at 1 and dispatching a
  // phantom implementer that failed with "no code changes"). Cancel the
  // stale item instead of dispatching a phase for finished work.
  // Requires POSITIVE terminal evidence — a null lookup can also be a
  // transient DB error and must not destroy a valid queue item.
  if (isTaskTerminalForQueue(candidateTask)) {
    await prisma.workflowQueueItem
      .update({
        where: { id: candidate.id },
        data: {
          status: 'cancelled',
          completedAt: new Date(),
          errorMessage: 'タスクは既に終端状態のため、残留キュー項目を自動キャンセルしました',
        },
      })
      .catch(() => {});
    log.info(
      `[WorkflowQueue] Cancelled stale queue item ${candidate.id} (task ${candidate.taskId} already terminal)`,
    );
    return null;
  }

  // Strict sequential execution for sibling subtasks (same parent): run
  // ONE at a time, in creation (id) order. Plan-split subtasks share the
  // parent's git worktree and often build on each other, so running them
  // concurrently risks conflicts and lower quality — hold a candidate back
  // while any sibling is active, or while an earlier-created sibling is
  // still pending. Non-subtasks (no parentId) are unaffected.
  if (candidateTask?.parentId != null) {
    const siblings = await prisma.task.findMany({
      where: { parentId: candidateTask.parentId, id: { not: candidate.taskId } },
      select: { id: true },
    });
    const siblingIds = siblings.map((s) => s.id);
    if (siblingIds.length > 0) {
      const activeSibling = await prisma.workflowQueueItem.count({
        where: {
          taskId: { in: siblingIds },
          orchestraSessionId: candidate.orchestraSessionId,
          status: { in: ['running', 'waiting_approval'] },
        },
      });
      if (activeSibling > 0) {
        noteDequeueSkipIfOverlapHeld(candidate.taskId, 'sibling_active');
        return null; // a sibling is already running
      }

      const earlierIds = siblingIds.filter((id) => id < candidate.taskId);
      if (earlierIds.length > 0) {
        const earlierPending = await prisma.workflowQueueItem.count({
          where: {
            taskId: { in: earlierIds },
            orchestraSessionId: candidate.orchestraSessionId,
            status: { in: ['queued', 'running', 'waiting_approval'] },
          },
        });
        if (earlierPending > 0) {
          noteDequeueSkipIfOverlapHeld(candidate.taskId, 'sibling_earlier_pending');
          return null; // earlier-created sibling goes first
        }
      }
    }
  }

  // Task 1785: a task waiting on a prerequisite without a slot of its own would only be refused.
  if (await isIdleDependencyWait(prisma, candidate.taskId)) {
    noteDequeueSkipIfOverlapHeld(candidate.taskId, 'dependency_incomplete');
    return null;
  }

  // Task 1574: an implementer without a theme slot would only be held again; leave it queued
  // until selection gives it one. Read outside the Serializable transaction on purpose.
  const awaitingThemeSlot = await isAwaitingThemeSlot(prisma, candidate.taskId);
  if (awaitingThemeSlot && !mayNeedCiRepairReservation(candidate)) {
    const { noteAwaitingSlot } = await import('./auto-run/parallel/slot/slot-gate');
    await noteAwaitingSlot(prisma, candidate.taskId);
    return null;
  }

  // Human-decision check (task 1537): a task that came to wait on a person —
  // or that a person excluded — after it was selected is not started. GitHub
  // is read here, outside the transaction; the item stays queued for a later pass.
  const decision = await readClaimDecision(candidate.taskId);
  if (decision.blocked) {
    logCycleEvent('task.dequeue_skipped', {
      task: candidate.taskId,
      reason: decision.reason,
      msg: 'claim refused: the task waits on a human decision or is excluded',
    });
    return null;
  }

  // Task 1877: the PR may have moved on while this repair held no slot.
  if (candidate.result?.includes('"slotReturned"')) {
    const stale = await import('./auto-run/ci-wait/ci-repair-stale-reservation');
    if (!(await stale.mayClaimReturnedRepair(prisma as never, candidate.id))) return null;
  }

  const updated = await acquireDequeueCandidate(
    candidate,
    deps,
    maxConcurrency,
    awaitingThemeSlot,
    decision,
  );
  if (!updated) return null;
  log.info(`[WorkflowQueue] Dequeued task ${candidate.taskId} (item ${candidate.id})`);
  return mapToQueueItem(updated);
}

/**
 * Whether a queued item may be offered to CI repair admission or yield resume.
 *
 * @param tx - Reservation transaction / 予約のトランザクション
 * @param item - Queue item; a parked `result` is never ready / キュー項目
 * @param parentId - Parent of the item's task / 親タスクID
 * @returns False while a wait holds the item / 待ちがあれば false
 */
export async function dependenciesReady(
  tx: Prisma.TransactionClient,
  item: Pick<WorkflowQueueItem, 'taskId' | 'dependencies' | 'orchestraSessionId'> &
    Partial<Pick<WorkflowQueueItem, 'result'>>,
  parentId: number | null,
) {
  // Task 1785: a parked or idle prerequisite wait must not stop the theme's other selections.
  if (isParkedResult(item.result) || (await isIdleDependencyWait(tx, item.taskId))) return false;
  const ids = JSON.parse(item.dependencies || '[]') as number[];
  if (ids.length > 0) {
    const incomplete = await tx.task.count({ where: { id: { in: ids }, status: { not: 'done' } } });
    if (incomplete) return false;
  }
  if (parentId == null) return true;
  const siblings = await tx.task.findMany({
    where: { parentId, id: { not: item.taskId } },
    select: { id: true },
  });
  return (
    (await tx.workflowQueueItem.count({
      where: {
        orchestraSessionId: item.orchestraSessionId,
        OR: [
          {
            taskId: { in: siblings.map((s) => s.id) },
            status: { in: ['running', 'waiting_approval'] },
          },
          {
            taskId: { in: siblings.map((s) => s.id).filter((id) => id < item.taskId) },
            status: 'queued',
          },
        ],
      },
    })) === 0
  );
}
