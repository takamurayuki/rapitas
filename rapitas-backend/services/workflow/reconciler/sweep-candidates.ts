/**
 * sweep-candidates
 *
 * Read-only lookups of the stale-running-item sweep: which items it may cancel and whether a
 * task's agent finished recently. Not responsible for cancelling anything.
 */
import { prisma } from '../../../config/database';
import { RUNNING_ITEM_STALE_MS, POST_PHASE_GRACE_MS } from '../queue-stall-policy';
import { taskExecutionFilter } from '../auto-run/task-execution-sessions';

/** One 'running' queue item considered by the sweep. */
type SweepCandidate = {
  id: number;
  taskId: number;
  themeId: number | null;
  /** Phase read with the candidate; the cancel is refused once it changed. / 取得時のフェーズ */
  currentPhase?: string;
  /** True when the task cannot legitimately be running (halted or blocked). / 実行しえないタスクの残骸 */
  unrunnable: boolean;
};

/**
 * Collect the 'running' items this sweep may cancel: the long-stale ones, plus
 * residue of a task that CANNOT legitimately be running at all.
 *
 * The second set exists because the age filter alone wedges the queue. A halted
 * or blocked task has no legitimate long phase, yet its residue held the only
 * runner slot for the full 40-minute window — measured 2026-09-27, when task
 * 1105's item kept the slot while task 1106 waited 20+ minutes, and each stop
 * attempt pushed `startedAt` forward and so postponed the release further.
 * Liveness is still consulted per item below, so a live agent is never cut.
 *
 * @param nowMs - Current time (ms). / 現在時刻
 * @returns Candidate items, de-duplicated. / 重複排除した候補
 */
export async function collectSweepCandidates(nowMs: number): Promise<SweepCandidate[]> {
  const select = { id: true, taskId: true, themeId: true, currentPhase: true } as const;
  type Row = Omit<SweepCandidate, 'unrunnable'>;
  const stale = await prisma.workflowQueueItem
    .findMany({
      where: { status: 'running', startedAt: { lt: new Date(nowMs - RUNNING_ITEM_STALE_MS) } },
      select,
    })
    .catch(() => [] as Row[]);

  const unrunnable = await prisma.task
    .findMany({
      where: { OR: [{ haltReason: { not: null } }, { status: 'blocked' }] },
      select: { id: true },
    })
    .catch(() => [] as { id: number }[]);
  const residue =
    unrunnable.length === 0
      ? []
      : await prisma.workflowQueueItem
          .findMany({
            where: { status: 'running', taskId: { in: unrunnable.map((t) => t.id) } },
            select,
          })
          .catch(() => [] as Row[]);

  const byId = new Map<number, SweepCandidate>();
  for (const item of stale) byId.set(item.id, { ...item, unrunnable: false });
  // Residue wins the merge: its cause is the more specific explanation.
  for (const item of residue) byId.set(item.id, { ...item, unrunnable: true });
  return [...byId.values()];
}

/**
 * Whether one of the task's agents finished within {@link POST_PHASE_GRACE_MS}:
 * the item is then running the agent-less epilogue (commit, push, PR), not
 * stalled. A failed lookup answers false, keeping the sweep's old behaviour.
 *
 * @param taskId - Task of the candidate item / 対象タスクID
 * @param nowMs - Current time (ms) / 現在時刻
 * @returns true when an agent of the task finished recently / 直近に終了した実行があれば true
 */
export async function finishedPhaseRecently(taskId: number, nowMs: number): Promise<boolean> {
  try {
    // NOTE: Session ids first — the relation filter scanned AgentExecution on SQLite.
    const ofTask = await taskExecutionFilter(prisma, taskId);
    if (!ofTask) return false;
    const recent = await prisma.agentExecution.findFirst({
      where: { ...ofTask, completedAt: { gte: new Date(nowMs - POST_PHASE_GRACE_MS) } },
      select: { id: true },
    });
    return recent != null;
  } catch {
    return false;
  }
}
