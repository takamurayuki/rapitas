/**
 * bounce-code-change-section.test
 *
 * The daily-report section: its numbers, its failure modes and that
 * runDailyReport actually ships it.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createNotificationMock,
  resetMocks,
  runDailyReport,
  transitionFindMany,
} from '../../reporting/daily-report-service.test-support';

const { prisma } = await import('../../../config/database');
const runFindMany = mock((_args: unknown) => Promise.resolve([] as unknown[]));
// The shared daily-report mock has no agentExecution; add it for this file only.
Object.assign(prisma, { agentExecution: { findMany: runFindMany } });

const { appendBounceCodeChangeSection, loadBounceCodeChangeSummary } =
  await import('./bounce-code-change-section');

const HEAD = '## 差し戻しの変更有無の内訳';
const since = new Date('2026-11-28T00:00:00Z');
const until = new Date('2026-11-29T00:00:00Z');
const inside = new Date('2026-11-28T12:00:00Z');

const executionRow = (createdAt: Date) => ({
  id: 1,
  createdAt,
  executionTimeMs: 10,
  artifacts: null,
  session: { config: { taskId: 1 } },
});

beforeEach(() => {
  resetMocks();
  runFindMany.mockReset();
  runFindMany.mockImplementation(() => Promise.resolve([]));
});

describe('loadBounceCodeChangeSummary', () => {
  test('totals the five causes of the window and splits them', async () => {
    transitionFindMany.mockImplementation(() =>
      Promise.resolve([
        { taskId: 1, createdAt: inside },
        { taskId: 2, createdAt: inside },
      ]),
    );
    runFindMany.mockImplementation((args: unknown) => {
      const { createdAt } = (args as { where: { createdAt: object } }).where;
      return Promise.resolve('gte' in createdAt ? [executionRow(since)] : []);
    });
    expect(await loadBounceCodeChangeSummary(since, until)).toEqual({
      total: 2,
      breakdown: {
        bounces: { afterChanged: 0, afterUnchanged: 0, afterUnknown: 1, noImplementerRun: 1 },
        unchangedRuns: 0,
      },
    });
    const query = (transitionFindMany.mock.calls as unknown[][])[0]![0] as {
      where: { cause: { in: string[] }; createdAt: object };
    };
    expect(query.where.cause.in).toEqual([
      'verify_repair',
      'ci_repair',
      'requirement_evidence_replan',
      'adversarial_review_failed',
      'plan_critic_failed',
    ]);
    expect(query.where.createdAt).toEqual({ gte: since, lte: until });
  });

  test('counts runs at both ends of the window and none just outside it', async () => {
    const artifacts = JSON.stringify([
      {
        type: 'code_change',
        version: 1,
        changedFiles: [],
        incomplete: false,
        open: false,
        logSequence: 0,
        executionTimeMs: 10,
      },
    ]);
    const times = [since.getTime() - 1, since.getTime(), until.getTime(), until.getTime() + 1];
    runFindMany.mockImplementation(() =>
      Promise.resolve(times.map((t, id) => ({ ...executionRow(new Date(t)), id, artifacts }))),
    );
    const summary = await loadBounceCodeChangeSummary(since, until);
    expect(summary).toMatchObject({ total: 0, breakdown: { unchangedRuns: 2 } });
  });

  test('keeps the total when the runs cannot be read', async () => {
    transitionFindMany.mockImplementation(() =>
      Promise.resolve([{ taskId: 1, createdAt: inside }]),
    );
    runFindMany.mockImplementation(() => Promise.reject(new Error('db down')));
    expect(await loadBounceCodeChangeSummary(since, until)).toEqual({ total: 1, breakdown: null });
  });

  test('is null when the transitions cannot be read', async () => {
    transitionFindMany.mockImplementation(() => Promise.reject(new Error('db down')));
    expect(await loadBounceCodeChangeSummary(since, until)).toBeNull();
  });
});

describe('appendBounceCodeChangeSection', () => {
  const breakdown = {
    bounces: { afterChanged: 3, afterUnchanged: 2, afterUnknown: 1, noImplementerRun: 4 },
    unchangedRuns: 6,
  };

  test('shows the total, the four groups and the zero-change runs apart', () => {
    const md = appendBounceCodeChangeSection('本文\n', { total: 10, breakdown });
    expect(md.startsWith(`本文\n\n${HEAD}`)).toBe(true);
    expect(md).toContain('verify_repair、ci_repair');
    expect(md).toContain('| 10件 |');
    expect(md).toContain('| コードを変えた回の後 | 3件 |');
    expect(md).toContain('| 変えずに終わった回の後 | 2件 |');
    expect(md).toContain('| 不明 | 1件 |');
    expect(md).toContain('| 実装の実行なし | 4件 |');
    expect(md).toContain('\n\n変更0件で終わった実装の実行: 6件');
  });

  test('says which part could not be read', () => {
    const partial = appendBounceCodeChangeSection('', { total: 2, breakdown: null });
    expect(partial).toContain('| 2件 |');
    expect(partial).toContain('内訳: 取得できませんでした');
    expect(appendBounceCodeChangeSection('', null)).toContain(
      '差し戻しの記録を取得できませんでした',
    );
  });
});

describe('runDailyReport', () => {
  const report = () =>
    (createNotificationMock.mock.calls[0]![0] as { metadata: { reportMarkdown: string } }).metadata
      .reportMarkdown;

  test('ships the section with its counts', async () => {
    runFindMany.mockImplementation((args: unknown) => {
      const { createdAt } = (args as { where: { createdAt: { gte?: Date } } }).where;
      if (!createdAt.gte) return Promise.resolve([]);
      const run = executionRow(new Date(Date.now() - 60_000));
      const artifacts = JSON.stringify([
        {
          type: 'code_change',
          version: 1,
          changedFiles: [],
          incomplete: false,
          open: false,
          logSequence: 0,
          executionTimeMs: 10,
        },
      ]);
      return Promise.resolve([{ ...run, artifacts }]);
    });
    expect(await runDailyReport()).toBe(1);
    expect(report()).toContain(HEAD);
    expect(report()).toContain('変更0件で終わった実装の実行: 1件');
  });

  test('still ships when the runs cannot be read', async () => {
    runFindMany.mockImplementation(() => Promise.reject(new Error('db down')));
    expect(await runDailyReport()).toBe(1);
    expect(report()).toContain('内訳: 取得できませんでした');
  });
});
