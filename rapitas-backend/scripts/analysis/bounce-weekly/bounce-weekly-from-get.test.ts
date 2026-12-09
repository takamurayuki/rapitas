/**
 * bounce-weekly-from-get.test
 *
 * The script must stop on any partial answer instead of reporting a smaller
 * count, and print "未取得" for what GET cannot give.
 */
import { describe, expect, test } from 'bun:test';
import { loadSource, renderReport, runFromGet } from './bounce-weekly-from-get';

const task = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  title: `t${id}`,
  labels: '[]',
  startedAt: null,
  completedAt: null,
  ...over,
});
const row = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  cause: 'verify_repair',
  createdAt: '2026-12-01T00:00:00.000Z',
  fromStatus: 'in_progress',
  toStatus: 'in_progress',
  metadata: { reason: '差分レビュー不合格: x' },
  ...over,
});

function server(bodies: Record<string, unknown>, status = 200) {
  const urls: string[] = [];
  const fetchFn = async (url: string) => {
    urls.push(url);
    const path = url.replace('http://api', '');
    return new Response(JSON.stringify(bodies[path]), {
      status: path in bodies ? status : 404,
    });
  };
  return { fetchFn, urls };
}
const ok = (rows: unknown[]) => ({ success: true, count: rows.length, transitions: rows });

describe('loadSource', () => {
  test('reads tasks, subtasks and their transitions', async () => {
    const { fetchFn } = server({
      '/tasks': [task(1, { subtasks: [task(2)] })],
      '/workflow/tasks/1/transitions': ok([row(10)]),
      '/workflow/tasks/2/transitions': ok([
        row(11, { createdAt: '2026-01-01T00:00:00.000Z', cause: 'created' }),
      ]),
    });

    const source = await loadSource('http://api', fetchFn);

    expect(source.rows.map((r) => [r.id, r.taskId])).toEqual([
      [10, 1],
      [11, 2],
    ]);
    expect(source.recordStartAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
    expect(source.deferrals).toBeNull();
  });

  test('fails on a partial GET response', async () => {
    const partial = server({
      '/tasks': [task(1)],
      '/workflow/tasks/1/transitions': { success: true, count: 2, transitions: [row(10)] },
    });
    const broken = server({
      '/tasks': [task(1)],
      '/workflow/tasks/1/transitions': ok([row(10, { createdAt: 'x' })]),
    });
    const missing = server({ '/tasks': [task(1)] });
    const failed = server({ '/tasks': [] }, 500);
    const unlabelled = server({ '/tasks': [task(1, { labels: undefined })] });

    for (const { fetchFn } of [partial, broken, missing, failed, unlabelled]) {
      await expect(loadSource('http://api', fetchFn)).rejects.toThrow();
    }
  });
});

describe('runFromGet', () => {
  test('prints the week, the unavailable numbers and the verdict list', async () => {
    const { fetchFn } = server({
      '/tasks': [
        task(1812, { completedAt: '2026-12-06T05:24:00.000Z' }),
        task(5001, { labels: '["improvement"]' }),
      ],
      '/workflow/tasks/1812/transitions': ok([
        row(10),
        row(11, { createdAt: '2026-09-01T00:00:00.000Z', cause: 'created' }),
      ]),
      '/workflow/tasks/5001/transitions': ok([]),
    });

    const output = await runFromGet(['--week', '2026-11-30', '--base', 'http://api'], fetchFn);

    expect(output).toContain('| 実装の欠陥 | 1 | 100.0% |');
    expect(output).toContain('| 合計 | 1 |');
    expect(output).toContain('| 1812 | parallel_deferred | 測定中 | 未取得 | 未取得 |');
    expect(output).toContain('5001');
  });

  test('rejects a week that is not a Monday', async () => {
    const { fetchFn, urls } = server({});

    await expect(runFromGet(['--week', '2026-12-01'], fetchFn)).rejects.toThrow('--week');
    await expect(runFromGet([], fetchFn)).rejects.toThrow('--week');
    expect(urls).toEqual([]);
  });

  test('renders an empty report without ratios', async () => {
    const { buildWeeklyReport } =
      await import('../../../services/reporting/bounce-weekly/weekly-report-core');
    const report = buildWeeklyReport(new Date('2026-11-29T15:00:00.000Z'), {
      rows: [],
      tasks: [],
      deferrals: null,
      loggedDays: new Set(),
      recordStartAt: null,
    });

    const output = renderReport(report);

    expect(output).toContain('| 合計 | 0 | - | - | - |');
    expect(output).toContain('改善タスクの判定: 0件');
  });
});
