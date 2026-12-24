/**
 * screen-usage-notice
 *
 * Asks the person once, 14 days after a screen task whose result they confirmed was
 * completed, whether the screen was used (#2285). Not responsible for the answer
 * (screen-usage-answer.ts).
 */
import { createLogger } from '../../config/logger';
import type { PrismaInstance } from '../notes/note-record';
import { SCREEN_MOCK_CAUSES } from '../workflow/screen-mock/screen-mock-question';
import { SCREEN_USAGE_ACTIONS, resolveDb, writeScreenUsage } from './screen-usage-store';

const log = createLogger('services:goals:screen-usage-notice');

const FOLLOWUP_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/** Notification writer; defaults to createNotification. */
export type ScreenUsageNotify = (params: {
  type: 'system';
  title: string;
  message: string;
  link: string;
  metadata: Record<string, unknown>;
}) => Promise<unknown>;

/** Replaceable dependencies; each defaults to the real one. */
export interface ScreenUsageNoticeDeps {
  db?: PrismaInstance;
  notify?: ScreenUsageNotify;
}

type DueTask = { id: number; title: string; projectId: number | null };

async function ask(db: PrismaInstance, task: DueTask, notify: ScreenUsageNotify): Promise<void> {
  const action = SCREEN_USAGE_ACTIONS.asked;
  const sent = await db.activityLog.findFirst({
    where: { taskId: task.id, action },
    select: { id: true },
  });
  if (sent) return;
  const link = `/tasks/${task.id}?showHeader=true`;
  const since = new Date();
  // NOTE: Recorded before sending: a crash in between loses one notice, never doubles it.
  const recordId = await writeScreenUsage(db, task, action);
  try {
    await notify({
      type: 'system',
      title: '出してから14日たちました',
      message: `「${task.title}」の画面は使われましたか？タスクを開いて答えてください。`,
      link,
      metadata: { taskId: task.id, reason: 'screen_usage_followup' },
    });
  } catch (err) {
    // createNotification can fail after the row was written (broadcast); keep the record then.
    const written = await db.notification.findFirst({
      where: { type: 'system', link, createdAt: { gte: since } },
      select: { id: true },
    });
    if (!written) await db.activityLog.delete({ where: { id: recordId } });
    throw err;
  }
}

async function check(now: Date, deps: ScreenUsageNoticeDeps): Promise<void> {
  let db: PrismaInstance;
  let tasks: DueTask[];
  try {
    db = await resolveDb(deps.db);
    const confirmed = await db.workflowTransition.findMany({
      where: { cause: SCREEN_MOCK_CAUSES.resultConfirmed },
      select: { taskId: true },
    });
    if (confirmed.length === 0) return;
    // NOTE: A cancelled, reopened or deleted task is not `done` and is left out here.
    tasks = await db.task.findMany({
      where: {
        id: { in: [...new Set(confirmed.map((row) => row.taskId))] },
        status: 'done',
        completedAt: { lte: new Date(now.getTime() - FOLLOWUP_AFTER_MS) },
      },
      select: { id: true, title: true, projectId: true },
    });
  } catch (err) {
    log.error({ err }, '[screen-usage] Failed to read due tasks; no notice created');
    return;
  }
  const notify: ScreenUsageNotify =
    deps.notify ??
    (async (params) =>
      (await import('../communication/notification-service')).createNotification(params));
  for (const task of tasks) {
    try {
      await ask(db, task, notify);
    } catch (err) {
      log.error({ err, taskId: task.id }, '[screen-usage] Failed for task; continuing');
    }
  }
}

// NOTE: The send record is a read followed by a write without a unique key, so
// checks run one after another (the backend is a single process).
let queue: Promise<void> = Promise.resolve();

/**
 * Send the follow-up of every screen task that is due and was never asked. Never throws.
 *
 * @param now - Current time / 現在時刻
 * @param deps - Optional database and notifier / 差し替え可能な依存
 */
export function askScreenUsageFollowups(
  now: Date,
  deps: ScreenUsageNoticeDeps = {},
): Promise<void> {
  const next = queue.then(() => check(now, deps));
  queue = next.catch(() => {});
  return next;
}
