/**
 * queue-dequeue-candidate-decision
 *
 * The human-decision check of the queue claim (task 1537). A task selected
 * for auto-run can come to wait on a person before its queue item is
 * claimed — a gated question, a protected-path PR, a cost halt, or a person
 * excluding it. The claim re-reads that state, so the task never starts
 * running on a selection made before the decision appeared, even when the
 * inbox's periodic sync has not set `autoRunExcluded` yet.
 *
 * Not responsible for the scheduler's selection or the slot count (#1595).
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { ghPrStateFetcher } from '../supervision/decision-inbox-service';
import { findPendingDecisionKinds } from '../supervision/decision-inbox-task-check';

const log = createLogger('workflow-queue:decision');

/** What the claim saw before its transaction. */
export interface ClaimDecision {
  blocked: boolean;
  reason: 'auto_run_excluded' | 'awaiting_human_decision' | 'decision_check_failed' | null;
  /** Task.updatedAt at the check; the transaction refuses the claim if it moved. */
  updatedAt: number | null;
}

/** The Task delegate the in-transaction re-check reads. */
interface TaskReader {
  task: {
    findUnique(args: {
      where: { id: number };
      select: { autoRunExcluded: true; updatedAt: true };
    }): Promise<{ autoRunExcluded: boolean; updatedAt: Date } | null>;
  };
}

/**
 * Check, outside the claim transaction, whether the task waits on a person.
 * GitHub is read here, never inside the transaction. A failed check blocks:
 * "could not tell" must not start the task.
 *
 * @param taskId - Candidate task / 候補タスク
 * @returns Whether the claim must be refused, and the snapshot to re-check / 判定とスナップショット
 */
export async function readClaimDecision(taskId: number): Promise<ClaimDecision> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { autoRunExcluded: true, updatedAt: true },
    });
    const updatedAt = task?.updatedAt ? task.updatedAt.getTime() : null;
    if (task?.autoRunExcluded) return { blocked: true, reason: 'auto_run_excluded', updatedAt };
    const kinds = await findPendingDecisionKinds(taskId, {
      db: prisma,
      fetchState: ghPrStateFetcher,
    });
    if (kinds.length > 0) {
      log.info({ taskId, kinds }, 'claim refused — the task waits on a person');
      return { blocked: true, reason: 'awaiting_human_decision', updatedAt };
    }
    return { blocked: false, reason: null, updatedAt };
  } catch (err) {
    log.warn({ err, taskId }, 'decision check failed — claim refused until the next pass');
    return { blocked: true, reason: 'decision_check_failed', updatedAt: null };
  }
}

/**
 * Re-check inside the claim transaction: still not excluded, and the task row
 * unchanged since {@link readClaimDecision} (an answer, a new question or a
 * halt in between means the earlier verdict is stale).
 *
 * @param tx - Transaction client / トランザクションクライアント
 * @param taskId - Candidate task / 候補タスク
 * @param decision - The earlier check / 事前判定
 * @returns True when the claim may proceed / 取得してよければtrue
 */
export async function claimStillAllowed(
  tx: TaskReader,
  taskId: number,
  decision: ClaimDecision,
): Promise<boolean> {
  if (decision.blocked) return false;
  const row = await tx.task.findUnique({
    where: { id: taskId },
    select: { autoRunExcluded: true, updatedAt: true },
  });
  if (!row || row.autoRunExcluded) return false;
  return row.updatedAt.getTime() === decision.updatedAt;
}
