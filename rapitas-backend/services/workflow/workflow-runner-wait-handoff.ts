/**
 * workflow-runner-wait-handoff
 *
 * Lets a runner that only waits for a `verify_done` task's completion move its own item to the
 * CI-wait phase, so the scheduler can release the theme's slot (task 1766: after a restart the
 * re-claimed item had no advance to hand it over). Not responsible for items no runner holds —
 * see auto-run/awaiting-ci-orphan-item.ts.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { CI_WAIT_PHASE } from './awaiting-ci';
import { isTaskAwaitingCi } from './awaiting-ci-lookup';
import { handOffAfterAdvance, hasTransactions } from './workflow-runner-item-claim';
import type { ItemClaim } from './workflow-runner.types';

const log = createLogger('workflow-runner');

/**
 * Hand the waiting runner's item to the CI-wait phase when its task is parked for CI. Only the
 * phase changes: the runner stays the owner and keeps waiting. Never throws.
 *
 * @param taskId - Task being waited on. / 完了待ち中のタスクID
 * @param claim - The runner's claim on its item. / 実行役の取得
 */
export async function handOverWaitingItem(taskId: number, claim: ItemClaim): Promise<void> {
  try {
    if (!hasTransactions()) return;
    const item = await prisma.workflowQueueItem.findUnique({
      where: { id: claim.itemId },
      select: { status: true, currentPhase: true },
    });
    if (item?.status !== 'running' || item.currentPhase === CI_WAIT_PHASE) return;
    // NOTE: Read first so a wait that is not a CI wait writes nothing — handOffAfterAdvance
    // touches `Task.updatedAt`, and this runs on every 2s poll.
    if (!(await isTaskAwaitingCi(taskId))) return;
    // Re-checks ownership and the CI wait inside one transaction.
    await handOffAfterAdvance(claim, taskId);
  } catch (err) {
    log.debug(
      { err, taskId, itemId: claim.itemId },
      'CI待ち項目の引き渡しを次の周回に持ち越します',
    );
  }
}
