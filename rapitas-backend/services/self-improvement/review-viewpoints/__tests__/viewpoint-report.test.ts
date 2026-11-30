/**
 * viewpoint-report.test — counts, recurrences, daily misses and the wording
 * candidate of a stalled type (task 1586, acceptance 3 and 4).
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { evolutions, resetViewpointFakes } from './viewpoint-fake.fixture';

const { viewpointStats, stalledViewpoints, dailyMisses, formatViewpointSection } =
  await import('../viewpoint-stats');
const { proposeStalledViewpoints, readApprovedViewpointProbes } =
  await import('../viewpoint-proposals');

import type { ViewpointInjection, ViewpointObservation } from '../viewpoint-catalog';

const NOW = new Date(2026, 10, 28, 12, 0, 0);
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

let seq = 0;
const finding = (
  taskId: number,
  at: string,
  over: Partial<ViewpointObservation> = {},
): ViewpointObservation => ({
  key: `k${++seq}`,
  typeId: 'query_failure',
  taskId,
  source: 'verify',
  text: '照会に失敗すると落ちる',
  fix: 'f',
  files: [],
  bounceKind: 'other',
  reasonKey: `r${seq}`,
  selfVerifyMiss: false,
  occurredAt: at,
  ...over,
});
const shown = (taskId: number, at: string, typeId = 'query_failure'): ViewpointInjection => ({
  taskId,
  typeId,
  injectedAt: at,
});

beforeEach(() => resetViewpointFakes());

describe('counts and recurrences', () => {
  test('only findings after the injection, in the same task, are recurrences', () => {
    const rows = [
      finding(1, daysAgo(10)), // before the injection
      finding(1, daysAgo(3)),
      finding(1, daysAgo(2)),
      finding(2, daysAgo(2)), // never injected
    ];
    const [stat] = viewpointStats(rows, [shown(1, daysAgo(5)), shown(3, daysAgo(5))]);
    expect(stat).toMatchObject({
      findings: 4,
      injectedTasks: 2,
      recurredTasks: 1,
      recurredFindings: 2,
    });
  });

  test('a late-ingested old finding is not a recurrence', () => {
    const [stat] = viewpointStats([finding(1, daysAgo(9))], [shown(1, daysAgo(5))]);
    expect(stat!.recurredTasks).toBe(0);
  });

  test('daily misses count one rejection once per type and day', () => {
    const miss = { selfVerifyMiss: true, reasonKey: 'same' };
    const rows = [
      finding(1, daysAgo(1), miss),
      finding(1, daysAgo(1), miss),
      finding(1, daysAgo(1), { selfVerifyMiss: true }),
      finding(1, daysAgo(2), { selfVerifyMiss: true }),
      finding(1, daysAgo(1)),
      finding(1, daysAgo(8), { selfVerifyMiss: true }),
    ];
    expect(dailyMisses(rows, NOW).map((m) => [m.date, m.misses])).toEqual([
      ['2026-11-27', 2],
      ['2026-11-26', 1],
    ]);
  });

  test('the section lists counts, daily misses and cannot judge a type seen once', () => {
    const rows = [
      finding(1, daysAgo(1), { selfVerifyMiss: true }),
      finding(2, daysAgo(1), { typeId: 'learned_abc', text: '珍しい指摘' }),
    ];
    const md = formatViewpointSection({
      stats: viewpointStats(rows, [shown(1, daysAgo(2))]),
      misses: dailyMisses(rows, NOW),
      stalled: [],
    });
    expect(md).toContain('直近90日の指摘 2件（うち一覧外の型 1件）');
    expect(md).toContain('| 照会に失敗したときの撤退 | 1 | 1 | 1/1 |');
    expect(md).toContain('| 一覧外: 珍しい指摘 | 1 | 0 | 判定不能 |');
    expect(md).toContain('| 2026-11-27 | 照会に失敗したときの撤退 | 1 |');
  });

  test('no findings says so', () => {
    expect(formatViewpointSection({ stats: [], misses: [], stalled: [] })).toContain(
      '記録された指摘はありません',
    );
  });
});

/** Injections of `n` tasks `ago` days back, the first `again` of them recurring. */
function window(base: number, ago: number, n: number, again: number) {
  const injections = Array.from({ length: n }, (_, i) => shown(base + i, daysAgo(ago)));
  const rows = Array.from({ length: again }, (_, i) => finding(base + i, daysAgo(ago - 1)));
  return { injections, rows };
}

function stalledFor(previous: [number, number], recent: [number, number]) {
  const a = window(100, 20, ...previous);
  const b = window(200, 5, ...recent);
  return stalledViewpoints([...a.rows, ...b.rows], [...a.injections, ...b.injections], NOW);
}

describe('stalled types', () => {
  test('3 injected and 2 recurred without improvement is stalled', () => {
    expect(stalledFor([2, 1], [3, 2])).toHaveLength(1);
  });

  test.each([
    ['one injection short', [2, 1], [2, 2]],
    ['one recurrence short', [2, 1], [3, 1]],
    ['no injection in the previous window', [0, 0], [3, 2]],
    ['a falling rate', [2, 2], [3, 2]],
  ] as const)('%s is not stalled', (_name, previous, recent) => {
    expect(stalledFor([...previous], [...recent])).toEqual([]);
  });
});

describe('wording candidate', () => {
  const stalled = [
    { typeId: 'query_failure', injected: 3, recurred: 2, previousInjected: 2, previousRecurred: 1 },
  ];
  const rows = [finding(1, daysAgo(1))];

  test('one waiting row is filed even when run twice at once', async () => {
    const [a, b] = await Promise.all([
      proposeStalledViewpoints(stalled, rows, NOW),
      proposeStalledViewpoints(stalled, rows, NOW),
    ]);
    expect(a + b).toBe(1);
    expect(evolutions).toHaveLength(1);
    expect(evolutions[0]).toMatchObject({
      basePromptKey: 'review_viewpoint_query_failure',
      status: 'viewpoint_proposed',
      category: '観点: 照会に失敗したときの撤退',
    });
    expect(evolutions[0]!.afterPrompt).toContain('直近の指摘: 照会に失敗すると落ちる');
  });

  test('a recent row blocks a new one, an old reviewed one does not', async () => {
    await proposeStalledViewpoints(stalled, rows, NOW);
    evolutions[0]!.status = 'rejected';
    expect(await proposeStalledViewpoints(stalled, rows, NOW)).toBe(0);
    const later = new Date(NOW.getTime() + 15 * 86_400_000);
    expect(await proposeStalledViewpoints(stalled, rows, later)).toBe(1);
  });

  test('at most three per run', async () => {
    const types = ['boundary', 'real_call', 'test_gap', 'empty_input'];
    const filed = await proposeStalledViewpoints(
      types.map((typeId) => ({ ...stalled[0]!, typeId })),
      types.map((typeId) => finding(1, daysAgo(1), { typeId })),
      NOW,
    );
    expect(filed).toBe(3);
  });

  test('only an approved wording is read', async () => {
    await proposeStalledViewpoints(stalled, rows, NOW);
    expect((await readApprovedViewpointProbes()).size).toBe(0);
    evolutions[0]!.status = 'viewpoint_approved';
    expect((await readApprovedViewpointProbes()).has('query_failure')).toBe(true);
  });
});
