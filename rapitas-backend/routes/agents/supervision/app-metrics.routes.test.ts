/**
 * app-metrics.routes.test
 *
 * GET /agents/supervision/app-metrics through the mounted router over an
 * in-memory database: input checks, the default range and both metric groups.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  answerRow,
  fakeDb,
  type FakeTables,
} from '../../../services/supervision/app-metrics.test-helpers';
import type { AppMetricsResult } from '../../../services/supervision/app-metrics-shared';

let tables: FakeTables = {};
let failReads = false;

const current = () => fakeDb(tables) as unknown as Record<string, { findMany: Function }>;
const model = (name: string) => ({
  findMany: async (args: unknown) => {
    if (failReads) throw new Error('db down');
    return current()[name]!.findMany(args);
  },
});

mock.module('../../../config/database', () => ({
  prisma: Object.fromEntries(
    [
      'milestone',
      'task',
      'pomodoroSession',
      'goalStudyResult',
      'assistantAction',
      'workflowTransition',
      'userBehavior',
      'deletedTask',
    ].map((name) => [name, model(name)]),
  ),
}));

mock.module('../../../services/supervision/knowledge-reuse-comparison', () => ({
  assessKnowledgeReuseEvidence: () => false,
  readLatestKnowledgeReuseEval: async () => ({
    sufficientEvidence: true,
    latest: { effectSize: 0.2, intervalOrPValue: 'ci', pairedN: 7, methodVersion: 'm' },
    recordedAt: null,
  }),
  recordKnowledgeReuseEval: async () => {
    throw new Error('not used');
  },
}));

const { supervisionRouter } = await import('./supervision-router');
const { handleGetAppMetrics } = await import('./supervision-app-metrics-handler');

const get = (query = '') =>
  supervisionRouter.handle(new Request(`http://localhost/agents/supervision/app-metrics${query}`));

/** The week of the request, read through the route. */
async function thisWeek() {
  const body = (await (await get('?weeks=1')).json()) as AppMetricsResult;
  return body.weeks[0]!;
}

beforeEach(() => {
  tables = {};
  failReads = false;
});

describe('app-metrics route', () => {
  test('omitted weeks returns 8 weeks', async () => {
    const res = await get();
    const body = (await res.json()) as AppMetricsResult;

    expect(res.status).toBe(200);
    expect(body.weeks).toHaveLength(8);
    expect(body.weeks.map((w) => w.weekStart)).toEqual(
      [...body.weeks.map((w) => w.weekStart)].sort(),
    );
    expect(new Date(body.weeks[7]!.weekEnd).getTime()).toBeGreaterThan(Date.now());

    const direct = (await handleGetAppMetrics({ set: {}, query: {} })) as AppMetricsResult;
    expect(direct.weeks).toHaveLength(8);
  });

  test.each(['0', '13', 'abc', '5e2', '', '1.5', '-1'])(
    'rejects invalid weeks=%s',
    async (value) => {
      const res = await get(`?weeks=${value}`);

      expect(res.status).toBe(400);
      expect(await res.json()).toHaveProperty('error');
    },
  );

  test.each([1, 12])('accepts 1 and 12: weeks=%d', async (count) => {
    const res = await get(`?weeks=${count}`);

    expect(res.status).toBe(200);
    expect(((await res.json()) as AppMetricsResult).weeks).toHaveLength(count);
  });

  test('router returns goal metrics', async () => {
    const day = 24 * 60 * 60 * 1000;
    const end = new Date((await thisWeek()).weekEnd).getTime();
    const ago = (days: number) => new Date(end - days * day);
    tables = {
      milestone: [{ projectId: 1, dueDate: ago(10), reachedAt: ago(11), evidence: '根拠' }],
      task: [{ id: 1, projectId: 2, completedAt: ago(35), createdAt: ago(35), title: 't' }],
      goalStudyResult: [{ projectId: 2, createdAt: ago(25) }],
    };

    const { metrics } = await thisWeek();

    expect(metrics.milestoneOnTimeRate).toEqual({ value: 1, numerator: 1, denominator: 1 });
    // Goal 2 stalls twice: resumed by the study result, then still quiet.
    expect(metrics.stallResumeRate).toEqual({ value: 0.5, numerator: 1, denominator: 2 });
    expect(metrics.studyResultWeeks).toBe(1);
  });

  test('router returns operation metrics', async () => {
    const at = new Date();
    tables = {
      task: [{ id: 1, createdAt: at, completedAt: at, title: '[Bug] x', status: 'cancelled' }],
      assistantAction: [answerRow('human', at, 5)],
      workflowTransition: [{ id: 5, cause: 'x', createdAt: new Date(at.getTime() - 120_000) }],
      userBehavior: [{ actionType: 'page_viewed', createdAt: at }],
    };

    const { metrics } = await thisWeek();

    expect(metrics.autoFiledCancelRate).toEqual({ value: 1, numerator: 1, denominator: 1 });
    expect(metrics.humanAnswersPerCompleted).toEqual({ value: 1, numerator: 1, denominator: 1 });
    expect(metrics.humanWaitMinutesMedian).toBe(2);
    expect(metrics.knowledgeEffect).toEqual({
      effectSize: 0.2,
      intervalOrPValue: 'ci',
      pairedN: 7,
    });
    expect(metrics.activeDays).toBe(1);
  });

  test('returns 500 when a read fails', async () => {
    failReads = true;

    const res = await get();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to read the app metrics' });
  });
});
