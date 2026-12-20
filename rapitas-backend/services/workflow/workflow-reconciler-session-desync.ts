/**
 * workflow-reconciler-session-desync
 *
 * Two reconciler heals: phantom worktree references on terminal sessions, and tasks left
 * in-progress although their workflow already completed.
 * Not responsible for scheduling the passes (workflow-reconciler.ts).
 */
import { existsSync } from 'fs';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { ACTIVE_EXEC } from './workflow-reconciler-requeue';

const log = createLogger('workflow-reconciler');

/**
 * Settle window before healing a status=in-progress / workflowStatus=completed
 * desync. Short (the workflow is already terminal) but non-zero so we never race
 * a task whose completion is still mid-write.
 */
export const COMPLETED_DESYNC_MS = 2 * 60 * 1000;
/** Only inspect worktree rows touched within this window (bound the scan). */
const PHANTOM_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** Clear worktreePath on terminal sessions whose worktree no longer exists. */
export async function clearPhantomWorktrees(nowMs: number): Promise<number> {
  const sessions = await prisma.agentSession
    .findMany({
      where: {
        worktreePath: { not: null },
        status: { notIn: ['active', 'pending'] },
        updatedAt: { gte: new Date(nowMs - PHANTOM_LOOKBACK_MS) },
      },
      select: { id: true, worktreePath: true },
    })
    .catch(() => []);

  let cleared = 0;
  for (const s of sessions) {
    if (s.worktreePath && !existsSync(s.worktreePath)) {
      await prisma.agentSession
        .update({ where: { id: s.id }, data: { worktreePath: null } })
        .catch(() => {});
      cleared++;
    }
  }
  return cleared;
}

/**
 * Heal the completion desync: a task left at status='in-progress' while its
 * workflowStatus has already reached 'completed'. This happens when an
 * execution-start path (continue / execute / respond / post-review) sets
 * status='in-progress' without syncing workflowStatus, or a re-selection
 * re-flips an already-completed task. `flagOrphanTasks` deliberately skips
 * wf=completed, so without this heal these tasks stay stuck "進行中" forever
 * with no live execution. The workflow is terminal, so finalize to 'done'.
 */
export async function healCompletedDesync(nowMs: number): Promise<number> {
  const cutoff = new Date(nowMs - COMPLETED_DESYNC_MS);
  const tasks = await prisma.task
    .findMany({
      where: { status: 'in-progress', workflowStatus: 'completed', updatedAt: { lt: cutoff } },
      select: { id: true, title: true, completedAt: true },
    })
    .catch(() => [] as { id: number; title: string; completedAt: Date | null }[]);

  let healed = 0;
  for (const t of tasks) {
    // A live agent means the completion may still be settling — leave it alone.
    const liveExec = await prisma.agentExecution
      .findFirst({
        where: { session: { config: { taskId: t.id } }, status: { in: ACTIVE_EXEC } },
        select: { id: true },
      })
      .catch(() => null);
    if (liveExec) continue;

    await prisma.task
      .update({
        where: { id: t.id },
        data: { status: 'done', completedAt: t.completedAt ?? new Date() },
      })
      .catch(() => {});
    healed++;
    log.info(
      { taskId: t.id },
      '[reconciler] Healed completion desync (in-progress + wf=completed) -> done',
    );
  }
  return healed;
}
