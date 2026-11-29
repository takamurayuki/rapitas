import { describe, expect, test } from 'bun:test';
import { createSupervisionDecisionsRoutes } from './supervision-decisions.routes';
import type { DecisionList } from '../../services/supervision/decision-inbox-types';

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
