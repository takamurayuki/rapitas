/**
 * ci-repair-stale-apply
 *
 * The writes that follow a verdict on a returned CI repair reservation (task
 * 1877): cancel it, hand the task to a person, or park it again without a slot.
 * Every write is conditional on the item as read. Not responsible for reading the
 * PR or for deciding (ci-repair-stale-reservation.ts, ci-repair-stale-judge.ts).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { writeBlockedTaskWithReasonInTx } from '../../blocked-task-write';
import { buildParkResult, carriedResultKeys, type ParkMark } from '../parallel/parked-mark';
import { releaseThemeSlot } from '../parallel/theme-active-set';

const log = createLogger('ci-repair-stale-apply');

/** How long an unconfirmable reservation waits before it is read again. */
const RECHECK_MS = 5 * 60_000;
/** Task.haltReason of a reservation handed to a person; keeps auto-run from re-dispatching. */
const STALE_HALT_REASON = 'ci_repair_stale_reservation';
const WAIT_ACTION = 'ci_repair_stale_wait';

const HANDOVERS = {
  merged: {
    cause: 'ci_repair_stale_pr_merged',
    reason: 'PR はマージ済みのため、CI 修正の予約を取り消しました。結果を確認してください',
  },
  head_changed: {
    cause: 'ci_repair_stale_head_changed',
    reason:
      '待っている間に PR の先頭が変わり検査が通ったため、CI 修正の予約を取り消しました。未検証の変更を確認してください',
  },
  unconfirmed: {
    cause: 'ci_repair_stale_unconfirmed',
    reason: 'PR の状態を60分確認できないため、CI 修正の予約を取り消しました。PR を確認してください',
  },
} as const;

/** The queued item as read; `result` is the compare-and-set value of every write. */
export interface ReturnedItem {
  id: number;
  taskId: number;
  themeId: number | null;
  result: string | null;
}

type Entry = { slotReturned?: boolean; staleWaitSince?: string };

/**
 * The admission or continuation stamped as having given its slot back.
 *
 * @param result - WorkflowQueueItem.result / 保存値
 * @returns The entry with its key and the other stored state, or null / 対象の記録か null
 */
export function returnedEntry(result: string | null) {
  const stored = carriedResultKeys(result);
  for (const key of ['ciRepairAdmission', 'ciRepairContinuation'] as const) {
    const entry = stored[key] as Entry | undefined;
    if (entry?.slotReturned === true) return { key, entry, stored };
  }
  return null;
}

/** The task columns a verdict was read from; the block is conditional on them. */
export interface JudgedTask {
  status: string;
  workflowStatus: string | null;
  updatedAt: Date;
  githubPrId: number | null;
  haltReason: string | null;
}

/**
 * Give the item's theme slot back, if it holds one.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param item - Queue item / キュー項目
 */
export async function giveSlotBack(prisma: PrismaClient, item: ReturnedItem): Promise<void> {
  if (item.themeId == null) return;
  await releaseThemeSlot(prisma, item.themeId, item.taskId, 'released');
}

/**
 * Cancel the item, only while it is still queued with the same `result`.
 *
 * @param db - Prisma client or transaction / Prismaクライアントかトランザクション
 * @param item - Item as read / 読んだ項目
 * @param message - Why it was cancelled / 取り消しの理由
 * @returns Rows updated (0 or 1) / 更新件数
 */
export async function cancelItem(
  db: Pick<PrismaClient, 'workflowQueueItem'>,
  item: ReturnedItem,
  message: string,
): Promise<number> {
  const res = await db.workflowQueueItem.updateMany({
    where: { id: item.id, status: 'queued', result: item.result },
    data: { status: 'cancelled', completedAt: new Date(), errorMessage: message },
  });
  return res.count;
}

/**
 * Cancel the reservation and block the task, both or neither.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param item - Item as read / 読んだ項目
 * @param task - Task as judged / 判定したときのタスク
 * @param kind - Why a person is needed / 人に回す理由
 * @throws When the task changed since it was judged, or a write fails / 判定後の変更や書き込み失敗
 */
export async function handOver(
  prisma: PrismaClient,
  item: ReturnedItem,
  task: JudgedTask,
  kind: keyof typeof HANDOVERS,
): Promise<void> {
  const { cause, reason } = HANDOVERS[kind];
  const blockable =
    ['in-progress', 'todo'].includes(task.status) &&
    task.workflowStatus !== 'verify_done' &&
    !task.haltReason;
  const cancelled = await prisma.$transaction(async (tx) => {
    if ((await cancelItem(tx, item, reason)) !== 1) return false;
    if (!blockable) return true;
    // Conditional on the row judged: a change since then rolls the cancellation back too.
    await writeBlockedTaskWithReasonInTx(tx, {
      taskId: item.taskId,
      cause,
      reason,
      actor: 'system',
      source: 'ci-repair-stale-reservation',
      phase: 'implement',
      data: { haltReason: STALE_HALT_REASON, haltedAt: new Date(), resumeCondition: reason },
      expected: {
        status: task.status,
        workflowStatus: task.workflowStatus,
        updatedAt: task.updatedAt,
      },
    });
    return true;
  });
  if (!cancelled) return;
  await giveSlotBack(prisma, item);
  log.warn({ taskId: item.taskId, cause }, '[ci-repair-stale] reservation handed to a person');
}

/**
 * Park the item for the next read, without a slot.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param item - Item as read / 読んだ項目
 * @param prNumber - The task's PR / タスクの PR
 * @param found - The returned entry / 対象の記録
 * @param now - Time of this read / 読んだ時刻
 */
export async function waitWithoutSlot(
  prisma: PrismaClient,
  item: ReturnedItem,
  prNumber: number | null,
  found: NonNullable<ReturnType<typeof returnedEntry>>,
  now: Date,
): Promise<void> {
  const mark: ParkMark = {
    kind: 'overlap',
    peerTaskIds: [],
    peerPrNumbers: prNumber == null ? [] : [prNumber],
    files: [],
    since: now.toISOString(),
    until: new Date(now.getTime() + RECHECK_MS).toISOString(),
    reason: 'CI repair waits: the PR state could not be confirmed',
  };
  const staleWaitSince = found.entry.staleWaitSince ?? now.toISOString();
  const res = await prisma.workflowQueueItem.updateMany({
    where: { id: item.id, status: 'queued', result: item.result },
    data: {
      result: buildParkResult(mark, {
        ...found.stored,
        [found.key]: { ...found.entry, staleWaitSince },
      }),
    },
  });
  if (res.count !== 1) return;
  await giveSlotBack(prisma, item);
  if (found.entry.staleWaitSince) return;
  await prisma.activityLog.create({
    data: { taskId: item.taskId, action: WAIT_ACTION, metadata: JSON.stringify({ prNumber }) },
  });
}
