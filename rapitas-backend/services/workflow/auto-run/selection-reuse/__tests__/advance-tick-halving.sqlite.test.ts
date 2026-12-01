/**
 * advance-tick-halving.sqlite.test
 *
 * Task 1683, on a real SQLite database holding the history of a long-running
 * installation (see the support file). Measures one `processRunningThemes` per
 * stage with the pre-task reads and with the current ones, alternating blocks so
 * host load hits both. The median self time of `pr_ci_read` and of
 * `candidate_fetch` must each be at most half of the median before. The whole
 * tick's ratio is printed but not asserted. With this much history the pre-task
 * companion selection fails on SQLite's parameter limit, so the whole-tick
 * figures do not compare the same amount of work. gh, git and write contention
 * from other processes are not part of this reproduction.
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { db, resetHistory, seed, seedHistory } from './advance-tick-halving.sqlite.test-support';

const { ThemeAutoRunScheduler } = await import('../../theme-auto-run-scheduler');
const { findByStatuses } = await import('../../theme-auto-run-service');
const { resetSelectionReuse } = await import('../index');
const { configureTickReads, resetTickReads } = await import('../../tick-reads');
const { onTickStages, TICK_STAGES } = await import('../../tick/tick-stage-timer');
type Report = import('../../tick/tick-stage-timer').TickStageReport;

const BLOCKS = 2;
const TICKS = 10;
const reports: Report[] = [];
const stop = onTickStages((r) => reports.push(r));
afterAll(() => {
  stop();
  resetSelectionReuse();
  resetTickReads();
});

type Internal = { processRunningThemes(states: unknown[]): Promise<void> };
type Sample = { ms: number; report: Report };

/** The stages whose reads used to grow with the number of finished tasks. */
const HALVED_STAGES = ['pr_ci_read', 'candidate_fetch'] as const;

async function tick(): Promise<Sample> {
  const scheduler = ThemeAutoRunScheduler.getInstance() as unknown as Internal;
  const states = await findByStatuses(['running']);
  reports.length = 0;
  const t0 = performance.now();
  await scheduler.processRunningThemes(states);
  const ms = performance.now() - t0;
  expect(reports).toHaveLength(1);
  return { ms, report: reports[0]! };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};
const fmt = (n: number) => n.toFixed(1);

/** One table row: the label and the median of `pick` for each mode. */
function row(label: string, groups: Sample[][], pick: (s: Sample) => number): string {
  return `| ${label} | ${groups.map((g) => fmt(median(g.map(pick)))).join(' | ')} |`;
}

describe('見回り1回の所要時間（完了タスク1,500件の蓄積あり）', () => {
  test('pr_ci_read と candidate_fetch の中央値は、それぞれ変更前の半分以下', async () => {
    await resetHistory();
    const { themeId } = await seed.seedBusyTheme(40);
    await seedHistory(themeId);
    const queued = () => db.workflowQueueItem.count({ where: { status: { not: 'completed' } } });

    const samples = { before: [] as Sample[], after: [] as Sample[] };
    const first = { before: [] as Sample[], after: [] as Sample[] };
    for (let block = 0; block < BLOCKS; block++) {
      for (const mode of ['before', 'after'] as const) {
        configureTickReads({ legacy: mode === 'before' });
        resetSelectionReuse();
        // The cache-less tick is reported, not part of the ratio.
        first[mode].push(await tick());
        for (let i = 0; i < TICKS; i++) samples[mode].push(await tick());
        // Neither mode halted or enqueued anything: both measured the same scene.
        expect(await db.task.count({ where: { haltReason: { not: null } } })).toBe(0);
        expect(await queued()).toBe(2);
      }
    }

    const groups = [samples.before, samples.after];
    const beforeMs = median(samples.before.map((s) => s.ms));
    const afterMs = median(samples.after.map((s) => s.ms));
    console.log(
      [
        '| 段階（自己時間の中央値ms） | 変更前 | 変更後 |',
        '| --- | --- | --- |',
        ...TICK_STAGES.map((name) => row(name, groups, (s) => s.report.selfMs[name] ?? 0)),
        row('段階外', groups, (s) => s.report.outsideMs),
        row('合計（processRunningThemes）', groups, (s) => s.ms),
        row('使い回しなしの初回', [first.before, first.after], (s) => s.ms),
        `全体の比率（判定外） = ${(afterMs / beforeMs).toFixed(3)}`,
      ].join('\n'),
    );
    for (const stage of HALVED_STAGES) {
      const selfMs = (group: Sample[]) => median(group.map((s) => s.report.selfMs[stage] ?? 0));
      const before = selfMs(samples.before);
      const after = selfMs(samples.after);
      console.log(`${stage} の比率 = ${(after / before).toFixed(3)}`);
      // A stage that never ran would make the comparison below pass on 0 <= 0.
      expect(before).toBeGreaterThan(0);
      expect(after).toBeLessThanOrEqual(before / 2);
    }
  }, 600_000);
});
