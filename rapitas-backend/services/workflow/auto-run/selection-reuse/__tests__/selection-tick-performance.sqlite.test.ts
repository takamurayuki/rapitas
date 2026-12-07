/**
 * selection-tick-performance.sqlite.test
 *
 * Task 1673, acceptance 1 and 2, on a real SQLite database: limits 3/3, a head
 * and a companion running, 40 planned candidates that all collide with them.
 * Measures `processRunningThemes` (one tick) per stage, first with the
 * selection reuse switched off (the behaviour before this task), then on: the
 * cache-less first tick, then the mean of 10 ticks. The mean with reuse must
 * be at most a quarter of the mean without, and the reused ticks never judge.
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { calls, db, openPrs, resetCalls } from './selection-reuse.sqlite.test-support';
import {
  resetDatabase,
  seedAutoRun,
  seedBusyTheme,
  seedSettings,
  seedTask,
  seedTheme,
  smallPlan,
} from './selection-reuse.sqlite.seed.test-support';

const { ThemeAutoRunScheduler } = await import('../../theme-auto-run-scheduler');
const { findByStatuses } = await import('../../theme-auto-run-service');
const { configureSelectionReuse, resetSelectionReuse } = await import('../index');
const { selectAndEnqueueNextTask } = await import('../../auto-run-advance-select');
const tickTimer = await import('../../tick/tick-stage-timer');
const { onTickStages, TICK_STAGES } = tickTimer;
type Report = import('../../tick/tick-stage-timer').TickStageReport;

const TICKS = 10;
const reports: Report[] = [];
const stop = onTickStages((r) => reports.push(r));
afterAll(() => {
  stop();
  resetSelectionReuse();
});

type Internal = { processRunningThemes(states: unknown[]): Promise<void> };

async function tick(): Promise<{ ms: number; report: Report }> {
  const scheduler = ThemeAutoRunScheduler.getInstance() as unknown as Internal;
  const states = await findByStatuses(['running']);
  reports.length = 0;
  const t0 = performance.now();
  await scheduler.processRunningThemes(states);
  const ms = performance.now() - t0;
  expect(reports).toHaveLength(1);
  return { ms, report: reports[0]! };
}

/** Mean per-stage ms of several reports. */
function meanStages(rs: Report[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of TICK_STAGES) {
    out[name] = rs.reduce((sum, r) => sum + (r.stages[name]?.ms ?? 0), 0) / rs.length;
  }
  return out;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const fmt = (n: number) => n.toFixed(1);

describe('見回り1回の所要時間（候補40件・実行中2件・上限3/3）', () => {
  test('使い回しありの10回平均は、使い回しなしの4分の1以下で、判定を呼ばない', async () => {
    await resetDatabase();
    await seedBusyTheme(40);

    // Before: the reuse off is exactly the pre-task path. 1 warm-up + 10.
    resetSelectionReuse();
    configureSelectionReuse({ enabled: false });
    await tick();
    const before: Array<{ ms: number; report: Report }> = [];
    for (let i = 0; i < TICKS; i++) before.push(await tick());
    // Every candidate was judged and refused on every tick.
    expect(before.every((b) => (b.report.stages.overlap_judge?.count ?? 0) >= 40)).toBe(true);

    // After: a cache-less first tick, then 10.
    resetSelectionReuse();
    const first = await tick();
    resetCalls();
    const after: Array<{ ms: number; report: Report }> = [];
    for (let i = 0; i < TICKS; i++) after.push(await tick());
    expect(calls.judgePair).toBe(0);

    const beforeMean = mean(before.map((b) => b.ms));
    const afterMean = mean(after.map((a) => a.ms));
    const b = meanStages(before.map((x) => x.report));
    const a = meanStages(after.map((x) => x.report));
    const rows = TICK_STAGES.map(
      (s) => `| ${s} | ${fmt(b[s]!)} | ${fmt(first.report.stages[s]?.ms ?? 0)} | ${fmt(a[s]!)} |`,
    );
    console.log(
      [
        '| 段階 | 変更前の平均ms | 変更後の初回ms | 変更後の平均ms |',
        '| --- | --- | --- | --- |',
        ...rows,
        `| 合計（processRunningThemes） | ${fmt(beforeMean)} | ${fmt(first.ms)} | ${fmt(afterMean)} |`,
        `比率 = ${(afterMean / beforeMean).toFixed(3)}`,
      ].join('\n'),
    );
    // Nothing was enqueued: every candidate stayed refused.
    expect(await db.workflowQueueItem.count()).toBe(2);
    expect(afterMean).toBeLessThanOrEqual(beforeMean / 4);
  }, 300_000);
});

describe('段階計測の境界', () => {
  const { timeStage, measureTickStages } = tickTimer;

  test('見回りの外では計測せず、そのまま結果を返す', async () => {
    reports.length = 0;
    expect(await timeStage('plan_read', async () => 7)).toBe(7);
    expect(reports).toHaveLength(0);
  });

  test('見回りが例外で終わっても、そこまでの段階を報告する', async () => {
    reports.length = 0;
    await expect(
      measureTickStages(9, async () => {
        await timeStage('repair_check', async () => undefined);
        await timeStage('overlap_judge', async () => {
          throw new Error('boom');
        });
      }),
    ).rejects.toThrow('boom');
    expect(reports).toHaveLength(1);
    expect(reports[0]!.themeId).toBe(9);
    expect(reports[0]!.stages.repair_check?.count).toBe(1);
    expect(reports[0]!.stages.overlap_judge?.count).toBe(1);
  });

  test('open PR との重なりの比較も overlap_judge に数える（先頭の選定）', async () => {
    await resetDatabase();
    openPrs.length = 0;
    resetSelectionReuse();
    await seedSettings(3, 3);
    const theme = await seedTheme('pr');
    await seedAutoRun(theme, null);
    const pr = ['src/pr/c.ts'];
    // NOTE: The PR belongs to a finished task, not to a candidate: a candidate is no longer
    // compared with its own PR (bb467ae14), which left one comparison here instead of two.
    const owner = await seedTask(theme, { status: 'done', workflowStatus: 'completed' });
    await seedTask(theme, { plan: smallPlan(pr) });
    await seedTask(theme, { plan: smallPlan(pr) });
    openPrs.push({ prNumber: 5, linkedTaskId: owner, files: pr });
    reports.length = 0;
    await measureTickStages(theme, () =>
      selectAndEnqueueNextTask(db as never, theme, 'priority', 1, new Map()),
    );
    openPrs.length = 0;
    expect(reports).toHaveLength(1);
    // No parallel filter here (no peer theme): every overlap_judge is a PR comparison.
    expect(reports[0]!.stages.overlap_judge?.count).toBe(2);
    expect(reports[0]!.stages.plan_read?.count).toBe(2);
  });
});
