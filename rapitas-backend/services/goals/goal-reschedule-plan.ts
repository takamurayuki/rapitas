/**
 * goal-reschedule-plan
 *
 * Pure date rules of the weekly goal review: when it runs and how the overdue
 * goal tasks are re-spread. Not responsible for reading, saving or applying.
 */
import { getWeekStart } from './goal-reflection';

const DAY_MS = 24 * 60 * 60 * 1000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const FRIDAY = 5;
const REVIEW_HOUR = 9;

/** An unfinished, person-run goal task that has a due date. */
export interface PlanTask {
  id: number;
  title: string;
  dueDate: Date;
}

/** One proposed due-date change (ISO instants). */
export interface RescheduleChange {
  taskId: number;
  title: string;
  from: string;
  to: string;
}

/** The draft the person can confirm. */
export interface ReschedulePlan {
  changes: RescheduleChange[];
  /** Local midnight of the last day of the plan (ISO). */
  endDate: string;
  /** True when no future due date existed, so the end was newly made up. */
  endIsNew: boolean;
}

/** Local calendar day as a number, independent of daylight saving. */
const dayNumber = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS;

/** Local midnight `offset` days after `date`. */
const dayAfter = (date: Date, offset: number) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);

/**
 * Whether the weekly review may run: Friday 09:00 to Sunday night, Asia/Tokyo.
 *
 * @param now - Current instant / 現在時刻
 * @returns True inside the window / 点検の時間帯なら true
 */
export function isReviewWindow(now: Date): boolean {
  const jst = new Date(now.getTime() + JST_OFFSET_MS);
  const dow = jst.getUTCDay();
  if (dow === FRIDAY) return jst.getUTCHours() >= REVIEW_HOUR;
  return dow === 6 || dow === 0;
}

/**
 * Monday 00:00 Asia/Tokyo of the week containing `now`.
 *
 * @param now - Current instant / 現在時刻
 * @returns Start of the week / 週の開始時刻
 */
export function weekStartInstant(now: Date): Date {
  return new Date(`${getWeekStart(now)}T00:00:00+09:00`);
}

/**
 * Re-spread dated tasks up to the latest future due date (or one per day from
 * today when there is none). A task that is not overdue never moves later.
 *
 * @param now - Current time (local days are used) / 現在時刻
 * @param tasks - Unfinished dated tasks / 期限のある未完了タスク
 * @param milestoneDueDates - Due dates of milestones not reached / 未達の節目の期限
 * @returns The draft, or null when nothing is overdue / 超過が無ければ null
 */
export function planReschedule(
  now: Date,
  tasks: PlanTask[],
  milestoneDueDates: Date[],
): ReschedulePlan | null {
  const today = dayNumber(now);
  const ordered = [...tasks].sort(
    (a, b) => a.dueDate.getTime() - b.dueDate.getTime() || a.id - b.id,
  );
  if (!ordered.some((t) => dayNumber(t.dueDate) < today)) return null;

  const future = [...ordered.map((t) => t.dueDate), ...milestoneDueDates]
    .map(dayNumber)
    .filter((d) => d >= today);
  const endOffset = future.length > 0 ? Math.max(...future) - today : null;

  const changes: RescheduleChange[] = [];
  ordered.forEach((task, i) => {
    const offset = endOffset === null ? i : Math.floor(((i + 1) * endOffset) / ordered.length);
    const current = dayNumber(task.dueDate) - today;
    const target = current < 0 ? offset : Math.min(current, offset);
    if (target === current) return;
    const next = dayAfter(now, target);
    // Only the day changes: a date saved as UTC midnight must not shift when shown.
    const from = task.dueDate;
    next.setHours(from.getHours(), from.getMinutes(), from.getSeconds(), from.getMilliseconds());
    changes.push({
      taskId: task.id,
      title: task.title,
      from: from.toISOString(),
      to: next.toISOString(),
    });
  });
  return {
    changes,
    endDate: dayAfter(now, endOffset ?? ordered.length - 1).toISOString(),
    endIsNew: endOffset === null,
  };
}
