/**
 * awaiting-ci-orphan-item
 *
 * Moves a CI-waiting task's `running` item to the CI-wait phase when nobody owns it (task 1766),
 * so a later scheduler tick can release it. Every condition must be positively confirmed;
 * anything unreadable keeps the slot. Not responsible for completing the item or releasing the
 * slot — see auto-run-release-awaiting-ci.ts.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';

const log = createLogger('theme-auto-run-scheduler');

/**
 * How long a `running` item is presumed owned after it was taken. Covers the gap between a dequeue
 * and the runner's registration (and a direct slot before its advance registers).
 */
export const ORPHAN_ITEM_GRACE_MS = 5 * 60_000;

/**
 * Park the task's items for CI when no runner, advance, completion pipeline or live execution
 * holds them. Never throws. The caller has already established that the task waits for CI, and
 * the write itself re-checks that and the item's `startedAt` in one transaction.
 *
 * @param prisma - Prisma client. / Prismaクライアント
 * @param taskId - The CI-waiting task. / CI待ちのタスクID
 */
export async function parkOrphanedItems(prisma: PrismaClient, taskId: number): Promise<void> {
  try {
    const open = await prisma.workflowQueueItem.findMany({
      where: { taskId, status: { in: ['queued', 'running', 'waiting_approval'] } },
      select: { id: true, status: true, startedAt: true },
    });
    // A queued repair or a pending approval means the task is not just waiting.
    const takenBefore = Date.now() - ORPHAN_ITEM_GRACE_MS;
    const stale = open.every(
      (i) => i.status === 'running' && !!i.startedAt && i.startedAt.getTime() <= takenBefore,
    );
    if (open.length === 0 || !stale) return;

    // Lazy: the runner and the ledger are heavy, and only this rare branch needs them.
    const { WorkflowRunner } = await import('../workflow-runner');
    if (WorkflowRunner.getInstance().getActiveTaskIds().includes(taskId)) return;
    // A direct advance never appears in the runner's registry, only in the ledger.
    const { getLedgerTaskIds } =
      await import('../../scheduling/auto-restart-merged-code/execution-ledger');
    if (getLedgerTaskIds().includes(taskId)) return;
    const { hasVerifyCompletionInFlight } = await import('../verify-completion-inflight');
    if (hasVerifyCompletionInFlight(taskId)) return;

    // NOTE: Queried here instead of hasLiveExecution, which answers "none" on a read error.
    const { HANG_BACKSTOP_HEARTBEAT_MS } = await import('./auto-run-liveness');
    const live = await prisma.agentExecution.findFirst({
      where: {
        status: 'running',
        heartbeatAt: { gte: new Date(Date.now() - HANG_BACKSTOP_HEARTBEAT_MS) },
        session: { config: { taskId } },
      },
      select: { id: true },
    });
    if (live) return;

    const { handOffAfterAdvance } = await import('../workflow-runner-item-claim');
    for (const item of open) {
      await handOffAfterAdvance({ itemId: item.id, claimedAt: item.startedAt }, taskId);
    }
  } catch (err) {
    log.warn({ err, taskId }, 'CI待ち項目の持ち主を確認できないため枠を保持します');
  }
}
