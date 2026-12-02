/**
 * supervision-usage-handler.test
 *
 * The usage response carries every key the acceptance criteria name; a failed
 * read is a 500, not a success-shaped body.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

let fail = false;
mock.module('../../../config/database', () => ({
  prisma: {
    agentExecution: {
      findMany: async (args: { where: { command?: unknown } }) => {
        if (fail) throw new Error('db down');
        // The review-seat query (command equals the review marker) has no rows here.
        if (typeof args.where.command === 'string') return [];
        return [
          {
            command: 'execute',
            status: 'completed',
            output: null,
            modelName: 'claude-sonnet-5-5',
            startedAt: new Date(Date.now() - 1000),
            completedAt: null,
            executionTimeMs: 2000,
            tokensUsed: 0,
            inputTokens: 10,
            outputTokens: 20,
            cacheReadInputTokens: 30,
            cacheCreationInputTokens: 40,
            session: { mode: 'workflow-implementer' },
            agentConfig: null,
          },
        ];
      },
    },
  },
}));

const { handleGetUsage } = await import('./supervision-usage-handler');

beforeEach(() => {
  fail = false;
});

describe('handleGetUsage', () => {
  test('returns per role/model/provider keys', async () => {
    const ctx = { set: {} as { status?: number | string } };
    const res = (await handleGetUsage(ctx)) as unknown as Record<string, unknown> & {
      rows: Record<string, unknown>[];
    };
    expect(Object.keys(res)).toEqual(
      expect.arrayContaining([
        'generatedAt',
        'windowDays',
        'from',
        'to',
        'rows',
        'unknown',
        'totals',
      ]),
    );
    const r = res.rows[0];
    expect(r).toMatchObject({
      role: 'implementer',
      model: 'claude-sonnet-5-5',
      provider: 'claude',
      executionCount: 1,
      totalDurationMs: 2000,
      inputTokens: 10,
      outputTokens: 20,
      cacheCreationTokens: 40,
      cacheReadTokens: 30,
    });
    for (const k of ['dailyMax', 'hourlyMax1h', 'maxWindow5h']) {
      expect(Object.keys(r[k] as object).sort()).toEqual([
        'durationMs',
        'executionCount',
        'tokens',
      ]);
    }
    expect(r).toHaveProperty('unrecordedExecutionCount');
    expect(r).toHaveProperty('zeroTokenCount');
  });

  test('a failed read is a 500 error body', async () => {
    fail = true;
    const ctx = { set: {} as { status?: number | string } };
    const res = await handleGetUsage(ctx);
    expect(ctx.set.status).toBe(500);
    expect(res).toEqual({ error: 'Failed to aggregate usage' });
  });
});
