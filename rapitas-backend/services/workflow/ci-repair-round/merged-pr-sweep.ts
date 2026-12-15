/**
 * ci-repair-round / merged-pr-sweep
 *
 * Retries, from the auto-merge watcher's tick, the hand-over of CI-repair rounds
 * whose PR is merged but that nothing else will pick up — a failed write, a
 * stopped process (task 1863). Not responsible for the hand-over itself
 * (merged-pr) or for completing the task (auto-merge-recovery).
 */
import { createLogger } from '../../../config/logger';

const log = createLogger('workflow:ci-repair-merged-sweep');

const LOOKBACK_MS = 14 * 24 * 60 * 60_000;
/** gh API economy: at most this many rounds asked per pass. */
const MAX_PER_PASS = 10;
const COOLDOWN_MS = 5 * 60_000;

/** taskId → last asked epoch ms. In memory: a restart asks once more. */
const lastTriedAt = new Map<number, number>();

/** Test-only: forget the per-task cooldown. / テスト用に間隔の記録を消す */
export function resetMergedSweepCooldowns(): void {
  lastTriedAt.clear();
}

/** Whether an agent is, or is about to be, working on the task; throws when unreadable. */
async function isStillOwned(taskId: number): Promise<boolean> {
  const [{ prisma }, { isBusyQueueItem }, { hasLiveExecution }, cancel] = await Promise.all([
    import('../../../config/database'),
    import('./settle-judge'),
    import('../workflow-reconciler-undispatchable'),
    import('../publication-cancellation-guard'),
  ]);
  const items = await prisma.workflowQueueItem.findMany({
    where: { taskId, status: { in: ['queued', 'running', 'waiting_approval'] } },
    select: { status: true, currentPhase: true, result: true },
  });
  if (items.some((i) => i.status !== 'running' || isBusyQueueItem(i))) return true;
  if (await hasLiveExecution(taskId)) return true;
  return cancel.isLatestExecutionCancelled(taskId);
}

/**
 * Hand over every merged round nothing owns.
 *
 * @param now - Current epoch ms (injected by tests) / 現在時刻
 * @returns IDs handed over in this pass / 今回引き渡したタスクID
 */
export async function resumeMergedCiRepairHandoffs(now: number = Date.now()): Promise<number[]> {
  const [{ prisma }, round, { settleMergedCiRepair }] = await Promise.all([
    import('../../../config/database'),
    import('./round-state'),
    import('./merged-pr'),
  ]);
  const repairs = await prisma.workflowTransition.findMany({
    where: { cause: round.CI_REPAIR_CAUSE, createdAt: { gte: new Date(now - LOOKBACK_MS) } },
    select: { taskId: true },
    distinct: ['taskId'],
  });
  if (repairs.length === 0) return [];
  const tasks = await prisma.task.findMany({
    where: {
      id: { in: repairs.map((r) => r.taskId) },
      status: { in: ['todo', 'in-progress', 'in_progress'] },
      githubPrId: { not: null },
      haltReason: null,
      workflowStatus: { notIn: ['verify_done', 'awaiting_question', 'completed'] },
    },
    select: { id: true },
  });

  const handed: number[] = [];
  let asked = 0;
  for (const { id } of tasks) {
    if (asked >= MAX_PER_PASS) break;
    if (now - (lastTriedAt.get(id) ?? 0) < COOLDOWN_MS) continue;
    try {
      if (!(await round.readCiRepairRound(id))?.inRound) continue;
      if (await isStillOwned(id)) continue;
      lastTriedAt.set(id, now);
      asked++;
      if ((await settleMergedCiRepair(id)) === 'handed_off') handed.push(id);
    } catch (err) {
      log.warn({ err, taskId: id }, '[ci-repair-merged] sweep skipped a task');
    }
  }
  return handed;
}
