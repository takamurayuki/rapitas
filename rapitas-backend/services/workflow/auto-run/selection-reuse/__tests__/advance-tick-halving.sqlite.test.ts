/**
 * advance-tick-halving.sqlite.test
 *
 * タスク1683。履歴を持つ実SQLiteで processRunningThemes を段階別に測る。
 * 新旧を隣接した20対で測り、対ごとに先行順を逆転する。切り替え直後の
 * 初回は別に記録し、定常の中央値に混ぜない。測定中は他の検査を起動しない。
 * pr_ci_read と candidate_fetch の中央値は、それぞれ変更前の半分以下を要求。
 * 全体比は参考値。旧経路は引数上限で例外になるため、同じ仕事量ではない。
 * gh、git、他プロセスの書き込み競合は再現しない。外部ホスト負荷を完全に
 * 制御するものでもない。bunのmock.moduleはプロセス全体に作用するので単独実行する。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  db,
  resetHistory,
  seed,
  seedHistory,
  measurePairedTicks,
  finishedTask,
  FREE,
  RUN,
  type ReadMode,
} from './advance-tick-halving.sqlite.test-support';

const { ThemeAutoRunScheduler } = await import('../../theme-auto-run-scheduler');
const { findByStatuses } = await import('../../theme-auto-run-service');
const { resetSelectionReuse } = await import('../index');
const { configureTickReads, resetTickReads } = await import('../../tick-reads');
const { onTickStages, TICK_STAGES } = await import('../../tick/tick-stage-timer');
const { selectCompanionTask } = await import('../../parallel/companion-selection');
const { loadCompanionSkipTaskIds } = await import('../../tick-reads');
type Report = import('../../tick/tick-stage-timer').TickStageReport;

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

    const { samples, first } = await measurePairedTicks(
      async (mode) => {
        configureTickReads({ legacy: mode === 'before' });
        resetSelectionReuse();
        return tick();
      },
      async () => {
        const sample = await tick();
        expect(await db.task.count({ where: { haltReason: { not: null } } })).toBe(0);
        expect(await queued()).toBe(2);
        return sample;
      },
    );

    const groups = [samples.before, samples.after];
    expect(samples.before).toHaveLength(20);
    expect(samples.after).toHaveLength(20);
    const beforeMs = median(samples.before.map((s) => s.ms));
    const afterMs = median(samples.after.map((s) => s.ms));
    console.log(
      [
        '| 段階（自己時間の中央値ms） | 変更前 | 変更後 |',
        '| --- | --- | --- |',
        ...TICK_STAGES.map((name) => row(name, groups, (s) => s.report.selfMs[name] ?? 0)),
        row('段階外', groups, (s) => s.report.outsideMs),
        row('合計（processRunningThemes）', groups, (s) => s.ms),
        row('各対の使い回しなしの初回', [first.before, first.after], (s) => s.ms),
        `全体の比率（判定外） = ${(afterMs / beforeMs).toFixed(3)}`,
      ].join('\n'),
    );
    // 集約値だけでは時間帯の負荷差を追えないため、採用した全測定値も残す。
    console.log(
      JSON.stringify({
        samples: Object.fromEntries(
          Object.entries(samples).map(([mode, group]) => [
            mode,
            group.map((s) => ({
              ms: s.ms,
              selfMs: s.report.selfMs,
              outsideMs: s.report.outsideMs,
            })),
          ]),
        ),
      }),
    );
    for (const stage of HALVED_STAGES) {
      const selfMs = (group: Sample[]) => median(group.map((s) => s.report.selfMs[stage] ?? 0));
      const before = selfMs(samples.before);
      const after = selfMs(samples.after);
      console.log(`${stage} の比率 = ${(after / before).toFixed(3)}`);
      // A stage that never ran would make the comparison below pass on 0 <= 0.
      expect(before).toBeGreaterThan(0);
      expect(after).toBeGreaterThan(0);
      expect(after).toBeLessThanOrEqual(before / 2);
    }
  }, 600_000);
});

describe('測定順の回帰', () => {
  test('各対で新旧を隣接させ、先行順を交互にして初回を混ぜず20回ずつ測る', async () => {
    let current: ReadMode = 'before';
    const order: ReadMode[] = [];
    const { samples, first } = await measurePairedTicks(
      async (mode) => {
        current = mode;
        return -1;
      },
      async () => {
        order.push(current);
        return order.length;
      },
    );
    expect(order).toHaveLength(40);
    for (let pair = 0; pair < 20; pair++) {
      expect(order.slice(pair * 2, pair * 2 + 2)).toEqual(
        pair % 2 === 0 ? ['before', 'after'] : ['after', 'before'],
      );
    }
    for (const mode of ['before', 'after'] as const) {
      expect(samples[mode]).toHaveLength(20);
      expect(samples[mode].every((n) => n > 0)).toBe(true);
      expect(first[mode]).toEqual(Array(20).fill(-1));
    }
  });

  test('測定が失敗したらサンプルを捨てて再試行せず、その例外を返す', async () => {
    const order: ReadMode[] = [];
    const error = new Error('測定中のDB読み取り失敗');
    let calls = 0;
    await expect(
      measurePairedTicks(
        async (mode) => {
          order.push(mode);
          return 0;
        },
        async () => {
          calls++;
          throw error;
        },
      ),
    ).rejects.toBe(error);
    expect(order).toEqual(['before']);
    expect(calls).toBe(1);
  });
});

// F2の差し戻し回帰。終端履歴がblocked・halt経由で除外IDへ戻らないことを確認する。
describe('停止理由・blockedを持つ終端履歴', () => {
  const cases: Array<[string, string, string | null]> = [
    ['done', 'completed', 'halted'],
    ['done', 'verify_done', 'halted'],
    ['blocked', 'completed', null],
  ];
  test.each(cases)(
    '%s/%s/%s の1,500件でも実選定が結果を返す',
    async (status, workflowStatus, haltReason) => {
      await resetHistory();
      const { themeId } = await seed.seedBusyTheme(40);
      await seedHistory(themeId);
      const updated = await db.task.updateMany({
        where: { themeId, status: 'done' },
        data: { status, workflowStatus, haltReason },
      });
      expect(updated.count).toBe(1_500);
      const select = () =>
        selectCompanionTask(db as never, themeId, 'priority', {
          enqueue: async () => {
            throw new Error('重なる候補は投入しない');
          },
        });
      configureTickReads({ legacy: true });
      resetSelectionReuse();
      await expect(select()).rejects.toThrow('Query parameter limit exceeded');
      configureTickReads({ legacy: false });
      resetSelectionReuse();
      const outcome = await select();
      expect(outcome).toMatchObject({ selected: null, reason: 'parallel_conflict' });
      expect(await select()).toEqual(outcome);
    },
    60_000,
  );

  test.each(cases)(
    '%s/%s/%s の上限未満では停止・保留と選定結果を維持する',
    async (status, workflowStatus, haltReason) => {
      await resetHistory();
      const { themeId } = await seed.seedSmallTheme(RUN, [RUN]);
      const history = await finishedTask(themeId, status, workflowStatus);
      await db.task.update({ where: { id: history }, data: { haltReason } });
      const blocked = await seed.seedTask(themeId, { status: 'blocked', workflowStatus: null });
      const halted = await seed.seedTask(themeId, {
        workflowStatus: null,
        plan: seed.smallPlan(FREE),
      });
      await db.task.update({ where: { id: halted }, data: { haltReason: 'halted' } });
      const results = [];
      for (const legacy of [true, false]) {
        configureTickReads({ legacy });
        resetSelectionReuse();
        const excluded = await loadCompanionSkipTaskIds(db as never, themeId);
        expect(excluded).toContain(blocked);
        expect(excluded).toContain(halted);
        results.push(
          await selectCompanionTask(db as never, themeId, 'priority', {
            enqueue: async () => {
              throw new Error('停止した候補は投入しない');
            },
          }),
        );
      }
      expect(results[1]).toEqual(results[0]);
      expect(results[1]).toMatchObject({ selected: null, reason: 'parallel_conflict' });
    },
  );
});
