/**
 * workflow-reconciler-zombie
 *
 * Finalizes agent sessions that stopped making progress (zombies), so auto-run
 * never waits forever on a dead session. Split out of workflow-reconciler.ts
 * (file-size limit); does not requeue tasks (workflow-reconciler-requeue).
 */
import { prisma } from '../../config/database';
import { ACTIVE_EXEC } from './workflow-reconciler-requeue';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';

/**
 * A session active with NO activity for this long cannot be a legitimate phase:
 * it exceeds the WorkflowRunner phase timeout (30m) + margin, so it is abandoned.
 * Kept above the phase timeout deliberately to avoid finalizing a live long run.
 */
export const STALE_SESSION_MS = 45 * 60 * 1000;

/**
 * Pure decision: should an active session be finalized as abandoned?
 * Stale beyond the threshold AND not legitimately waiting on the user.
 *
 * @param args.lastActivityAtMs - Session lastActivityAt (ms). / 最終活動時刻
 * @param args.lastLogAtMs - Latest log line of its latest execution (ms), if any. / 最新実行の最後のログ時刻
 * @param args.nowMs - Current time (ms). / 現在時刻
 * @param args.latestExecStatus - Latest execution status, if any. / 最新実行status
 * @param args.taskWorkflowStatus - Owning task's workflowStatus. / タスクのworkflowStatus
 * @param args.staleMs - Staleness threshold. / 陳腐化閾値
 * @returns true when safe to finalize. / 終端化してよいか
 */
export function shouldFinalizeSession(args: {
  lastActivityAtMs: number;
  lastLogAtMs?: number | null;
  nowMs: number;
  latestExecStatus?: string | null;
  taskWorkflowStatus?: string | null;
  staleMs?: number;
}): boolean {
  // NOTE: The execution log counts as activity (2026-11-29). Codex runs leave
  // AgentSession.lastActivityAt at their start until they end, so a live Codex
  // run longer than 45 minutes was abandoned while still writing logs.
  const lastSeen = Math.max(args.lastActivityAtMs, args.lastLogAtMs ?? 0);
  const stale = args.nowMs - lastSeen >= (args.staleMs ?? STALE_SESSION_MS);
  if (!stale) return false;
  if (args.latestExecStatus === 'waiting_for_input') return false; // awaiting user answer
  if (args.taskWorkflowStatus === 'awaiting_question') return false; // awaiting clarification
  return true;
}

/** The delegates abandonZombieSession writes through (structural, for tests). */
export interface ZombieAbandonDb {
  agentSession: { update(args: unknown): Promise<unknown> };
  agentExecution: { updateMany(args: unknown): Promise<unknown> };
  workflowQueueItem: { updateMany(args: unknown): Promise<unknown> };
}

/**
 * Finalize one abandoned session: the session, its running executions and the
 * task's running queue item.
 *
 * @param db - Prisma delegates / Prisma の委譲先
 * @param target.sessionId - Session to finalize / 終端化するセッション
 * @param target.taskId - Owning task, if known / タスクID
 */
export async function abandonZombieSession(
  db: ZombieAbandonDb,
  target: { sessionId: number; taskId: number | undefined },
): Promise<void> {
  await db.agentSession
    .update({
      where: { id: target.sessionId },
      data: {
        status: 'cancelled',
        errorMessage: 'Reconciler: abandoned active session (>45m idle)',
      },
    })
    .catch(() => {});
  await db.agentExecution
    .updateMany({
      where: { sessionId: target.sessionId, status: { in: ACTIVE_EXEC } },
      data: { status: 'failed', completedAt: new Date(), errorMessage: 'Reconciler: abandoned' },
    })
    .catch(() => {});
  if (target.taskId == null) return;
  // NOTE: Without this the item stayed 'running', the runner treated the task as
  // busy and never dispatched it again (auto-run sat at 「次に着手」, 2026-11-29).
  // `failed`, not `cancelled`: cancelled means a stop. The scheduler re-enqueues
  // a task that has no live queue item.
  await db.workflowQueueItem
    .updateMany({
      where: { taskId: target.taskId, status: 'running' },
      data: { status: 'failed', errorMessage: 'reconciler_abandoned', completedAt: new Date() },
    })
    .catch(() => {});
}

async function latestLogAt(executionId: number | undefined): Promise<number | null> {
  if (executionId == null) return null;
  const row = await prisma.agentExecutionLog
    .findFirst({
      where: { executionId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    })
    .catch(() => null);
  return row?.createdAt ? row.createdAt.getTime() : null;
}

/**
 * Finalize abandoned active sessions (and their stuck executions and queue items).
 *
 * @param nowMs - Current time (ms) / 現在時刻
 * @returns How many sessions were finalized / 終端化したセッション数
 */
export async function healZombieSessions(nowMs: number): Promise<number> {
  const cutoff = new Date(nowMs - STALE_SESSION_MS);
  const sessions = await prisma.agentSession
    .findMany({
      // Heal BOTH 'active' AND 'running' zombies. verification-retry sets a
      // session to status:'running'; if that run then crashes/is interrupted, the
      // session stays 'running' forever — the reconciler used to only finalize
      // 'active', so a 'running' zombie blocked auto-run permanently (it waits on
      // the dead session and never advances; e.g. task 253 stuck at plan_approved
      // with a running session but no live agent process).
      where: { status: { in: ['active', 'running'] }, lastActivityAt: { lt: cutoff } },
      select: {
        id: true,
        lastActivityAt: true,
        config: { select: { taskId: true } },
        agentExecutions: {
          where: NOT_REVIEW_COST_ROW,
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { id: true, status: true },
        },
      },
    })
    .catch(() => []);

  let healed = 0;
  for (const s of sessions) {
    const taskId = s.config?.taskId;
    const task = taskId
      ? await prisma.task
          .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
          .catch(() => null)
      : null;
    const latest = s.agentExecutions[0];
    if (
      !shouldFinalizeSession({
        lastActivityAtMs: s.lastActivityAt.getTime(),
        lastLogAtMs: await latestLogAt(latest?.id),
        nowMs,
        latestExecStatus: latest?.status,
        taskWorkflowStatus: task?.workflowStatus,
      })
    ) {
      continue;
    }
    await abandonZombieSession(prisma as unknown as ZombieAbandonDb, {
      sessionId: s.id,
      taskId: taskId ?? undefined,
    });
    healed++;
  }
  return healed;
}
