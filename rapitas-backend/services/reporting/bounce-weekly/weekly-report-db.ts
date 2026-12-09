/**
 * weekly-report-db
 *
 * Reads what one week's report needs from the database and the cycle log.
 * Read-only; no relation filters (they scan the whole table). Not responsible
 * for counting or storing.
 */
import { access } from 'node:fs/promises';
import { prisma } from '../../../config/database';
import { readCycleEventsFrom } from '../../assistant/status/cycle-log-reader';
import { getCycleLogFilePath } from '../../observability/cycle-event-logger';
import { parseMeta } from '../../self-improvement/learning-effect/rejection-kind';
import { BOUNCE_CAUSES, FOLLOW_UP_CAUSE } from './bounce-group-rules';
import { PAST_IMPROVEMENTS, resolveImprovements, type ReportTask } from './improvement-catalog';
import { AUTO_MERGE_CAUSES, EFFECT_THRESHOLD, mergedAtOf } from './improvement-effect';
import {
  CONFLICT_FILED_CAUSE,
  PUBLISH_STOP_CAUSES,
  TIMEOUT_CAUSE,
  localDaysBetween,
  type Deferral,
  type MetricInput,
} from './improvement-metrics';
import { DAY_MS, WEEK_MS } from './week-window';
import type { ReportRow } from './weekly-bounce-table';

const WINDOW_MS = EFFECT_THRESHOLD.windowDays * DAY_MS;
// Postgres `contains` is case sensitive; full-width forms are listed as unset.
const LABEL_NEEDLES = ['improve', 'Improve', 'IMPROVE', 'ｉｍｐｒｏｖｅ', 'Ｉｍｐｒｏｖｅ'];

const TASK_SELECT = {
  id: true,
  title: true,
  labels: true,
  startedAt: true,
  completedAt: true,
} as const;
const ROW_SELECT = {
  id: true,
  taskId: true,
  cause: true,
  createdAt: true,
  fromStatus: true,
  toStatus: true,
  metadata: true,
} as const;

type StoredRow = Omit<ReportRow, 'meta'> & { metadata: unknown };

const toRow = ({ metadata, ...row }: StoredRow): ReportRow => ({
  ...row,
  meta: parseMeta(metadata),
});

/** Parallel refusals and the days that have a log, for the compared periods only. */
async function readDeferrals(
  periods: ReadonlyArray<{ from: Date; to: Date }>,
): Promise<{ deferrals: Deferral[] | null; loggedDays: Set<string> }> {
  const days = [...new Set(periods.flatMap((p) => localDaysBetween(p.from, p.to)))].sort();
  const loggedDays = new Set<string>();
  const paths: string[] = [];
  for (const day of days) {
    const path = getCycleLogFilePath(day);
    try {
      await access(path);
      loggedDays.add(day);
      paths.push(path);
    } catch {
      // A day without a file leaves its numbers unavailable.
    }
  }
  if (paths.length === 0) return { deferrals: [], loggedDays };
  const since = new Date(Math.min(...periods.map((p) => p.from.getTime())));
  const events = await readCycleEventsFrom(paths, since, ['task.deferred']);
  const deferrals =
    events &&
    events.flatMap((e) =>
      e.cause === 'parallel_rejected' && typeof e.task === 'number'
        ? [{ taskId: e.task, at: new Date(e.t) }]
        : [],
    );
  return { deferrals, loggedDays };
}

/**
 * Read the records of one week's report.
 *
 * @param weekStart - Monday 00:00 JST / 週の開始時刻
 * @returns Rows, tasks and cycle-log refusals / 遷移・タスク・見送り
 * @throws When a database read fails / 読み取りに失敗した場合
 */
export async function readReportSource(weekStart: Date): Promise<MetricInput> {
  const asOf = new Date(weekStart.getTime() + WEEK_MS);
  const candidates: ReportTask[] = await prisma.task.findMany({
    where: {
      OR: [
        { id: { in: PAST_IMPROVEMENTS.map((e) => e.taskId) } },
        ...LABEL_NEEDLES.map((needle) => ({ labels: { contains: needle } })),
      ],
    },
    select: TASK_SELECT,
  });
  const merges = (
    await prisma.workflowTransition.findMany({
      where: { taskId: { in: candidates.map((t) => t.id) }, cause: { in: [...AUTO_MERGE_CAUSES] } },
      select: ROW_SELECT,
    })
  ).map(toRow);

  const known: MetricInput = {
    rows: merges,
    tasks: candidates,
    deferrals: [],
    loggedDays: new Set(),
    recordStartAt: null,
  };
  const compared = resolveImprovements(candidates).targets.flatMap((target) => {
    const merge = mergedAtOf(target.taskId, known, asOf);
    if (!merge) return [];
    const at = merge.at.getTime();
    return [{ target, from: new Date(at - WINDOW_MS), to: new Date(at + WINDOW_MS) }];
  });
  // The week and the four before it, widened to the oldest compared period.
  const from = new Date(
    Math.min(weekStart.getTime() - 4 * WEEK_MS, ...compared.map((c) => c.from.getTime())),
  );

  const ranged = await prisma.workflowTransition.findMany({
    where: {
      createdAt: { gte: from, lt: asOf },
      OR: [
        {
          cause: {
            in: [
              ...BOUNCE_CAUSES,
              FOLLOW_UP_CAUSE,
              TIMEOUT_CAUSE,
              CONFLICT_FILED_CAUSE,
              ...PUBLISH_STOP_CAUSES,
              ...AUTO_MERGE_CAUSES,
            ],
          },
        },
        { toStatus: 'completed' },
        { metadata: { contains: '"taskStatusTo":"blocked"' } },
      ],
    },
    select: ROW_SELECT,
  });
  const completed: ReportTask[] = await prisma.task.findMany({
    where: { completedAt: { gte: from, lt: asOf } },
    select: TASK_SELECT,
  });
  const oldest = await prisma.workflowTransition.findFirst({
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  });

  const refusalPeriods = compared
    .filter((c) => c.target.metrics.includes('parallel_deferred'))
    .map((c) => ({ from: c.from, to: c.to < asOf ? c.to : asOf }));

  return {
    rows: [...new Map([...merges, ...ranged.map(toRow)].map((r) => [r.id, r])).values()],
    tasks: [...new Map([...completed, ...candidates].map((t) => [t.id, t])).values()],
    recordStartAt: oldest?.createdAt ?? null,
    ...(await readDeferrals(refusalPeriods)),
  };
}
