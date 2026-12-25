/**
 * goal-stall-notice
 *
 * Daily check that tells the person when a goal (Project) with unfinished work
 * has not moved for GOAL_STALL_DAYS days, so the stall is noticed and resumed.
 * Whether a stall was already announced is read from the stored Notification
 * (type + link, newer than the goal's last movement); no schema is involved.
 * The message is fixed template text (next step and reason); no model is used.
 * Not responsible for the 14-day stall metric in goal-insights.ts.
 */
import { createLogger } from '../../config/logger';
import { COUNTED_POMODORO_WHERE } from './goal-pomodoro';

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
  tasks: Array<{
    id: number;
    title: string;
    status: string;
    parentId: number | null;
    milestoneId: number | null;
    workflowStatus: string | null;
    createdAt: Date;
    updatedAt: Date;
    /** Newest counted pomodoro only (see goal-pomodoro.ts). */
    pomodoroSessions?: Array<{ completedAt: Date | null }>;
  }>;
  milestones: Array<{ id: number; status: string; updatedAt: Date }>;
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
 * The newest of: task updatedAt, completed work pomodoro, milestone updatedAt,
 * reflection createdAt. Studying leaves the task's updatedAt untouched.
 * Falls back to the goal's own updatedAt when none of them exist.
 *
 * @param goal - Goal with its related rows / ゴールと関連行
 * @returns Time of the goal's last movement / 最後の動きの時刻
 */
export function lastGoalActivity(goal: StallGoal): Date {
  const times = [
    ...goal.tasks.map((t) => t.updatedAt.getTime()),
    ...goal.tasks.flatMap((t) =>
      (t.pomodoroSessions ?? []).flatMap((p) => p.completedAt?.getTime() ?? []),
    ),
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
    goal.tasks.some((t) => t.parentId === null && isUnfinished(t)) ||
    goal.milestones.some((m) => m.status === 'open')
  );
}

type StallTask = StallGoal['tasks'][number];

// The notification bell cuts the message at two lines, so names are shortened.
const NAME_LIMIT = 15;

function isUnfinished(task: StallTask): boolean {
  return task.status !== 'done' && task.status !== 'cancelled';
}

function shorten(name: string): string {
  // Counted in code points so a surrogate pair is never cut in half.
  const chars = Array.from(name);
  return chars.length > NAME_LIMIT ? `${chars.slice(0, NAME_LIMIT).join('')}…` : name;
}

function oldest(tasks: StallTask[]): StallTask | undefined {
  return [...tasks].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id)[0];
}

/**
 * The next step comes before the reason so it stays visible when truncated.
 * The order of the checks is the priority: only the person can answer a
 * question, so it wins over every milestone state (subtasks included).
 */
function describeNextStep(goal: StallGoal): string {
  const question = oldest(
    goal.tasks.filter((t) => t.workflowStatus === 'awaiting_question' && isUnfinished(t)),
  );
  if (question) return `質問に回答を:「${shorten(question.title)}」（理由: 回答待ち）`;

  const openIds = new Set(goal.milestones.filter((m) => m.status === 'open').map((m) => m.id));
  if (openIds.size === 0) {
    return '次のマイルストーン決定を（理由: 次のマイルストーンが決まっていない）';
  }
  const inOpen = goal.tasks.filter(
    (t) => t.parentId === null && t.milestoneId !== null && openIds.has(t.milestoneId),
  );
  const unfinished = oldest(inOpen.filter(isUnfinished));
  if (unfinished) {
    return `開くか分割を:「${shorten(unfinished.title)}」（理由: 最も古い未完了のタスク）`;
  }
  return inOpen.length > 0
    ? '達成の確認を（理由: マイルストーンのタスクは終わっている）'
    : 'ラピにタスク分割の依頼を（理由: タスクが無い）';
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
          tasks: {
            select: {
              id: true,
              title: true,
              status: true,
              parentId: true,
              milestoneId: true,
              workflowStatus: true,
              createdAt: true,
              updatedAt: true,
              pomodoroSessions: {
                where: COUNTED_POMODORO_WHERE,
                select: { completedAt: true },
                orderBy: { completedAt: 'desc' },
                take: 1,
              },
            },
          },
          milestones: { select: { id: true, status: true, updatedAt: true } },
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
        message: `「${shorten(goal.name)}」が${days}日間進んでいません。${describeNextStep(goal)}`,
        link,
        metadata: { goalId: goal.id, idleDays: days },
      });
    } catch (err) {
      log.error({ err, goalId: goal.id }, '[goal-stall-notice] Failed for goal; continuing');
    }
  }
}
