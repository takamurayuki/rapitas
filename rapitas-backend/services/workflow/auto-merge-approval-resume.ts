/**
 * auto-merge-approval-resume
 *
 * What an in-app PR approval undoes in the auto-merge bookkeeping (task 1742):
 * it lifts an `auto_merge_exhausted` park older than itself, and takes back the
 * auto-run exclusion the exhaustion handoff set. An approval moves no commit,
 * so the head-change resume never fires for it. Writing the approval itself is
 * services/supervision/decision-inbox-pr-approve.ts.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { findDbPendingKinds, type DecisionDbReader } from '../supervision/decision-inbox-db-check';
import {
  activeInboxExcludes,
  INBOX_INVALIDATE_CAPABILITY,
  INBOX_MARK_CAPABILITIES,
} from '../supervision/decision-inbox-ownership';

/** WorkflowTransition.cause written when a person approves a PR head in the app. */
export const APPROVAL_RESUMED_CAUSE = 'auto_merge_approval_resumed';

/** WorkflowTransition.cause of the handoff of an exhausted merge to the operator. */
export const MERGE_OPERATOR_HANDOFF_CAUSE = 'auto_merge_operator_handoff';

/** What {@link clearHandoffExclusion} reads and writes; satisfied by a transaction. */
export type HandoffExclusionDb = Pick<
  PrismaClient,
  'task' | 'workflowTransition' | 'assistantAction' | 'workflowFile' | 'gitHubPullRequest'
>;

/**
 * When the task's latest approval resume was recorded.
 *
 * Never throws: "could not tell" is null, which keeps a park and counts every
 * block — the held side.
 *
 * @param db - Client / クライアント
 * @param taskId - Task / 対象タスク
 * @returns The time, or null when none or unreadable / 日時、無ければ null
 */
export async function readApprovalResumedAt(
  db: Pick<PrismaClient, 'workflowTransition'>,
  taskId: number,
): Promise<Date | null> {
  try {
    const row = await db.workflowTransition.findFirst({
      where: { taskId, cause: APPROVAL_RESUMED_CAUSE },
      orderBy: { createdAt: 'desc' },
      select: { cause: true, createdAt: true },
    });
    // The cause is re-checked so a stand-in that ignores `where` cannot lift a park.
    return row?.cause === APPROVAL_RESUMED_CAUSE ? row.createdAt : null;
  } catch {
    return null;
  }
}

/**
 * Whether an approval is newer than the evidence a park was decided on. The
 * evidence time, not the row time: a park decided before the approval can be
 * written after it. Rows from before task 1742 carry only their own time.
 *
 * @param resumedAt - Latest approval resume / 承認の日時
 * @param park - The `auto_merge_exhausted` row / 打ち切りの行
 * @returns True when the park no longer holds / 打ち切りが解かれていれば true
 */
export function isParkLifted(
  resumedAt: Date | null,
  park: { metadata: string | null; createdAt?: Date },
): boolean {
  if (!resumedAt) return false;
  let evidence = NaN;
  try {
    const meta = JSON.parse(park.metadata ?? '{}') as { evidenceAt?: unknown } | null;
    if (typeof meta?.evidenceAt === 'string') evidence = Date.parse(meta.evidenceAt);
  } catch {
    // unparseable metadata: fall back to the row time below
  }
  if (Number.isNaN(evidence)) evidence = park.createdAt?.getTime() ?? NaN;
  return resumedAt.getTime() > evidence;
}

/**
 * Take back the auto-run exclusion the exhaustion handoff set. Refused when
 * there was no handoff, a person set the flag since, the inbox owns the flag
 * (its sync releases that one), or the task still waits on another decision.
 * Run inside a transaction.
 *
 * @param tx - Transaction / トランザクション
 * @param taskId - Task / 対象タスク
 * @returns True when this call cleared the flag / 解除した場合 true
 */
export async function clearHandoffExclusion(
  tx: HandoffExclusionDb,
  taskId: number,
): Promise<boolean> {
  // Same-value write first: it takes the Task row's write order before the reads below.
  const lock = await tx.task.updateMany({
    where: { id: taskId, autoRunExcluded: true },
    data: { autoRunExcluded: true },
  });
  if (lock.count !== 1) return false;
  const handoff = await tx.workflowTransition.findFirst({
    where: { taskId, cause: MERGE_OPERATOR_HANDOFF_CAUSE },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (!handoff) return false;
  const personSet = await tx.assistantAction.findFirst({
    where: {
      taskId,
      capabilityId: INBOX_INVALIDATE_CAPABILITY,
      createdAt: { gte: handoff.createdAt },
    },
    select: { id: true },
  });
  if (personSet) return false;
  const marks = await tx.assistantAction.findMany({
    where: { taskId, capabilityId: { in: INBOX_MARK_CAPABILITIES } },
    select: { id: true, taskId: true, capabilityId: true },
  });
  if (activeInboxExcludes(marks).has(taskId)) return false;
  if ((await findDbPendingKinds(tx as unknown as DecisionDbReader, taskId)).length > 0)
    return false;
  const cleared = await tx.task.updateMany({
    where: { id: taskId, autoRunExcluded: true },
    data: { autoRunExcluded: false },
  });
  return cleared.count === 1;
}
