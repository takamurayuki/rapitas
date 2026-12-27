/**
 * Trimmed Usage Budget Routes Test
 *
 * Drives the real agentMetricsRouter to confirm the removed advisory-budget
 * endpoints answer 404 while the theme usage, classification rules and
 * /overview endpoints still answer 200.
 */

import { describe, it, expect, mock } from 'bun:test';
import { Elysia } from 'elysia';

// Every table answers with no rows, so the surviving handlers run their real queries on an empty DB.
const emptyTable = {
  findMany: () => Promise.resolve([]),
  findUnique: () => Promise.resolve(null),
  findFirst: () => Promise.resolve(null),
  count: () => Promise.resolve(0),
  groupBy: () => Promise.resolve([]),
  aggregate: () => Promise.resolve({ _count: 0, _sum: {}, _avg: {} }),
};

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: new Proxy({}, { get: () => emptyTable }),
}));

mock.module('../../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    error: () => {},
    warn: () => {},
    debug: () => {},
  }),
}));

const { agentMetricsRouter } = await import('./router');

const app = new Elysia().use(agentMetricsRouter);
const send = (method: string, path: string, body?: unknown) =>
  app.handle(
    new Request(`http://localhost/agent-metrics${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

describe('removed usage budget endpoints', () => {
  // NOTE: The bodies are valid on purpose — an invalid one answered 400 before the removal.
  it.each([
    ['status is removed', 'GET', '/usage-budget/status', undefined],
    ['budget PUT is removed', 'PUT', '/usage-budget', { unit: 'tokens', monthlyLimit: 1000 }],
    ['evaluate is removed', 'POST', '/usage-budget/evaluate', undefined],
    ['prompt-response is removed', 'POST', '/usage-budget/prompt-response', { action: 'defer' }],
  ])('%s', async (_name, method, path, body) => {
    const response = await send(method, path, body);

    expect(response.status).toBe(404);
  });
});

describe('endpoints that stay', () => {
  it('theme-usage answers 200', async () => {
    const response = await send('GET', '/theme-usage');
    const body = (await response.json()) as { data: Record<string, unknown> };

    expect(response.status).toBe(200);
    expect(Object.keys(body.data)).toEqual(
      expect.arrayContaining([
        'days',
        'tzOffsetMinutes',
        'usdJpyRate',
        'unresolvedCount',
        'themes',
        'daily',
      ]),
    );
  });

  it('rules answers 200', async () => {
    const response = await send('GET', '/usage-budget/rules');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: [] });
  });

  it('overview answers 200', async () => {
    const response = await send('GET', '/overview');
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).not.toHaveProperty('error');
  });
});
