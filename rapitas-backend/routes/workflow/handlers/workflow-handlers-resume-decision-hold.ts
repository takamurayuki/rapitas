/**
 * Workflow Handlers / Resume decision hold
 *
 * After a person answers a question (task 1537): reconcile the decision inbox
 * first, so an exclusion the inbox owns is put back, and only then let the
 * caller re-dispatch — unless the task still waits on another decision or a
 * person excluded it. Reads the app's `config` client, so a test that fakes
 * `config` never reaches a real database through here.
 */
import { createLogger, prisma } from '../../../config';
import { syncDecisionInbox } from '../../../services/supervision/decision-inbox-service';
import {
  createPrismaExclusionStore,
  createPrismaInboxStore,
} from '../../../services/supervision/decision-inbox-prisma-store';
import { findPendingDecisionKinds } from '../../../services/supervision/decision-inbox-task-check';
import { ghPrStateFetcher } from '../../../services/supervision/decision-inbox-service';

const log = createLogger('routes:workflow:resume-decision-hold');

/**
 * Reconcile the inbox after a decision. Never throws: the periodic sync
 * retries anything this pass could not finish.
 *
 * @param taskId - Task that was just decided / 判断されたタスク
 * @param reason - What happened, for the log / 契機
 */
export async function reconcileDecisionsAfterAnswer(taskId: number, reason: string): Promise<void> {
  try {
    await syncDecisionInbox({
      inbox: createPrismaInboxStore(prisma),
      exclusions: createPrismaExclusionStore(prisma),
      fetchState: ghPrStateFetcher,
    });
  } catch (err) {
    log.warn(
      { err, taskId, reason },
      'decision inbox reconcile failed — the periodic sync retries',
    );
  }
}

/**
 * Whether the automatic re-dispatch after an answer must wait: another
 * decision is still pending, or (for the auto-run path) the task is excluded.
 * Reconciles first, so the inbox's own exclusion — released by this very
 * answer — is not mistaken for a person's. A failed check holds: the person
 * can still start the task by hand.
 *
 * @param taskId - Task about to be re-dispatched / 再投入するタスク
 * @param checkExclusion - Also hold on `autoRunExcluded` (auto-run path) / 除外も確認するか
 * @returns True when the re-dispatch must not happen now / 保留すべきならtrue
 */
export async function redispatchHeldByDecision(
  taskId: number,
  checkExclusion: boolean,
): Promise<boolean> {
  await reconcileDecisionsAfterAnswer(taskId, 'redispatch');
  try {
    if (checkExclusion) {
      const task = await prisma.task.findUnique({
        where: { id: taskId },
        select: { autoRunExcluded: true },
      });
      if (task?.autoRunExcluded) {
        log.info({ taskId }, 'answer re-dispatch held — the task is excluded from auto-run');
        return true;
      }
    }
    const kinds = await findPendingDecisionKinds(taskId, {
      db: prisma,
      fetchState: ghPrStateFetcher,
    });
    if (kinds.length > 0) {
      log.info({ taskId, kinds }, 'answer re-dispatch held — another decision is still pending');
      return true;
    }
    return false;
  } catch (err) {
    log.warn({ err, taskId }, 'decision check failed — answer re-dispatch held');
    return true;
  }
}
