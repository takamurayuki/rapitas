/**
 * Removed Pareto Frontier Routes Test
 *
 * Drives the real agentMetricsRouter to confirm the removed
 * /agent-metrics/pareto-frontier endpoints answer 404 while /overview still works.
 */

import { describe, it, expect, mock } from 'bun:test';
import { Elysia } from 'elysia';

// Every table answers with no rows, so /overview runs its real queries on an empty DB.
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
const get = (path: string) => app.handle(new Request(`http://localhost/agent-metrics${path}`));

describe('removed pareto frontier endpoints', () => {
  it.each([
    ['removed pareto frontier answers 404', '/pareto-frontier'],
    [
      'removed pareto frontier with query answers 404',
      '/pareto-frontier?period=week&role=implementer',
    ],
    ['removed recommend endpoint answers 404', '/pareto-frontier/recommend?goal=cost'],
  ])('%s', async (_name, path) => {
    const response = await get(path);

    expect(response.status).toBe(404);
  });

  it('overview still answers with 200', async () => {
    const response = await get('/overview');
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toHaveProperty('totalExecutions');
    expect(body).not.toHaveProperty('error');
  });
});
