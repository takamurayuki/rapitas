/**
 * app-metrics-shared
 *
 * Types and small pure helpers shared by the app metrics. Not responsible for
 * reading or counting anything.
 */
import type { prisma } from '../../config/database';

/** The part of the Prisma client the app metrics read. */
export type AppMetricsDb = Pick<
  typeof prisma,
  | 'milestone'
  | 'task'
  | 'pomodoroSession'
  | 'goalStudyResult'
  | 'assistantAction'
  | 'workflowTransition'
  | 'userBehavior'
  | 'deletedTask'
>;

/** One week, half-open: `start` is in it, `end` is not. */
export interface WeekWindow {
  start: Date;
  end: Date;
}

/** A rate with its parts; `value` is null when the denominator is 0. */
export interface Ratio {
  value: number | null;
  numerator: number;
  denominator: number;
}

/** The stored knowledge-reuse comparison figures, as they are. */
export interface KnowledgeEffect {
  effectSize: number | null;
  intervalOrPValue: string | null;
  pairedN: number;
}

export interface GoalMetrics {
  milestoneOnTimeRate: Ratio;
  stallResumeRate: Ratio;
  studyResultWeeks: number;
}

export interface OperationMetrics {
  autoFiledCancelRate: Ratio;
  humanAnswersPerCompleted: Ratio;
  humanWaitMinutesMedian: number | null;
  activeDays: number;
}

export interface AppMetricsWeek {
  /** Monday of the week in Japan time, YYYY-MM-DD. */
  weekStart: string;
  /** ISO time of the next Monday 00:00 Japan time. */
  weekEnd: string;
  metrics: GoalMetrics & OperationMetrics & { knowledgeEffect: KnowledgeEffect | null };
}

export interface AppMetricsResult {
  /** Oldest week first. */
  weeks: AppMetricsWeek[];
}

/**
 * Build a rate.
 *
 * @param numerator - Matching count / 分子
 * @param denominator - Population count / 分母
 * @returns The rate, null valued for an empty population / 割合
 */
export function ratio(numerator: number, denominator: number): Ratio {
  return { value: denominator === 0 ? null : numerator / denominator, numerator, denominator };
}

/**
 * Whether an instant falls in [from, to).
 *
 * @param at - Instant, or null / 時刻
 * @param from - Inclusive start / 開始(含む)
 * @param to - Exclusive end / 終了(含まない)
 * @returns False for null / null は false
 */
export function inRange(at: Date | null, from: Date, to: Date): boolean {
  return !!at && at >= from && at < to;
}
