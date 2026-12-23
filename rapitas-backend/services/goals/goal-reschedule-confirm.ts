/**
 * goal-reschedule-confirm
 *
 * Reads this week's reschedule draft and applies it on the person's
 * confirmation: every due date changes, or none does. Not responsible for
 * creating drafts (goal-weekly-review) or for checking who is calling (route).
 */
import { createLogger } from '../../config/logger';
import { prisma as sharedClient } from '../../config/database';
import { AppError, ConflictError } from '../../middleware/error-handler';
import { realtimeService } from '../communication/realtime-service';
import { syncTaskToCalendar } from '../scheduling/task-calendar-sync';
import { isApiRecoveryMode } from '../system/api-recovery-mode';
import { DUE_NOTICE_ACTIONS, isHumanTask } from './goal-task-notice';
import { getWeekStart } from './goal-reflection';
import type { RescheduleChange } from './goal-reschedule-plan';
import type { ReviewMetadata } from './goal-weekly-review';
import { WEEKLY_REVIEW_ACTION } from './goal-weekly-review-store';

const log = createLogger('services:goals:goal-reschedule-confirm');

const APPLIED_ACTION = 'goal_reschedule_applied';

type Client = typeof sharedClient;

/** The draft as the screen shows it. */
export interface RescheduleDraftView {
  id: number;
  overdueCount: number;
  completedCount: number;
  endDate: string;
  endIsNew: boolean;
  changes: RescheduleChange[];
}

function parse<T>(metadata: string | null): T | null {
  if (!metadata) return null;
  try {
    return JSON.parse(metadata) as T;
  } catch (err) {
    log.warn({ err }, '[goal-reschedule] Unreadable record ignored');
    return null;
  }
}

/** A draft lives for its own week and only while no new date has passed. */
function isExpired(review: ReviewMetadata, now: Date): boolean {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return (
    review.weekStart !== getWeekStart(now) ||
    (review.draft?.changes.some((c) => new Date(c.to) < today) ?? true)
  );
}

async function isApplied(
  db: Pick<Client, 'activityLog'>,
  projectId: number,
  draftId: number,
): Promise<boolean> {
  const rows = await db.activityLog.findMany({
    where: { taskId: null, action: APPLIED_ACTION, projectId },
    select: { metadata: true },
  });
  return rows.some((r) => parse<{ draftId: number }>(r.metadata)?.draftId === draftId);
}

/**
 * The goal's draft that can be confirmed right now.
 *
 * @param projectId - Goal id / ゴールのID
 * @param now - Current time / 現在時刻
 * @param db - Prisma client / 省略時は共有クライアント
 * @returns The draft, or null when none is valid / 有効な案が無ければ null
 */
export async function loadCurrentDraft(
  projectId: number,
  now: Date,
  db: Client = sharedClient,
): Promise<RescheduleDraftView | null> {
  const row = await db.activityLog.findFirst({
    where: { taskId: null, action: WEEKLY_REVIEW_ACTION, projectId },
    orderBy: { id: 'desc' },
    select: { id: true, metadata: true },
  });
  const review = row && parse<ReviewMetadata>(row.metadata);
  if (!row || !review?.draft || isExpired(review, now)) return null;
  if (await isApplied(db, projectId, row.id)) return null;
  const { overdueCount, completedCount, draft } = review;
  return { id: row.id, overdueCount, completedCount, ...draft };
}

const changedError = (titles: string[]) =>
  new ConflictError(
    `案の作成後にタスクが変わったため、何も変更していません: ${titles.join('、')}`,
    'reschedule_tasks_changed',
  );

const alreadyApplied = () =>
  new ConflictError('この案はすでに確定されています', 'reschedule_already_applied');

/** Check and write inside one transaction; only calls the workspace scope can follow. */
function applyInTransaction(
  db: Client,
  projectId: number,
  workspaceId: number | null,
  draftId: number,
  changes: RescheduleChange[],
): Promise<void> {
  return db.$transaction(async (tx) => {
    if (await isApplied(tx, projectId, draftId)) throw alreadyApplied();
    const ids = changes.map((c) => c.taskId);
    const tasks = await tx.task.findMany({
      where: { id: { in: ids }, projectId, parentId: null },
      select: {
        id: true,
        status: true,
        dueDate: true,
        agentExecutable: true,
        theme: { select: { isDevelopment: true, workingDirectory: true } },
      },
    });
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const changed = changes.filter((c) => {
      const task = byId.get(c.taskId);
      return (
        !task ||
        task.status === 'done' ||
        task.status === 'cancelled' ||
        !isHumanTask(task) ||
        task.dueDate?.getTime() !== Date.parse(c.from)
      );
    });
    if (changed.length > 0) throw changedError(changed.map((c) => c.title));
    for (const change of changes) {
      // The old date is part of the condition: an edit after the check loses nothing.
      const { count } = await tx.task.updateMany({
        where: {
          id: change.taskId,
          projectId,
          parentId: null,
          dueDate: new Date(change.from),
          status: { notIn: ['done', 'cancelled'] },
        },
        data: { dueDate: new Date(change.to) },
      });
      if (count !== 1) throw changedError([change.title]);
    }
    // So the new date is announced again the day before and on the day.
    await tx.activityLog.deleteMany({
      where: { taskId: { in: ids }, action: { in: [...DUE_NOTICE_ACTIONS] } },
    });
    await tx.activityLog.create({
      data: {
        projectId,
        workspaceId,
        action: APPLIED_ACTION,
        metadata: JSON.stringify({ draftId, changes }),
      },
    });
  });
}

/** The same follow-ups as a due-date edit; the confirmation is already committed. */
async function followUp(changes: RescheduleChange[]): Promise<void> {
  for (const { taskId, title, to } of changes) {
    try {
      realtimeService.sendTaskUpdate(taskId, 'task_updated', {
        taskId,
        title,
        timestamp: new Date().toISOString(),
      });
      if (!isApiRecoveryMode()) await syncTaskToCalendar(taskId, new Date(to), title);
    } catch (err) {
      log.warn({ err, taskId }, '[goal-reschedule] Follow-up after confirmation failed');
    }
  }
}

async function confirm(
  projectId: number,
  draftId: number,
  now: Date,
  db: Client,
): Promise<{ applied: number }> {
  const goal = await db.project.findFirst({
    where: { id: projectId },
    select: { workspaceId: true },
  });
  const row =
    goal &&
    (await db.activityLog.findFirst({
      where: { id: draftId, taskId: null, projectId, action: WEEKLY_REVIEW_ACTION },
      select: { metadata: true },
    }));
  const review = row && parse<ReviewMetadata>(row.metadata);
  if (!goal || !review?.draft) {
    throw new AppError(404, '組み直しの案が見つかりません', 'reschedule_not_found');
  }
  if (await isApplied(db, projectId, draftId)) throw alreadyApplied();
  if (isExpired(review, now)) {
    throw new ConflictError('案の有効期間が過ぎたため、何も変更していません', 'reschedule_expired');
  }
  const { changes } = review.draft;
  await applyInTransaction(db, projectId, goal.workspaceId, draftId, changes);
  await followUp(changes);
  return { applied: changes.length };
}

// NOTE: Confirmations run one after another so a second click is answered as
// "already applied" instead of contending for the SQLite write lock.
let confirmQueue: Promise<unknown> = Promise.resolve();

/**
 * Apply a draft the person confirmed. The dates come from the saved draft, never
 * from the caller.
 *
 * @param projectId - Goal id / ゴールのID
 * @param draftId - Draft id / 案のID
 * @param now - Current time / 現在時刻
 * @param db - Prisma client / 省略時は共有クライアント
 * @returns Number of tasks changed / 変更したタスク数
 * @throws {AppError} Unknown, expired, already applied or outdated draft / 案が使えない場合
 */
export function confirmDraft(
  projectId: number,
  draftId: number,
  now: Date,
  db: Client = sharedClient,
): Promise<{ applied: number }> {
  const next = confirmQueue.then(() => confirm(projectId, draftId, now, db));
  confirmQueue = next.catch(() => {});
  return next;
}
