/**
 * weekly-report-service
 *
 * The only writer of the weekly bounce report: builds it and keeps one
 * Notification row per week (the title carries the week). Same-week writes are
 * serialized in this process, which is the only one that writes.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import type { MetricInput } from './improvement-metrics';
import { lastEndedWeek, weekKey } from './week-window';
import { buildWeeklyReport, type WeeklyReport } from './weekly-report-core';
import { readReportSource } from './weekly-report-db';

const log = createLogger('reporting:bounce-weekly');

export const REPORT_TYPE = 'bounce_weekly_report';

export interface ReportStore {
  find(title: string): Promise<{ id: number; metadata: string | null } | null>;
  create(data: { title: string; message: string; metadata: string }): Promise<void>;
  update(id: number, data: { message: string; metadata: string }): Promise<void>;
}

export interface ReportDeps {
  read: (weekStart: Date) => Promise<MetricInput>;
  store: ReportStore;
  now: () => Date;
}

const notificationStore: ReportStore = {
  find: (title) =>
    prisma.notification.findFirst({
      where: { type: REPORT_TYPE, title },
      select: { id: true, metadata: true },
    }),
  create: async (data) => {
    await prisma.notification.create({ data: { type: REPORT_TYPE, ...data } });
  },
  update: async (id, data) => {
    await prisma.notification.update({ where: { id }, data });
  },
};

const DEFAULT_DEPS: ReportDeps = {
  read: readReportSource,
  store: notificationStore,
  now: () => new Date(),
};

const reportTitle = (weekStart: Date) => `差し戻し週次レポート ${weekKey(weekStart)}`;

function storedReport(metadata: string | null | undefined): WeeklyReport | null {
  try {
    return (JSON.parse(metadata ?? '') as { report?: WeeklyReport }).report ?? null;
  } catch {
    return null;
  }
}

const chains = new Map<string, Promise<unknown>>();

/** Run jobs of one week one after another, so check-then-write cannot interleave. */
function serialized<T>(key: string, job: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(job);
  chains.set(key, next);
  const release = () => {
    if (chains.get(key) === next) chains.delete(key);
  };
  void next.then(release, release);
  return next;
}

/**
 * Build and store one week's report.
 *
 * @param weekStart - Monday 00:00 JST / 週の開始時刻
 * @param options - overwrite: rebuild even when a report exists / 作り直すか
 * @param deps - Reader, store and clock / 差し替え用
 * @returns True when a report was written / 書いたら true
 * @throws When reading or storing fails; nothing partial is left / 失敗した場合
 */
export function generateWeeklyReport(
  weekStart: Date,
  options: { overwrite: boolean },
  deps: ReportDeps = DEFAULT_DEPS,
): Promise<boolean> {
  const title = reportTitle(weekStart);
  return serialized(title, async () => {
    const existing = await deps.store.find(title);
    if (!options.overwrite && storedReport(existing?.metadata)) return false;

    const report = buildWeeklyReport(weekStart, await deps.read(weekStart));
    const per = report.table.bouncesPerCompletion;
    const data = {
      message: `差し戻し ${report.table.total} 件（完了 ${report.table.completedTasks} 件、完了あたり ${
        per === null ? '-' : per.toFixed(2)
      }）`,
      metadata: JSON.stringify({ week: report.week, report }),
    };
    if (existing) {
      try {
        await deps.store.update(existing.id, data);
        return true;
      } catch (err) {
        // The row can be deleted between the lookup and the update.
        log.warn({ err, week: report.week }, 'Update failed — creating the report row');
        if (await deps.store.find(title)) throw err;
      }
    }
    await deps.store.create({ title, ...data });
    return true;
  });
}

/**
 * The stored report of a week.
 *
 * @param weekStart - Monday 00:00 JST / 週の開始時刻
 * @param deps - Reader, store and clock / 差し替え用
 * @returns The report, or null when none is stored / 無ければ null
 */
export async function getWeeklyReport(
  weekStart: Date,
  deps: ReportDeps = DEFAULT_DEPS,
): Promise<WeeklyReport | null> {
  return storedReport((await deps.store.find(reportTitle(weekStart)))?.metadata);
}

/**
 * Scheduled job: create the report of the week that last ended, once.
 *
 * @param deps - Reader, store and clock / 差し替え用
 * @returns 1 when created, 0 when it already exists / 作成件数
 */
export async function runBounceWeeklyJob(deps: ReportDeps = DEFAULT_DEPS): Promise<number> {
  const created = await generateWeeklyReport(lastEndedWeek(deps.now()), { overwrite: false }, deps);
  return created ? 1 : 0;
}
