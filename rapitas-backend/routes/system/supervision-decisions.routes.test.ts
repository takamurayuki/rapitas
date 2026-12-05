import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, mock, test } from 'bun:test';
import type { DecisionList } from '../../services/supervision/decision-inbox-types';

/** What the production reader returns, and whether anything tried to write. */
let served: DecisionList | null = null;
const syncCalls: string[] = [];
// NOTE: every runtime export mirrored — bun's mock.module replaces the whole module.
mock.module('../../services/supervision/decision-inbox-service', () => ({
  ghPrStateFetcher: async () => ({}),
  getDecisionList: async () => served,
  runDecisionInboxSync: async () => (syncCalls.push('run'), { excluded: [], released: [] }),
  syncDecisionInbox: async () => (syncCalls.push('sync'), { excluded: [], released: [] }),
  requestDecisionInboxReconcile: () => syncCalls.push('request'),
  requestDecisionInboxReconcileOn: () => syncCalls.push('requestOn'),
  listInboxHeldTaskIds: async () => [],
  startDecisionInboxScheduler: () => undefined,
  stopDecisionInboxScheduler: () => undefined,
}));

const { createSupervisionDecisionsRoutes, supervisionDecisionsRoutes } =
  await import('./supervision-decisions.routes');

const list: DecisionList = {
  items: [
    { taskId: 1, kind: 'protectedPathPr', summary: 'a', recommended: '', recommendedReason: '' },
    { taskId: 2, kind: 'specDecision', summary: 'b', recommended: 'A', recommendedReason: 'r' },
    { taskId: 3, kind: 'securitySpec', summary: 'c', recommended: '', recommendedReason: '' },
    { taskId: 4, kind: 'budgetHalt', summary: 'd', recommended: '', recommendedReason: '' },
  ],
  counts: { protectedPathPr: 1, specDecision: 1, securitySpec: 1, budgetHalt: 1 },
};

describe('GET /supervision/decisions', () => {
  test('returns the four kinds with counts', async () => {
    const app = createSupervisionDecisionsRoutes(async () => list);
    const res = await app.handle(new Request('http://localhost/supervision/decisions'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean } & DecisionList;
    expect(body.success).toBe(true);
    expect(body.items.map((i) => i.kind)).toEqual([
      'protectedPathPr',
      'specDecision',
      'securitySpec',
      'budgetHalt',
    ]);
    expect(body.counts.budgetHalt).toBe(1);
    expect(body.items[1]).toMatchObject({ taskId: 2, recommended: 'A', recommendedReason: 'r' });
  });

  test('an empty inbox is an empty list, not an error', async () => {
    const empty: DecisionList = {
      items: [],
      counts: { protectedPathPr: 0, specDecision: 0, securitySpec: 0, budgetHalt: 0 },
    };
    const app = createSupervisionDecisionsRoutes(async () => empty);
    const res = await app.handle(new Request('http://localhost/supervision/decisions'));
    expect(res.status).toBe(200);
    expect(((await res.json()) as DecisionList).items).toEqual([]);
  });
});

// Task 1537 verify F6: the route the app actually mounts, not only the factory.
describe('the registered route', () => {
  test('the default export serves the production reader, and the GET writes nothing', async () => {
    served = list;
    const res = await supervisionDecisionsRoutes.handle(
      new Request('http://localhost/supervision/decisions'),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as DecisionList).counts).toEqual(list.counts);
    expect(syncCalls).toEqual([]);
  });

  test('the generated system barrel mounts it', () => {
    const barrel = readFileSync(join(import.meta.dir, 'index.ts'), 'utf8');
    expect(barrel).toContain(
      "import supervisionDecisionsRoute from './supervision-decisions.routes';",
    );
    expect(barrel).toContain('.use(supervisionDecisionsRoute)');
  });

  test('another path under /supervision is not served by it (404)', async () => {
    const res = await supervisionDecisionsRoutes.handle(
      new Request('http://localhost/supervision/unknown'),
    );
    expect(res.status).toBe(404);
  });
});
