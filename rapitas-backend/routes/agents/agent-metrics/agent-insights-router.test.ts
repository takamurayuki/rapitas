/**
 * agent-insights-router unit tests
 *
 * Guards the split out of router.ts: the five analysis endpoints must be
 * registered on the sub-router and still be reachable through the parent.
 * Response behaviour is covered by the parent router tests.
 */
import { describe, test, expect, mock } from 'bun:test';

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {},
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));

const { agentInsightsRouter } = await import('./agent-insights-router');
const { agentMetricsRouter } = await import('./router');

const PATHS = [
  '/cost-optimization',
  '/repair-convergence',
  '/growth-ledger',
  '/retro-kpi',
  '/judge-eval',
];

const getPaths = (routes: ReadonlyArray<{ method: string; path: string }>) =>
  routes.filter((route) => route.method === 'GET').map((route) => route.path);

describe('agentInsightsRouter', () => {
  test('registers exactly the five analysis endpoints', () => {
    expect(getPaths(agentInsightsRouter.routes)).toEqual(PATHS);
  });

  test('the parent router mounts each of them once', () => {
    const mounted = getPaths(agentMetricsRouter.routes);
    for (const path of PATHS) {
      expect(mounted.filter((p) => p === `/agent-metrics${path}`)).toHaveLength(1);
    }
  });
});
