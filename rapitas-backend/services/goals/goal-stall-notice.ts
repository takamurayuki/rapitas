/**
 * goal-stall-notice
 *
 * Daily check that tells the person when a goal (Project) with unfinished work
 * has not moved for GOAL_STALL_DAYS days, so the stall is noticed and resumed.
 * Whether a stall was already announced is read from the stored Notification
 * (type + link, newer than the goal's last movement); no schema is involved.
 * Not responsible for the 14-day stall metric in goal-insights.ts.
 */
import { createLogger } from '../../config/logger';

const log = createLogger('services:goals:goal-stall-notice');

/** Days without movement after which a goal counts as stalled (single source). */
export const GOAL_STALL_DAYS = 7;

/** Notification type of the stall notice. */
export const GOAL_STALL_TYPE = 'goal_stalled';

const DAY_MS = 24 * 60 * 60 * 1000;

/** One goal with the rows that decide whether it is stalled. */
export interface StallGoal {
  id: number;
  name: string;
  updatedAt: Date;
  /** Every task whose projectId is this goal (tasks without a goal never appear). */
  tasks: Array<{ status: string; parentId: number | null; updatedAt: Date }>;
  milestones: Array<{ status: string; updatedAt: Date }>;
  reflections: Array<{ createdAt: Date }>;
}

/** Reads needed by the check; injected so tests need no database. */
export interface StallStore {
  loadGoals(): Promise<StallGoal[]>;
  /** True when a stall notice for `link` was created strictly after `since`. */
  hasNoticeSince(link: string, since: Date): Promise<boolean>;
}

/** Notification writer; defaults to createNotification. */
export type StallNotify = (params: {
  type: 'goal_stalled';
  title: string;
  message: string;
  link?: string;
  metadata?: Record<string, unknown>;
}) => Promise<unknown>;

/**
 * The newest of: task updatedAt, milestone updatedAt, reflection createdAt.
 * Falls back to the goal's own updatedAt when none of them exist.
 *
 * @param goal - Goal with its related rows / ゴールと関連行
 * @returns Time of the goal's last movement / 最後の動きの時刻
 */
export function lastGoalActivity(goal: StallGoal): Date {
  const times = [
    ...goal.tasks.map((t) => t.updatedAt.getTime()),
    ...goal.milestones.map((m) => m.updatedAt.getTime()),
    ...goal.reflections.map((r) => r.createdAt.getTime()),
  ];
  return times.length > 0 ? new Date(Math.max(...times)) : goal.updatedAt;
}

/**
 * Whether the goal still has work: a parent task not done/cancelled, or an
 * open milestone. Paused and reached milestones do not count.
 *
 * @param goal - Goal with its related rows / ゴールと関連行
 * @returns True when something is unfinished / 未完了があれば true
 */
export function hasUnfinishedWork(goal: StallGoal): boolean {
  return (
    goal.tasks.some(
      (t) => t.parentId === null && t.status !== 'done' && t.status !== 'cancelled',
    ) || goal.milestones.some((m) => m.status === 'open')
  );
}

/**
 * Prisma-backed store. Imports are lazy so the pure logic loads without a DB.
 *
 * @returns Store reading Project/Task/Milestone/GoalReflection/Notification / DB 読み取り
 */
export async function createPrismaStallStore(): Promise<StallStore> {
  const { prisma } = await import('../../config/database');
  return {
    loadGoals: () =>
      prisma.project.findMany({
        select: {
          id: true,
          name: true,
          updatedAt: true,
          tasks: { select: { status: true, parentId: true, updatedAt: true } },
          milestones: { select: { status: true, updatedAt: true } },
          reflections: { select: { createdAt: true } },
        },
      }),
    hasNoticeSince: async (link, since) =>
      (await prisma.notification.findFirst({
        where: { type: GOAL_STALL_TYPE, link, createdAt: { gt: since } },
        select: { id: true },
      })) !== null,
  };
}

/**
 * Create one notification per newly stalled goal. Never throws: a failed read
 * creates nothing and is logged; a failed write for one goal skips only it.
 *
 * @param now - Current time / 現在時刻
 * @param deps - Optional store and notifier (defaults to the real ones) / 差し替え可能な依存
 */
export async function notifyStalledGoals(
  now: Date,
  deps: { store?: StallStore; notify?: StallNotify } = {},
): Promise<void> {
  let goals: StallGoal[];
  let store: StallStore;
  try {
    store = deps.store ?? (await createPrismaStallStore());
    goals = await store.loadGoals();
  } catch (err) {
    log.error({ err }, '[goal-stall-notice] Failed to read goals; no notice created');
    return;
  }
  const notify: StallNotify =
    deps.notify ??
    (async (params) =>
      (await import('../communication/notification-service')).createNotification(params));

  for (const goal of goals) {
    try {
      if (!hasUnfinishedWork(goal)) continue;
      const last = lastGoalActivity(goal);
      const idleMs = now.getTime() - last.getTime();
      if (idleMs < GOAL_STALL_DAYS * DAY_MS) continue;
      const link = `/goals/detail?id=${goal.id}`;
      // Notice newer than the last movement = this stall was already announced.
      if (await store.hasNoticeSince(link, last)) continue;
      const days = Math.floor(idleMs / DAY_MS);
      await notify({
        type: GOAL_STALL_TYPE,
        title: 'ゴールが止まっています',
        message: `「${goal.name}」が${days}日間進んでいません`,
        link,
        metadata: { goalId: goal.id, idleDays: days },
      });
    } catch (err) {
      log.error({ err, goalId: goal.id }, '[goal-stall-notice] Failed for goal; continuing');
    }
  }
}
