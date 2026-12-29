/**
 * goal-weekly-review
 *
 * Once a week, tells the person how each goal they run themselves is going and,
 * when tasks are overdue, saves a draft that re-spreads the due dates. A goal
 * with study kinds also gets one line per kind with the latest score. Never
 * changes a task: applying the draft is goal-reschedule-confirm's job.
 */
import { createLogger } from '../../config/logger';
import { isHumanTask } from './goal-task-notice';
import { getWeekStart } from './goal-reflection';
import {
  isReviewWindow,
  planReschedule,
  weekStartInstant,
  type ReschedulePlan,
} from './goal-reschedule-plan';
import { isRecord, isStudyInt, parseStoredList, type StudyKind } from './goal-study-config';
import { summarizeStudy } from './goal-study-summary';

const log = createLogger('services:goals:goal-weekly-review');

const REVIEW_TYPE = 'goal_weekly_review';
// Same limit as the other goal notices: the bell cuts the message at two lines.
const NAME_LIMIT = 15;

/** A parent task of a goal. */
export interface ReviewTask {
  id: number;
  title: string;
  status: string;
  parentId: number | null;
  agentExecutable: boolean;
  dueDate: Date | null;
  completedAt: Date | null;
  theme: { isDevelopment: boolean; workingDirectory: string | null } | null;
}

/** A goal that has no weekly record yet. */
export interface ReviewGoal {
  id: number;
  name: string;
  workspaceId: number | null;
  tasks: ReviewTask[];
  milestones: Array<{ status: string; dueDate: Date | null }>;
  studyConfig?: { kindsJson: string } | null;
  studyResults?: Array<{ id: number; kindId: string; score: number; solvedOn: string }>;
}

/** What one weekly record holds; `draft` exists only when something is overdue. */
export interface ReviewMetadata {
  weekStart: string;
  overdueCount: number;
  completedCount: number;
  draft?: ReschedulePlan;
}

/** Reads and weekly records; injected so tests need no database. */
export interface WeeklyReviewStore {
  /** Goals with an unfinished parent task and no record since `since`. */
  loadUnreviewedGoals(since: Date): Promise<ReviewGoal[]>;
  record(
    goalId: number,
    workspaceId: number | null,
    metadata: ReviewMetadata,
    createdAt: Date,
  ): Promise<number>;
  hasNoticeSince(type: string, link: string, since: Date): Promise<boolean>;
  release(recordId: number): Promise<void>;
}

/** Notification writer; defaults to createNotification. */
export type ReviewNotify = (params: {
  type: typeof REVIEW_TYPE;
  title: string;
  message: string;
  link?: string;
  metadata?: Record<string, unknown>;
}) => Promise<unknown>;

interface Deps {
  /** Prisma client for the default store. */
  db?: unknown;
  store?: WeeklyReviewStore;
  notify?: ReviewNotify;
}

function shorten(name: string): string {
  // Counted in code points so a surrogate pair is never cut in half.
  const chars = Array.from(name);
  return chars.length > NAME_LIMIT ? `${chars.slice(0, NAME_LIMIT).join('')}…` : name;
}

/** The week's numbers and draft, or null when the person has nothing left to do. */
function reviewOf(goal: ReviewGoal, now: Date): ReviewMetadata | null {
  const own = goal.tasks.filter((t) => t.parentId === null && isHumanTask(t));
  const open = own.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  if (open.length === 0) return null;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const since = weekStartInstant(now);
  const dated = open.flatMap((t) =>
    t.dueDate ? [{ id: t.id, title: t.title, dueDate: t.dueDate }] : [],
  );
  const draft = planReschedule(
    now,
    dated,
    goal.milestones.flatMap((m) => (m.status !== 'reached' && m.dueDate ? [m.dueDate] : [])),
  );
  return {
    weekStart: getWeekStart(now),
    overdueCount: dated.filter((t) => t.dueDate < today).length,
    completedCount: own.filter(
      (t) => t.status === 'done' && t.completedAt !== null && t.completedAt >= since,
    ).length,
    ...(draft ? { draft } : {}),
  };
}

function isStudyKind(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    isStudyInt(value.passingScore, 0)
  );
}

/** One line per study kind, or none when the stored config cannot be read. */
function studyLines(goal: ReviewGoal): string[] {
  if (!goal.studyConfig) return [];
  try {
    const kinds = parseStoredList<StudyKind>(goal.studyConfig.kindsJson);
    // A broken element would otherwise be announced as "undefined: ...".
    if (!kinds.every(isStudyKind)) throw new Error('Stored study kind is malformed');
    const results = (goal.studyResults ?? []).map((r) => ({ ...r, taskId: null, mistakes: [] }));
    return summarizeStudy({ kinds, fields: [] }, results).map((kind) => {
      const name = kind.name.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ');
      const latest = kind.recent[0];
      const score = latest ? `直近${latest.score}点` : kind.statusText;
      return `${name}: ${score}（合格ライン${kind.passingScore}点）`;
    });
  } catch (err) {
    log.error(
      { err, goalId: goal.id },
      '[goal-weekly-review] Unreadable study data; lines omitted',
    );
    return [];
  }
}

async function sendReview(
  goal: ReviewGoal,
  now: Date,
  store: WeeklyReviewStore,
  notify: ReviewNotify,
): Promise<void> {
  const review = reviewOf(goal, now);
  if (!review) return;
  const link = `/goals/detail?id=${goal.id}`;
  const since = new Date();
  // Built before recording: a throw after it would lose the week's notice.
  const lines = studyLines(goal);
  // Recorded before sending: a crash in between loses one notice, never doubles it.
  const recordId = await store.record(goal.id, goal.workspaceId, review, now);
  const summary = `「${shorten(goal.name)}」期限を過ぎた未完了${review.overdueCount}件、今週の完了${review.completedCount}件。`;
  try {
    await notify({
      type: REVIEW_TYPE,
      title: '今週の振り返り',
      message: [review.draft ? `${summary}組み直しの案を確認できます` : summary, ...lines].join(
        '\n',
      ),
      link,
      metadata: {
        goalId: goal.id,
        overdueCount: review.overdueCount,
        completedCount: review.completedCount,
      },
    });
  } catch (err) {
    // createNotification can fail after the row was written (broadcast); keep the record then.
    // A failing lookup also keeps it: at most one send matters more than a retry.
    if (!(await store.hasNoticeSince(REVIEW_TYPE, link, since))) await store.release(recordId);
    throw err;
  }
}

async function checkGoals(now: Date, deps: Deps): Promise<void> {
  let store: WeeklyReviewStore;
  let goals: ReviewGoal[];
  try {
    store =
      deps.store ??
      (await (await import('./goal-weekly-review-store')).createPrismaWeeklyReviewStore(deps.db));
    goals = await store.loadUnreviewedGoals(weekStartInstant(now));
  } catch (err) {
    log.error({ err }, '[goal-weekly-review] Failed to read goals; nothing created');
    return;
  }
  const notify: ReviewNotify =
    deps.notify ??
    (async (params) =>
      (await import('../communication/notification-service')).createNotification(params));
  for (const goal of goals) {
    try {
      await sendReview(goal, now, store, notify);
    } catch (err) {
      log.error({ err, goalId: goal.id }, '[goal-weekly-review] Failed for goal; continuing');
    }
  }
}

// NOTE: The weekly record is a read followed by a write without a unique key, so
// checks run one after another (the backend is a single process).
let reviewQueue: Promise<void> = Promise.resolve();

/**
 * Send this week's review of every goal that has none yet. Does nothing outside
 * the review window (Friday 09:00 to Sunday, JST). Never throws.
 *
 * @param now - Current time / 現在時刻
 * @param deps - Optional database, store and notifier / 差し替え可能な依存
 */
export function sendGoalWeeklyReviews(now: Date, deps: Deps = {}): Promise<void> {
  if (!isReviewWindow(now)) return Promise.resolve();
  const next = reviewQueue.then(() => checkGoals(now, deps));
  reviewQueue = next.catch(() => {});
  return next;
}
