/**
 * watch-metrics-db
 *
 * The DB-derived watch numbers (task 1651): completions, bounces, waits on a
 * human, the supervisor's manual operations and the diff-review fail rate.
 * Read-only. The pure functions re-apply every condition themselves instead of
 * trusting the query's `where`.
 */
import { prisma } from '../../../config/database';
import { BOUNCE_CAUSES } from '../../self-improvement/loop-metrics';
import {
  DAY_MS,
  WINDOW_COUNT,
  countByWindow,
  windowIndex,
  zeroSeries,
  type Series,
} from './watch-metrics-trend';

/** A WorkflowTransition row as the aggregations read it. */
export interface WatchTransition {
  id?: number;
  taskId: number;
  fromStatus: string | null;
  toStatus: string;
  actor: string;
  cause: string;
  createdAt: Date;
}

export type ManualGroup = 'answer' | 'fix' | 'plan' | 'retry';

/*
 * Every actor=user cause belongs to exactly one group, so the groups always sum
 * to the total. A cause not listed here is a state fix ('fix'): e.g.
 * manual_status_change, manual_block_batch, halt / park release, budget override.
 */
const MANUAL_GROUP_BY_CAUSE = new Map<string, ManualGroup>(
  Object.entries({
    question_resolved: 'answer',
    intake_question_answered: 'answer',
    task_fit_split_declined: 'answer',
    plan_revision_requested: 'plan',
    manual_plan_approved: 'plan',
    manual_plan_rejected: 'plan',
    plan_decision_override: 'plan',
    adversarial_review_hold_resolved: 'plan',
    adversarial_review_override_refused: 'plan',
    adversarial_review_failed: 'plan',
    verify_review_override_advanced: 'plan',
    task_retried: 'retry',
    manual_execution_stop_revert: 'retry',
    manual_execution_stop_withdraw: 'retry',
  } satisfies Record<string, ManualGroup>),
);

/** Answers adopted automatically are not a manual operation (task 1654). */
const AUTO_ADOPTED_CAUSE = 'question_auto_adopted';

export interface BounceSummary {
  total: Series;
  byCause: Record<string, Series>;
}

export interface ManualSummary {
  total: Series;
  byGroup: Record<ManualGroup, Series>;
}

export interface HumanWaitSummary {
  ms: Series;
  count: Series;
  /** Waits that were left without a row saying so; their length is unknown. */
  unclosed: number;
}

export interface JurySummary {
  fail: Series;
  judged: Series;
}

/**
 * Completed tasks per window, by Task.completedAt. Transition rows are not used,
 * so a held completed → completed row never counts.
 *
 * @param tasks - Task rows / タスク行
 * @param now - Anchor time / 基準時刻
 * @returns Counts, newest first / 窓ごとの完了件数
 */
export function countCompleted(
  tasks: Array<{ status: string; completedAt: Date | null }>,
  now: Date,
): Series {
  return countByWindow(
    tasks.filter((t) => t.status === 'done' || t.status === 'completed').map((t) => t.completedAt),
    now,
  );
}

/**
 * Bounce rows per window, total and per BOUNCE_CAUSES cause.
 *
 * @param rows - Transition rows / 遷移行
 * @param now - Anchor time / 基準時刻
 * @returns Totals and breakdown / 合計と種類別
 */
export function countBounces(rows: WatchTransition[], now: Date): BounceSummary {
  const total = zeroSeries();
  // A Map, so a cause named like an object member is never mistaken for a bounce.
  const byCause = new Map<string, Series>(BOUNCE_CAUSES.map((c) => [c, zeroSeries()]));
  for (const row of rows) {
    const series = byCause.get(row.cause);
    const i = windowIndex(row.createdAt, now);
    if (!series || i === null) continue;
    total[i]!++;
    series[i]!++;
  }
  return { total, byCause: Object.fromEntries(byCause) };
}

/**
 * Manual operations of the supervisor: actor=user rows, split into four groups.
 *
 * @param rows - Transition rows / 遷移行
 * @param now - Anchor time / 基準時刻
 * @returns Totals and breakdown / 合計と内訳
 */
export function countManualOperations(rows: WatchTransition[], now: Date): ManualSummary {
  const total = zeroSeries();
  const byGroup: ManualSummary['byGroup'] = {
    answer: zeroSeries(),
    fix: zeroSeries(),
    plan: zeroSeries(),
    retry: zeroSeries(),
  };
  for (const row of rows) {
    if (row.actor !== 'user' || row.cause === AUTO_ADOPTED_CAUSE) continue;
    const i = windowIndex(row.createdAt, now);
    if (i === null) continue;
    total[i]!++;
    byGroup[MANUAL_GROUP_BY_CAUSE.get(row.cause) ?? 'fix'][i]!++;
  }
  return { total, byGroup };
}

/**
 * Time spent in awaiting_question, clipped to each window. A wait starts at the
 * first row into the status (later rows with the same toStatus do not restart
 * it) and ends at the first row leaving it.
 *
 * @param rows - Rows into or out of awaiting_question, any age / 待ちの出入りの行
 * @param waitingTaskIds - Tasks waiting right now / 今も待っているタスク
 * @param now - Anchor time / 基準時刻
 * @returns Time and count per window / 窓ごとの時間と件数
 */
export function summarizeHumanWait(
  rows: WatchTransition[],
  waitingTaskIds: ReadonlySet<number>,
  now: Date,
): HumanWaitSummary {
  const ordered = [...rows].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id ?? 0) - (b.id ?? 0),
  );
  const open = new Map<number, number>();
  const intervals: Array<[number, number]> = [];
  for (const row of ordered) {
    const started = open.get(row.taskId);
    if (row.toStatus === 'awaiting_question') {
      if (started === undefined) open.set(row.taskId, row.createdAt.getTime());
    } else if (row.fromStatus === 'awaiting_question' && started !== undefined) {
      intervals.push([started, row.createdAt.getTime()]);
      open.delete(row.taskId);
    }
  }
  let unclosed = 0;
  for (const [taskId, started] of open) {
    if (waitingTaskIds.has(taskId)) intervals.push([started, now.getTime()]);
    else unclosed++;
  }

  const ms = zeroSeries();
  const count = zeroSeries();
  for (const [start, end] of intervals) {
    for (let i = 0; i < WINDOW_COUNT; i++) {
      const to = now.getTime() - i * DAY_MS;
      const overlap = Math.min(end, to) - Math.max(start, to - DAY_MS);
      // An instant answer has no length but still was one wait.
      const instant = start === end && windowIndex(new Date(start), now) === i;
      if (overlap <= 0 && !instant) continue;
      ms[i]! += Math.max(0, overlap);
      count[i]!++;
    }
  }
  return { ms, count, unclosed };
}

/**
 * Fail and judged counts of the independent diff review. Only reviews that
 * reached a pass or fail verdict and were not discarded form the denominator.
 *
 * @param runs - JuryReviewRun rows / 陪審の実行行
 * @param now - Anchor time / 基準時刻
 * @returns Fail and judged per window / 窓ごとの不合格と判定件数
 */
export function summarizeJury(
  runs: Array<{ status: string; verdict: string | null; finishedAt: Date | null }>,
  now: Date,
): JurySummary {
  const judged = runs.filter(
    (r) => r.status !== 'discarded_stale' && (r.verdict === 'pass' || r.verdict === 'fail'),
  );
  return {
    fail: countByWindow(
      judged.filter((r) => r.verdict === 'fail').map((r) => r.finishedAt),
      now,
    ),
    judged: countByWindow(
      judged.map((r) => r.finishedAt),
      now,
    ),
  };
}

const rangeStart = (now: Date) => new Date(now.getTime() - WINDOW_COUNT * DAY_MS);

const TRANSITION_SELECT = {
  id: true,
  taskId: true,
  fromStatus: true,
  toStatus: true,
  actor: true,
  cause: true,
  createdAt: true,
} as const;

/** Read completions of the four windows. */
export async function loadCompleted(now: Date): Promise<Series> {
  const tasks = await prisma.task.findMany({
    where: {
      status: { in: ['done', 'completed'] },
      completedAt: { gte: rangeStart(now), lte: now },
    },
    select: { status: true, completedAt: true },
  });
  return countCompleted(tasks, now);
}

/** Read bounce rows of the four windows. */
export async function loadBounces(now: Date): Promise<BounceSummary> {
  const rows = await prisma.workflowTransition.findMany({
    where: { cause: { in: [...BOUNCE_CAUSES] }, createdAt: { gte: rangeStart(now), lte: now } },
    select: TRANSITION_SELECT,
  });
  return countBounces(rows, now);
}

/** Read user-driven rows of the four windows. */
export async function loadManualOperations(now: Date): Promise<ManualSummary> {
  const rows = await prisma.workflowTransition.findMany({
    where: { actor: 'user', createdAt: { gte: rangeStart(now), lte: now } },
    select: TRANSITION_SELECT,
  });
  return countManualOperations(rows, now);
}

/** Read the waits on a human. */
export async function loadHumanWait(now: Date): Promise<HumanWaitSummary> {
  // No lower bound: a wait that began before the range may still be running in it.
  const rows = await prisma.workflowTransition.findMany({
    where: {
      OR: [{ toStatus: 'awaiting_question' }, { fromStatus: 'awaiting_question' }],
      createdAt: { lte: now },
    },
    select: TRANSITION_SELECT,
  });
  const waiting = await prisma.task.findMany({
    where: { workflowStatus: 'awaiting_question', status: { notIn: ['done', 'cancelled'] } },
    select: { id: true, workflowStatus: true },
  });
  const ids = waiting.filter((t) => t.workflowStatus === 'awaiting_question').map((t) => t.id);
  return summarizeHumanWait(rows, new Set(ids), now);
}

/** Read the diff reviews finished in the four windows. */
export async function loadJury(now: Date): Promise<JurySummary> {
  const runs = await prisma.juryReviewRun.findMany({
    where: { finishedAt: { gte: rangeStart(now), lte: now } },
    select: { status: true, verdict: true, finishedAt: true },
  });
  return summarizeJury(runs, now);
}
