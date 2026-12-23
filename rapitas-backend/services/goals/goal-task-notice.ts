/**
 * goal-task-notice
 *
 * Tells the person about goal (Project) tasks they run themselves: the day
 * before and on the due date, and which task comes next when one is completed.
 * Messages are fixed template text; no model is used. Not responsible for agent
 * tasks (companion digest) or for idle goals (goal-stall-notice).
 */
import { createLogger } from '../../config/logger';

const log = createLogger('services:goals:goal-task-notice');

const DUE_TYPE = 'goal_task_due';
const NEXT_TYPE = 'goal_task_next';
const FALLBACK_STEP = 'タスクを開いて最初の一歩を決める';
// Same limit as goal-stall-notice: the notification bell cuts the message at two lines.
const NAME_LIMIT = 15;

const DUE_KINDS = {
  eve: { action: 'goal_task_due_eve_notified', day: '明日' },
  today: { action: 'goal_task_due_today_notified', day: '今日' },
} as const;

/** Send-record actions of the due notices; cleared when a due date is rescheduled. */
export const DUE_NOTICE_ACTIONS = [DUE_KINDS.eve.action, DUE_KINDS.today.action] as const;

/** One task with what decides whether and how it is announced. */
export interface NoticeTask {
  id: number;
  title: string;
  status: string;
  parentId: number | null;
  projectId: number | null;
  agentExecutable: boolean;
  dueDate: Date | null;
  createdAt: Date;
  theme: { isDevelopment: boolean; workingDirectory: string | null } | null;
  subtasks: Array<{ id: number; title: string; status: string; createdAt: Date }>;
}

/** Reads and send records; injected so tests need no database. */
export interface GoalTaskStore {
  /** Unfinished parent goal tasks with dueDate in [from, before). */
  loadDueTasks(from: Date, before: Date): Promise<NoticeTask[]>;
  loadTask(taskId: number): Promise<NoticeTask | null>;
  /** The goal's name and all of its parent tasks. */
  loadGoal(projectId: number): Promise<{ name: string; tasks: NoticeTask[] } | null>;
  /** Records a send; null when (taskId, action) was already recorded. */
  claim(taskId: number, projectId: number, action: string): Promise<number | null>;
  hasNoticeSince(type: string, link: string, since: Date): Promise<boolean>;
  release(claimId: number): Promise<void>;
}

/** Notification writer; defaults to createNotification. */
export type GoalNotify = (params: {
  type: typeof DUE_TYPE | typeof NEXT_TYPE;
  title: string;
  message: string;
  link?: string;
  metadata?: Record<string, unknown>;
}) => Promise<unknown>;

interface Deps {
  /** Prisma client for the default store. */
  db?: unknown;
  store?: GoalTaskStore;
  notify?: GoalNotify;
}

/**
 * Whether the person runs this task. The theme condition mirrors
 * themeSupportsAutoRun in auto-run-card-status.ts: agentExecutable alone is
 * never set to true by product code, so it cannot identify agent tasks.
 *
 * @param task - Task with its theme / テーマ付きタスク
 * @returns True when no agent can execute it / 人が進めるタスクなら true
 */
export function isHumanTask(task: Pick<NoticeTask, 'agentExecutable' | 'theme'>): boolean {
  return !task.agentExecutable && !(task.theme?.isDevelopment && !!task.theme.workingDirectory);
}

function isUnfinished(task: { status: string }): boolean {
  return task.status !== 'done' && task.status !== 'cancelled';
}

function shorten(name: string): string {
  // Counted in code points so a surrogate pair is never cut in half.
  const chars = Array.from(name);
  return chars.length > NAME_LIMIT ? `${chars.slice(0, NAME_LIMIT).join('')}…` : name;
}

function nextStep(task: NoticeTask): string {
  const [first] = task.subtasks
    .filter(isUnfinished)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id);
  return first ? `「${shorten(first.title)}」` : FALLBACK_STEP;
}

const taskLink = (taskId: number) => `/tasks/${taskId}?showHeader=true`;

/** Local midnight `offset` days after `date`; Date handles month and year ends. */
const dayStart = (date: Date, offset: number) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);

async function resolveStore(deps: Deps): Promise<GoalTaskStore> {
  if (deps.store) return deps.store;
  const { createPrismaGoalTaskStore } = await import('./goal-task-notice-store');
  return createPrismaGoalTaskStore(deps.db);
}

const resolveNotify = (deps: Deps): GoalNotify =>
  deps.notify ??
  (async (params) =>
    (await import('../communication/notification-service')).createNotification(params));

async function sendDue(
  task: NoticeTask & { projectId: number },
  kind: keyof typeof DUE_KINDS,
  store: GoalTaskStore,
  notify: GoalNotify,
): Promise<void> {
  const { action, day } = DUE_KINDS[kind];
  const link = taskLink(task.id);
  const since = new Date();
  // Recorded before sending: a crash in between loses one notice, never doubles it.
  const claimId = await store.claim(task.id, task.projectId, action);
  if (claimId === null) return;
  try {
    await notify({
      type: DUE_TYPE,
      title: `${day}が期限のタスクがあります`,
      message: `「${shorten(task.title)}」は${day}が期限です。次の一手: ${nextStep(task)}`,
      link,
      metadata: { taskId: task.id, goalId: task.projectId, kind },
    });
  } catch (err) {
    // createNotification can fail after the row was written (broadcast); keep the record then.
    // A failing lookup also keeps it: at most one send matters more than a retry.
    if (!(await store.hasNoticeSince(DUE_TYPE, link, since))) await store.release(claimId);
    throw err;
  }
}

async function checkDueTasks(now: Date, deps: Deps): Promise<void> {
  const today = dayStart(now, 0);
  const tomorrow = dayStart(now, 1);
  const end = dayStart(now, 2);
  let store: GoalTaskStore;
  let tasks: NoticeTask[];
  try {
    store = await resolveStore(deps);
    tasks = await store.loadDueTasks(today, end);
  } catch (err) {
    log.error({ err }, '[goal-task-notice] Failed to read due tasks; no notice created');
    return;
  }
  const notify = resolveNotify(deps);
  for (const task of tasks) {
    const { projectId, dueDate, parentId } = task;
    if (projectId === null || dueDate === null || parentId !== null) continue;
    if (dueDate < today || dueDate >= end) continue;
    if (!isUnfinished(task) || !isHumanTask(task)) continue;
    try {
      const kind = dueDate < tomorrow ? 'today' : 'eve';
      await sendDue({ ...task, projectId }, kind, store, notify);
    } catch (err) {
      log.error({ err, taskId: task.id }, '[goal-task-notice] Failed for task; continuing');
    }
  }
}

// NOTE: The send record is a read followed by a write without a unique key, so
// checks run one after another (the backend is a single process).
let dueQueue: Promise<void> = Promise.resolve();

/**
 * Create the eve/day notices for goal tasks due today or tomorrow, at most one
 * of each kind per task. Never throws.
 *
 * @param now - Current time (local days are used) / 現在時刻
 * @param deps - Optional database, store and notifier / 差し替え可能な依存
 */
export function notifyDueGoalTasks(now: Date, deps: Deps = {}): Promise<void> {
  const next = dueQueue.then(() => checkDueTasks(now, deps));
  dueQueue = next.catch(() => {});
  return next;
}

const dueTime = (task: NoticeTask) => task.dueDate?.getTime() ?? Number.MAX_SAFE_INTEGER;

/**
 * After the person completed a goal task, announce the next unfinished one
 * (earliest due date first), or that every task of the goal is finished.
 * Stays silent while only agent tasks remain. Never throws.
 *
 * @param taskId - The completed task / 完了したタスク
 * @param deps - Optional database, store and notifier / 差し替え可能な依存
 */
export async function notifyNextGoalTask(taskId: number, deps: Deps = {}): Promise<void> {
  try {
    const store = await resolveStore(deps);
    const done = await store.loadTask(taskId);
    if (!done || done.status !== 'done' || done.parentId !== null) return;
    if (done.projectId === null || !isHumanTask(done)) return;
    const goal = await store.loadGoal(done.projectId);
    if (!goal) return;
    const open = goal.tasks.filter((t) => t.parentId === null && isUnfinished(t));
    const [next] = open
      .filter(isHumanTask)
      .sort(
        (a, b) =>
          dueTime(a) - dueTime(b) || a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id,
      );
    const notify = resolveNotify(deps);
    if (next) {
      await notify({
        type: NEXT_TYPE,
        title: '次のタスク',
        message: `次は「${shorten(next.title)}」です。次の一手: ${nextStep(next)}`,
        link: taskLink(next.id),
        metadata: { taskId: next.id, goalId: done.projectId },
      });
    } else if (open.length === 0) {
      await notify({
        type: NEXT_TYPE,
        title: 'ゴールのタスクがすべて終わりました',
        message: `「${shorten(goal.name)}」のタスクがすべて終わりました`,
        link: `/goals/detail?id=${done.projectId}`,
        metadata: { goalId: done.projectId },
      });
    }
  } catch (err) {
    log.error({ err, taskId }, '[goal-task-notice] Failed to announce the next task');
  }
}
