/**
 * app-metrics-operations
 *
 * Operation metrics (4-6 and 8): cancelled or deleted auto-filed tasks, the person's
 * answers and waits, and days the app was used. Not responsible for the goal
 * metrics or the knowledge comparison.
 */
import { createLogger } from '../../config/logger';
import { weekKey } from '../reporting/bounce-weekly/week-window';
import { SCREEN_MOCK_CAUSES } from '../workflow/screen-mock/screen-mock-question';
import { ANSWER_RECORD_CAPABILITY } from './answer-records/answer-record-types';
import { DELETED_STATUS, readDeletedTasks } from './app-metrics-deleted';
import {
  inRange,
  ratio,
  type AppMetricsDb,
  type OperationMetrics,
  type WeekWindow,
} from './app-metrics-shared';

const log = createLogger('services:app-metrics');

const AUTO_FILED_PREFIXES = ['[Bug]', '[Concern]', '[Security]'];
/** Answers given on the screen leave a transition but no answer record. */
const SCREEN_ANSWER_CAUSES: string[] = [
  SCREEN_MOCK_CAUSES.chosen,
  SCREEN_MOCK_CAUSES.resultConfirmed,
  SCREEN_MOCK_CAUSES.resultFix,
];

interface HumanAnswer {
  createdAt: Date;
  answeredAt: number;
  pauseTransitionId: number | null;
}

/** The record's answer, only when a person gave it. */
function humanAnswer(row: { createdAt: Date; resultJson: string | null }): HumanAnswer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.resultJson ?? 'null');
  } catch (err) {
    log.warn({ err }, '[app-metrics] Skipped an answer record with unreadable JSON');
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log.warn('[app-metrics] Skipped an answer record without an object body');
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.answeredBy !== 'human') return null;
  return {
    createdAt: row.createdAt,
    answeredAt: Date.parse(String(record.answeredAt)),
    pauseTransitionId:
      typeof record.pauseTransitionId === 'number' ? record.pauseTransitionId : null,
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Count the operation metrics of every week.
 *
 * @param db - Database client / DBクライアント
 * @param weeks - Weeks, oldest first, at least one / 古い順の週
 * @returns Metrics in the same order / 同じ順の指標
 */
export async function computeOperationMetrics(
  db: AppMetricsDb,
  weeks: WeekWindow[],
): Promise<OperationMetrics[]> {
  const since = { gte: weeks[0]!.start };
  const [liveCreated, liveCompleted, deleted, records, screenAnswers, views] = await Promise.all([
    db.task.findMany({
      where: { createdAt: since },
      select: { createdAt: true, title: true, status: true },
    }),
    db.task.findMany({ where: { completedAt: since }, select: { completedAt: true } }),
    readDeletedTasks(db, weeks[0]!.start),
    db.assistantAction.findMany({
      where: { capabilityId: ANSWER_RECORD_CAPABILITY, createdAt: since },
      select: { createdAt: true, resultJson: true },
    }),
    db.workflowTransition.findMany({
      where: { cause: { in: SCREEN_ANSWER_CAUSES }, createdAt: since },
      select: { createdAt: true },
    }),
    db.userBehavior.findMany({
      where: { actionType: 'page_viewed', createdAt: since },
      select: { createdAt: true },
    }),
  ]);
  // NOTE: Trash rows join the live ones. A bogus filing is deleted, not cancelled,
  // and old finished tasks are pruned, so live rows alone undercount both.
  const created = [...liveCreated, ...deleted];
  const completed = [...liveCompleted, ...deleted.filter((t) => t.completedAt !== null)];
  const answers = records.map(humanAnswer).filter((a): a is HumanAnswer => a !== null);
  // No date floor: a pause may be older than the week its answer arrived in.
  const pauses = await db.workflowTransition.findMany({
    where: {
      id: { in: answers.flatMap((a) => (a.pauseTransitionId ? [a.pauseTransitionId] : [])) },
    },
    select: { id: true, createdAt: true },
  });
  const pausedAt = new Map(pauses.map((p) => [p.id, p.createdAt.getTime()]));

  return weeks.map(({ start, end }) => {
    const within = (at: Date | null) => inRange(at, start, end);
    const autoFiled = created.filter(
      (t) => within(t.createdAt) && AUTO_FILED_PREFIXES.some((p) => t.title.startsWith(p)),
    );
    const human = answers.filter((a) => within(a.createdAt));
    const waits = human.flatMap((a) => {
      const paused = pausedAt.get(a.pauseTransitionId ?? -1);
      const minutes = paused === undefined ? NaN : (a.answeredAt - paused) / 60_000;
      return Number.isFinite(minutes) ? [minutes] : [];
    });
    return {
      autoFiledCancelRate: ratio(
        autoFiled.filter((t) => t.status === 'cancelled' || t.status === DELETED_STATUS).length,
        autoFiled.length,
      ),
      humanAnswersPerCompleted: ratio(
        human.length + screenAnswers.filter((s) => within(s.createdAt)).length,
        completed.filter((t) => within(t.completedAt)).length,
      ),
      humanWaitMinutesMedian: median(waits),
      activeDays: new Set(views.filter((v) => within(v.createdAt)).map((v) => weekKey(v.createdAt)))
        .size,
    };
  });
}
