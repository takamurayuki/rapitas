/**
 * solo-wait-state
 *
 * The solo waits of task 1777 as WorkflowTransition rows: writes the
 * started/ended rows and reads the waits that are still open and the latest limit. The rows are
 * record-only (record-only-causes) and never move a task's status. Not
 * responsible for deciding when a wait starts or ends.
 */
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { logCycleEvent } from '../../../../observability';
import { SOLO_WAIT_ENDED_CAUSE, SOLO_WAIT_STARTED_CAUSE } from '../../../record-only-causes';
import type { SoloBlocker } from './solo-startable';

/** A wait that started and has not ended. */
export interface SoloWait {
  taskId: number;
  /** Theme of the waiting task. / 待っているタスクのテーマ */
  themeId: number;
  /** When the first refusal was recorded. / 起点 */
  since: Date;
  /** Latest time the wait passed its hold limit. / 直近に上限を超えた時刻 */
  limitedAt?: Date;
}

/** What the stored rows of one repository say. */
export interface SoloWaitHistory {
  /** Waits still open. / 開いている待ち */
  open: SoloWait[];
  /**
   * Latest limit of any wait, closed ones included: the rest it starts is shared
   * and must outlive the wait that recorded it. / 直近の上限（閉じた待ちを含む）
   */
  lastLimitedAt?: Date;
}

/** `ended` reason that postpones a wait instead of closing it (task 1901). */
export const SOLO_LIMIT_REASON = 'limit_exceeded';

interface WaitRow {
  taskId: number;
  cause: string;
  createdAt: Date;
  metadata?: string | null;
  task?: { themeId: number | null } | null;
}

/** Unreadable metadata is a plain end: it must not keep a wait alive. */
function isLimitRow(metadata: string | null | undefined): boolean {
  try {
    const parsed = JSON.parse(metadata ?? '') as { reason?: unknown } | null;
    return parsed?.reason === SOLO_LIMIT_REASON;
  } catch {
    return false;
  }
}

/**
 * Open waits and latest limit of the tasks in the given themes. The clock of a wait is the first
 * `started` row after the latest closing `ended`, so a doubled write cannot move
 * it. An `ended` row of {@link SOLO_LIMIT_REASON} keeps the wait open and marks it.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeIds - Themes of one repository / 同一リポジトリのテーマ
 * @returns Open waits and latest limit / 開いている待ちと直近の上限
 * @throws {Error} When the rows cannot be read / 読み取り失敗時
 */
export async function readSoloWaitHistory(
  prisma: PrismaClient,
  themeIds: number[],
): Promise<SoloWaitHistory> {
  const rows = (await prisma.workflowTransition.findMany({
    where: {
      cause: { in: [SOLO_WAIT_STARTED_CAUSE, SOLO_WAIT_ENDED_CAUSE] },
      task: { themeId: { in: themeIds } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      taskId: true,
      cause: true,
      createdAt: true,
      metadata: true,
      task: { select: { themeId: true } },
    },
  })) as WaitRow[];
  const open = new Map<number, SoloWait>();
  let lastLimitedAt: Date | undefined;
  for (const row of rows) {
    const themeId = row.task?.themeId;
    if (row.cause === SOLO_WAIT_ENDED_CAUSE) {
      if (!isLimitRow(row.metadata)) open.delete(row.taskId);
      else {
        // Rows are in time order. The rest counts from every limit; a limit row with no open
        // wait (another selection closed it first) still opens nothing.
        lastLimitedAt = row.createdAt;
        const wait = open.get(row.taskId);
        if (wait) wait.limitedAt = row.createdAt;
      }
    } else if (themeId != null && !open.has(row.taskId)) {
      open.set(row.taskId, { taskId: row.taskId, themeId, since: row.createdAt });
    }
  }
  return { open: [...open.values()], lastLimitedAt };
}

/**
 * Record that a wait started or ended, in the DB and in the cycle log.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param input - Which edge, the task, why and when / 対象と理由
 * @throws {Error} When the row cannot be written / 書き込み失敗時
 */
export async function writeSoloWait(
  prisma: PrismaClient,
  input: {
    edge: 'started' | 'ended';
    taskId: number;
    themeId: number;
    reason: string;
    now: Date;
    /** What made the task unstartable. / 始められなかった条件 */
    condition?: SoloBlocker['condition'];
    detail?: SoloBlocker['detail'];
  },
): Promise<void> {
  const task = await prisma.task.findUnique({
    where: { id: input.taskId },
    select: { workflowStatus: true },
  });
  const status = task?.workflowStatus ?? 'draft';
  const cause = input.edge === 'started' ? SOLO_WAIT_STARTED_CAUSE : SOLO_WAIT_ENDED_CAUSE;
  await prisma.workflowTransition.create({
    data: {
      taskId: input.taskId,
      fromStatus: status,
      toStatus: status,
      actor: 'system',
      cause,
      createdAt: input.now,
      // JSON.stringify drops the two keys when the wait did not end on a condition.
      metadata: JSON.stringify({
        themeId: input.themeId,
        reason: input.reason,
        condition: input.condition,
        detail: input.detail,
      }),
    },
  });
  logCycleEvent('task.deferred', {
    theme: input.themeId,
    task: input.taskId,
    cause: 'solo_wait',
    edge: input.edge,
    reason: input.reason,
    ...(input.condition ? { condition: input.condition, detail: input.detail } : {}),
    msg:
      input.edge === 'started'
        ? 'any-scoped task refused — its solo-start wait begins'
        : 'solo-start wait ended',
  });
}
