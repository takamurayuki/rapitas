/**
 * workflow-reconciler-requeue
 *
 * Recovery heals that put a stranded task back on the auto-run path: orphaned
 * in-progress tasks, bounded blocked-task retries, and undispatchable
 * status/workflowStatus desyncs. Called only from the workflow-reconciler's
 * periodic pass — NOT responsible for scheduling or detection cadence.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { isPublishWaitParked } from './github-outage/publish-wait-records';
import { recordTransition } from './transition-recorder';
import { writeBlockedTaskWithReason } from './blocked-task-write';
import { isBlockedTaskConflict } from './blocked-write-support';
import { MAX_ORPHAN_REQUEUE_AGE_MS, ORPHAN_REQUEUE_EXHAUSTED_CAUSE } from './blocked-task-policy';
import { isAwaitingRequiredMerge } from './verify-settle-artifact-recovery';
import { readTaskAwaitingCi } from './awaiting-ci-lookup';
import { hasLiveExecution } from './workflow-reconciler-undispatchable';
import { holdInterruptedPublication } from './reconciler/interrupted-publication';

export { ACTIVE_EXEC, healUndispatchableTodo } from './workflow-reconciler-undispatchable';
export { requeueBlockedTasks } from './reconciler/requeue-blocked-tasks';

const log = createLogger('workflow-reconciler');

/** An in-progress task idle this long with no live execution is surfaced. */
export const STALE_TASK_MS = 45 * 60 * 1000;

/** Re-queue an orphan at most this many times before leaving it for notification. */
const MAX_ORPHAN_REQUEUE = 2;
/**
 * Orphan recovery: re-queue a genuinely-stuck in-progress task (no live agent,
 * stale, non-terminal workflowStatus) back to 'todo' so auto-run reruns it.
 * Guards: skips completed (healed elsewhere) and awaiting_question (paused),
 * skips ANCIENT orphans (likely abandoned), and caps re-queues so an orphan that
 * keeps dying isn't requeued forever — after the cap, flagOrphanTasks notifies.
 *
 * @param nowMs - Current time (ms). / 現在時刻
 * @returns Number of tasks re-queued. / 再キュー数
 */
export async function requeueOrphanTasks(
  nowMs: number,
  excludedTaskIds: ReadonlySet<number> = new Set(),
): Promise<number> {
  const staleBefore = new Date(nowMs - STALE_TASK_MS);
  const notOlderThan = new Date(nowMs - MAX_ORPHAN_REQUEUE_AGE_MS);
  const tasks = await prisma.task
    .findMany({
      where: {
        status: 'in-progress',
        parentId: null,
        // halt (iteration budget) leaves status untouched; never re-queue a halted task.
        haltReason: null,
        updatedAt: { lt: staleBefore, gt: notOlderThan },
      },
      select: { id: true, title: true, workflowStatus: true },
    })
    .catch(() => [] as { id: number; title: string; workflowStatus: string | null }[]);

  let requeued = 0;
  for (const t of tasks) {
    // Do not bypass a failed repair receipt check through generic recovery.
    if (excludedTaskIds.has(t.id)) continue;
    if (t.workflowStatus === 'completed' || t.workflowStatus === 'awaiting_question') continue;
    // A task parked at verify_done/in-progress can be legitimately AWAITING the
    // AutoMergeWatcher's confirmation (task 895), not orphaned — its PENDING_TIMEOUT_MS
    // (90 min) is longer than STALE_TASK_MS (45 min), so this scan would otherwise
    // reset it to 'todo' mid-wait and dispatch a duplicate execution while the
    // original PR is still pending CI/merge. Fail-closed: an unreadable policy
    // must not be read as "not awaiting a merge".
    // Task 1571: the shared CI-wait predicate comes first (it needs neither policy nor PR row);
    // the policy check stays because it also covers waits whose latest cause moved on.
    if (
      t.workflowStatus === 'verify_done' &&
      ((await readTaskAwaitingCi(t.id, prisma).catch(() => true)) ||
        (await isAwaitingRequiredMerge(t.id).catch(() => true)))
    ) {
      continue;
    }
    // Task 1732: a publication wait is owned by the outage resume loop, not orphaned.
    if (await isPublishWaitParked(prisma, t.id)) continue;
    if (await hasLiveExecution(t.id)) continue;
    // A committed repair may just have been delivered by the preceding heal pass.
    if (
      await prisma.workflowQueueItem.findFirst({
        where: {
          taskId: t.id,
          status: { in: ['queued', 'running', 'waiting_approval'] },
        },
        select: { id: true },
      })
    )
      continue;
    // 'todo' × verify_done is undispatchable for 24 h and then redoes the whole task.
    if (await holdInterruptedPublication(t)) {
      requeued++;
      continue;
    }

    const attempts = await prisma.workflowTransition.count({
      where: { taskId: t.id, cause: 'reconciler_requeue' },
    });
    if (attempts >= MAX_ORPHAN_REQUEUE) {
      // Requeue budget exhausted (task 977): leaving this as `continue` strands
      // the task in 'in-progress' forever — no other heal path picks it up
      // (not blocked, so requeueBlockedTasks never sees it), and
      // detectStagnation re-flags it every watch cycle indefinitely. Move it
      // to 'blocked' so it joins the existing blocked-task retry/escalation
      // pipeline instead. workflowStatus is intentionally left unchanged —
      // requeueBlockedTasks' own reset (blocked_auto_retry) is what resets it
      // to 'draft', preserving that existing artifact-reuse behavior.
      try {
        await writeBlockedTaskWithReason(prisma, {
          taskId: t.id,
          cause: ORPHAN_REQUEUE_EXHAUSTED_CAUSE,
          reason: 'orphan_requeue_attempts_exhausted',
          actor: 'system',
          source: 'workflow-reconciler-requeue',
          rowStatus: { fromStatus: t.workflowStatus, toStatus: t.workflowStatus ?? 'draft' },
          metadata: { attempts },
        });
        log.info(
          { taskId: t.id, attempts, wf: t.workflowStatus },
          '[reconciler] Orphan requeue budget exhausted -> blocked (joins blocked-task retry/escalation pipeline)',
        );
      } catch (err) {
        // A task that changed since it was read is left for the next pass; the rest still heal.
        if (!isBlockedTaskConflict(err)) throw err;
      }
      continue;
    }

    await prisma.task.update({
      where: { id: t.id },
      data: { status: 'todo', updatedAt: new Date() },
    });
    await recordTransition({
      taskId: t.id,
      fromStatus: t.workflowStatus,
      toStatus: t.workflowStatus ?? 'draft',
      actor: 'system',
      cause: 'reconciler_requeue',
      metadata: { reason: 'orphan_in_progress_no_execution', attempt: attempts + 1 },
    }).catch(() => {});
    requeued++;
    log.info(
      { taskId: t.id, attempt: attempts + 1, wf: t.workflowStatus },
      '[reconciler] Re-queued orphaned in-progress task -> todo',
    );
  }
  return requeued;
}
