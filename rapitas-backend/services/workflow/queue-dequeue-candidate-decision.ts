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
 * Not responsible for the scheduler's selection or the slot count: the slot of a
 * refused item is given back by auto-run/auto-run-release-awaiting-decision.ts.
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
  /**
   * The task's decision material at the check — its row, its question file and
   * the open PR rows tied to it. The transaction refuses the claim if any moved.
   */
  fingerprint: string | null;
}

/** The delegates the decision fingerprint reads (the client or a transaction). */
interface DecisionReader {
  task: {
    findUnique(args: {
      where: { id: number };
      select: { autoRunExcluded: true; updatedAt: true; githubPrId: true };
    }): Promise<{ autoRunExcluded: boolean; updatedAt: Date; githubPrId: number | null } | null>;
  };
  workflowFile: {
    findFirst(args: {
      where: { taskId: number; fileType: 'question' };
      select: { id: true; updatedAt: true };
    }): Promise<{ id: number; updatedAt: Date } | null>;
  };
  gitHubPullRequest: {
    findMany(args: {
      where: {
        state: 'open';
        OR: Array<{ linkedTaskId: number } | { prNumber: number }>;
      };
      select: { id: true; updatedAt: true };
      orderBy: { id: 'asc' };
    }): Promise<Array<{ id: number; updatedAt: Date }>>;
  };
}

/**
 * Everything the decision verdict was read from, as one comparable string.
 * Linking a PR or replacing a question does not touch `Task.updatedAt`, so the
 * row time alone let a claim through on a stale verdict (task 1537 verify, F3).
 *
 * @returns The fingerprint, or null when the task row is gone / 判断材料の指紋
 */
async function readDecisionFingerprint(db: DecisionReader, taskId: number): Promise<string | null> {
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { autoRunExcluded: true, updatedAt: true, githubPrId: true },
  });
  if (!task) return null;
  const question = await db.workflowFile.findFirst({
    where: { taskId, fileType: 'question' },
    select: { id: true, updatedAt: true },
  });
  const prs = await db.gitHubPullRequest.findMany({
    where: {
      state: 'open',
      OR: [
        { linkedTaskId: taskId },
        ...(task.githubPrId != null ? [{ prNumber: task.githubPrId }] : []),
      ],
    },
    select: { id: true, updatedAt: true },
    orderBy: { id: 'asc' },
  });
  return JSON.stringify({
    t: [task.updatedAt.getTime(), task.autoRunExcluded, task.githubPrId],
    q: question ? [question.id, question.updatedAt.getTime()] : null,
    p: prs.map((r) => [r.id, r.updatedAt.getTime()]),
  });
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
    // Read first, so any change made while GitHub is consulted below shows in the transaction.
    const fingerprint = await readDecisionFingerprint(prisma as unknown as DecisionReader, taskId);
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { autoRunExcluded: true },
    });
    if (task?.autoRunExcluded) return { blocked: true, reason: 'auto_run_excluded', fingerprint };
    const kinds = await findPendingDecisionKinds(taskId, {
      db: prisma,
      fetchState: ghPrStateFetcher,
    });
    if (kinds.length > 0) {
      log.info({ taskId, kinds }, 'claim refused — the task waits on a person');
      return { blocked: true, reason: 'awaiting_human_decision', fingerprint };
    }
    return { blocked: false, reason: null, fingerprint };
  } catch (err) {
    log.warn({ err, taskId }, 'decision check failed — claim refused until the next pass');
    return { blocked: true, reason: 'decision_check_failed', fingerprint: null };
  }
}

/**
 * Re-check inside the claim transaction: still not excluded, and none of the
 * decision material (task row, question file, open PR rows) changed since
 * {@link readClaimDecision} — a change means the earlier verdict is stale.
 *
 * @param tx - Transaction client / トランザクションクライアント
 * @param taskId - Candidate task / 候補タスク
 * @param decision - The earlier check / 事前判定
 * @returns True when the claim may proceed / 取得してよければtrue
 */
export async function claimStillAllowed(
  tx: unknown,
  taskId: number,
  decision: ClaimDecision,
): Promise<boolean> {
  if (decision.blocked || decision.fingerprint == null) return false;
  const now = await readDecisionFingerprint(tx as DecisionReader, taskId);
  if (now == null || (JSON.parse(now) as { t: [number, boolean] }).t[1]) return false;
  return now === decision.fingerprint;
}
