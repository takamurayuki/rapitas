/**
 * solo-drain-release
 *
 * How long a solo wait (task 1777) may hold new work back (task 1901), and when
 * an overdue one cannot be served: a running task that has no way to finish, or
 * a target that other themes kept finding unstarted with nothing running. Moved
 * out of solo-drain (file-size limit, task 1809). Not responsible for writing
 * the wait rows.
 */
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import type { SoloWait } from './solo-wait-state';

/** A refusal this long old holds new work back. */
export const SOLO_DRAIN_AFTER_MS = 30 * 60_000;
// Operator decision (task 1901): the waits of 2026-12-10 lasted 89 and 79 minutes, and a task
// that never holds again could starve while both slots stay filled. Unused slots are therefore
// limited to at most 30 minutes of every 90.
/** Longest single hold; the first one ends 60 minutes after the wait began. */
export const SOLO_DRAIN_HOLD_MS = 30 * 60_000;
/** Time from a limit to the next hold. */
export const SOLO_DRAIN_REST_MS = 60 * 60_000;

/** What the open waits ask of a selection at one moment. */
export interface DrainDecision {
  /** Waits whose hold ran out; to be recorded while something runs. / 上限超過 */
  expired: SoloWait[];
  /** Wait that holds new work back while something runs. / 拒否の理由 */
  holding?: SoloWait;
  /** Wait to start alone while nothing runs. / 単独で選ぶ対象 */
  alone?: SoloWait;
}

/**
 * Decide which open waits are expired, holding or due to start alone. For 60
 * minutes after the latest limit no wait holds, so no other wait can take the
 * hold over — also after the limited wait itself has ended.
 *
 * @param waits - Open, validated waits / 開いている待ち
 * @param nowMs - Current time in ms / 現在時刻
 * @param lastLimitedAt - Latest limit of any wait, closed ones included / 直近の上限
 * @returns Decision, oldest wait first (ties by task id) / 起点の古い順の判定
 */
export function decideDrain(
  waits: readonly SoloWait[],
  nowMs: number,
  lastLimitedAt?: Date,
): DrainDecision {
  const ordered = [...waits].sort(
    (a, b) => a.since.getTime() - b.since.getTime() || a.taskId - b.taskId,
  );
  // NOTE: A limit is only ever written a full delay plus hold after the start. An earlier one
  // belongs to a previous wait of the task (a selection that wrote late) and does not mark
  // this wait as postponed; the shared rest below still counts it.
  const limitOf = (w: SoloWait): number | undefined => {
    const at = w.limitedAt?.getTime();
    const earliest = w.since.getTime() + SOLO_DRAIN_AFTER_MS + SOLO_DRAIN_HOLD_MS;
    return at !== undefined && at >= earliest ? at : undefined;
  };
  // NOTE: Not derived from `ordered` — closing the limited wait would drop the rest with it.
  const lastLimit = lastLimitedAt?.getTime() ?? -Infinity;
  const holdStart = (w: SoloWait) =>
    Math.max(w.since.getTime() + SOLO_DRAIN_AFTER_MS, lastLimit + SOLO_DRAIN_REST_MS);
  const expired = ordered.filter((w) => nowMs >= holdStart(w) + SOLO_DRAIN_HOLD_MS);
  return {
    expired,
    holding: expired.length > 0 ? undefined : ordered.find((w) => nowMs >= holdStart(w)),
    alone: ordered.find(
      (w) => limitOf(w) !== undefined || nowMs >= w.since.getTime() + SOLO_DRAIN_AFTER_MS,
    ),
  };
}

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
 * {@link drainedTooLong} without starting or extending the measurement (task 2098).
 *
 * @param prisma - Prisma client the clock belongs to / 時計の持ち主
 * @param taskId - Waiting task / 待っているタスク
 * @param now - Current time in ms / 現在時刻
 * @returns True once the limit is reached / 上限に達したら true
 */
export function hasDrainedTooLong(prisma: PrismaClient, taskId: number, now: number): boolean {
  const seen = drainedClocks.get(prisma)?.get(taskId);
  return !!seen && now - seen.last <= DRAINED_GAP_MS && now - seen.first >= DRAINED_LIMIT_MS;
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
