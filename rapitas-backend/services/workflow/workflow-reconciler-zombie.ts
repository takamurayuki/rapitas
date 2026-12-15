/**
 * workflow-reconciler-zombie
 *
 * Finalizes agent sessions that stopped making progress (zombies), so auto-run
 * never waits forever on a dead session. The task's queue item is released only
 * when no other session of that task is still working. Split out of
 * workflow-reconciler.ts (file-size limit); does not requeue tasks
 * (workflow-reconciler-requeue).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { ACTIVE_EXEC } from './workflow-reconciler-requeue';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';

/**
 * A session active with NO activity for this long cannot be a legitimate phase:
 * it exceeds the WorkflowRunner phase timeout (30m) + margin, so it is abandoned.
 * Kept above the phase timeout deliberately to avoid finalizing a live long run.
 */
export const STALE_SESSION_MS = 45 * 60 * 1000;

/** Peer statuses that can own the queue item; waiting_for_input is deliberately excluded. */
const LIVE_PEER_EXEC = ['running', 'pending'];

const log = createLogger('workflow-reconciler');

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

/** The delegates abandonZombieSession reads and writes through (structural, for tests). */
export interface ZombieAbandonDb {
  agentSession: { update(args: unknown): Promise<unknown> };
  agentExecution: {
    findMany(args: unknown): Promise<unknown>;
    updateMany(args: unknown): Promise<unknown>;
  };
  workflowQueueItem: { updateMany(args: unknown): Promise<unknown> };
}

/** The timestamps of a peer execution that count as a sign of life. */
interface PeerActivity {
  createdAt: Date;
  heartbeatAt: Date | null;
  session: { lastActivityAt: Date };
  executionLogs: { createdAt: Date }[];
}

/**
 * Does another session of the task have a running or pending execution that
 * showed activity within STALE_SESSION_MS? Throws when the lookup fails.
 */
async function hasLivePeerExecution(
  db: ZombieAbandonDb,
  target: { sessionId: number; taskId: number; nowMs: number },
): Promise<boolean> {
  const peers = (await db.agentExecution.findMany({
    where: {
      ...NOT_REVIEW_COST_ROW,
      status: { in: LIVE_PEER_EXEC },
      sessionId: { not: target.sessionId },
      session: { config: { taskId: target.taskId } },
    },
    select: {
      createdAt: true,
      heartbeatAt: true,
      session: { select: { lastActivityAt: true } },
      executionLogs: { orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } },
    },
  })) as PeerActivity[];

  // NOTE: No single record is enough: Codex leaves the session time at its start
  // and API runs write no heartbeat, so the newest of all four decides.
  return peers.some((peer) => {
    const lastSeen = Math.max(
      peer.session.lastActivityAt.getTime(),
      peer.executionLogs[0]?.createdAt.getTime() ?? 0,
      peer.heartbeatAt?.getTime() ?? 0,
      peer.createdAt.getTime(),
    );
    return target.nowMs - lastSeen < STALE_SESSION_MS;
  });
}

/**
 * Finalize one abandoned session: the session, its running executions and, when
 * no other session of the task is alive, the task's running queue item.
 *
 * NOTE: The queue item records no owner, so liveness is read from execution rows.
 * Without that check, a session left over from before a restart failed the item a
 * newer run was using (2026-12-04, task 1746). A dispatch that has taken the item
 * but not yet created its execution row is still unprotected.
 *
 * @param db - Prisma delegates / Prisma の委譲先
 * @param target.sessionId - Session to finalize / 終端化するセッション
 * @param target.taskId - Owning task, if known / タスクID
 * @param target.nowMs - Current time (ms) / 現在時刻
 * @returns false when the peer lookup or queue release failed (retried next pass) / 見送ったら false
 */
export async function abandonZombieSession(
  db: ZombieAbandonDb,
  target: { sessionId: number; taskId: number | undefined; nowMs: number },
): Promise<boolean> {
  const { sessionId, taskId, nowMs } = target;
  if (taskId != null) {
    try {
      if (await hasLivePeerExecution(db, { sessionId, taskId, nowMs })) {
        log.info({ sessionId, taskId }, 'Queue item kept: another session of the task is alive');
      } else {
        // NOTE: Without this the item stayed 'running', the runner treated the task as
        // busy and never dispatched it again (auto-run sat at 「次に着手」, 2026-11-29).
        // `failed`, not `cancelled`: cancelled means a stop. The scheduler re-enqueues
        // a task that has no live queue item. Written right after the lookup (keeps the
        // race window short) and before the session, so a crash here is re-evaluated.
        await db.workflowQueueItem.updateMany({
          where: { taskId, status: 'running' },
          data: { status: 'failed', errorMessage: 'reconciler_abandoned', completedAt: new Date() },
        });
      }
    } catch (err) {
      // Write nothing more: closing the session would stop it being re-evaluated.
      log.warn(
        { err, sessionId, taskId },
        'Peer lookup or queue release failed; zombie cleanup deferred to the next pass',
      );
      return false;
    }
  }

  await db.agentSession
    .update({
      where: { id: sessionId },
      data: {
        status: 'cancelled',
        errorMessage: 'Reconciler: abandoned active session (>45m idle)',
      },
    })
    .catch(() => {});
  await db.agentExecution
    .updateMany({
      where: { sessionId, status: { in: ACTIVE_EXEC } },
      data: { status: 'failed', completedAt: new Date(), errorMessage: 'Reconciler: abandoned' },
    })
    .catch(() => {});
  return true;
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
    const abandoned = await abandonZombieSession(prisma as unknown as ZombieAbandonDb, {
      sessionId: s.id,
      taskId: taskId ?? undefined,
      nowMs,
    });
    if (abandoned) healed++;
  }
  return healed;
}
