/**
 * solo-drain-release
 *
 * When an overdue solo wait (task 1777) cannot be served: a running task that
 * has no way to finish, or a target that other themes kept finding unstarted
 * with nothing running. Moved out of solo-drain (file-size limit, task 1809).
 * Not responsible for writing the wait rows.
 */
import type { PrismaClient } from '../../../../../generated/prisma-postgres';

/** Other themes evaluating this long with nothing running means the target cannot be selected. */
const DRAINED_LIMIT_MS = 5 * 60_000;
/** A longer silence between evaluations restarts that measurement. */
const DRAINED_GAP_MS = 60_000;

// In memory only: a restart merely delays the release by up to five minutes.
const drainedClocks = new WeakMap<PrismaClient, Map<number, { first: number; last: number }>>();

/**
 * Whether a running task has no way to finish: its theme stopped and nothing executes it.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param running - Running task ids / 実行中のタスク
 * @returns True when one of them is stalled / 進めないものがあれば true
 * @throws {Error} When a read fails / 読み取り失敗時
 */
export async function hasStalledBlocker(
  prisma: PrismaClient,
  running: ReadonlySet<number>,
): Promise<boolean> {
  for (const taskId of running) {
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { themeId: true } });
    if (task?.themeId == null) continue;
    const run = await prisma.themeAutoRun.findFirst({ where: { themeId: task.themeId } });
    if (run?.status === 'running') continue;
    const items = await prisma.workflowQueueItem.findMany({
      where: { taskId: { in: [taskId] }, status: 'running' },
      select: { id: true },
    });
    if (items.length === 0) return true;
  }
  return false;
}

/**
 * Measure how long other themes have kept finding nothing running.
 *
 * @param prisma - Prisma client the clock belongs to / 時計の持ち主
 * @param taskId - Waiting task / 待っているタスク
 * @param now - Current time in ms / 現在時刻
 * @returns True once the limit is reached / 上限に達したら true
 */
export function drainedTooLong(prisma: PrismaClient, taskId: number, now: number): boolean {
  const clocks = drainedClocks.get(prisma) ?? new Map<number, { first: number; last: number }>();
  drainedClocks.set(prisma, clocks);
  const seen = clocks.get(taskId);
  const first = seen && now - seen.last <= DRAINED_GAP_MS ? seen.first : now;
  clocks.set(taskId, { first, last: now });
  return now - first >= DRAINED_LIMIT_MS;
}

/**
 * Forget the measurement of a wait that ended or has running tasks again.
 *
 * @param prisma - Prisma client the clock belongs to / 時計の持ち主
 * @param taskId - Waiting task / 待っているタスク
 */
export function clearDrainedClock(prisma: PrismaClient, taskId: number): void {
  drainedClocks.get(prisma)?.delete(taskId);
}
