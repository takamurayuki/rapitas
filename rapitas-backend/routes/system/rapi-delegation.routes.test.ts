/**
 * rapi-delegation.routes.test
 *
 * Task 1746: the delegation route only reads. No method can enable a kind over
 * HTTP; the start-up setting is the only switch.
 */
import { describe, expect, test } from 'bun:test';
import { createRapiDelegationRoutes, type DelegationOverview } from './rapi-delegation.routes';

const overview: DelegationOverview = {
  enabled: ['criteria_adoption'],
  kinds: [
    {
      category: 'criteria_adoption',
      state: 'active',
      activationId: 'a',
      baselineBad: 1,
      recentBad: 0,
      reason: 'listed',
      at: '2026-12-04T00:00:00.000Z',
    },
  ],
};
let reads = 0;
const app = createRapiDelegationRoutes(async () => {
  reads += 1;
  return overview;
});
const call = (method: string) =>
  app.handle(
    new Request('http://localhost/supervision/delegation', {
      method,
      headers: { 'content-type': 'application/json', 'x-rapitas-source': 'ui' },
      ...(method === 'GET'
        ? {}
        : { body: JSON.stringify({ category: 'design_choice', enabled: true }) }),
    }),
  );

describe('rapi delegation routes', () => {
  test('GET returns the overview', async () => {
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, ...overview });
  });

  test.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s cannot change delegation', async (method) => {
    const before = reads;
    const res = await call(method);
    expect(res.status).toBe(404);
    expect(reads).toBe(before);
  });
});
