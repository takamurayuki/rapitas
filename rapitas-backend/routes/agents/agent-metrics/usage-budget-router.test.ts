/**
 * usage-budget-router tests
 *
 * Drives the HTTP contract end-to-end over the real service and an in-memory
 * store: theme usage query parameters (400 on bad tz/days) and the
 * classification-rule round trip.
 */
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import { createUsageBudgetRouter } from './usage-budget-router';
import { createUsageBudgetService } from '../../../services/usage-budget/usage-budget-service';
import { MemoryStore } from '../../../services/usage-budget/usage-budget-memory-store.test-helpers';
import type { ThemeUsageResult } from './queries/theme-usage';

let store: MemoryStore;
const themeUsage = mock((_p: unknown) =>
  Promise.resolve({ days: 14, themes: [], daily: [] } as unknown as ThemeUsageResult),
);

function app() {
  const service = createUsageBudgetService({ store });
  return createUsageBudgetRouter({ service, getThemeUsage: themeUsage });
}

function req(method: string, path: string, body?: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  store = new MemoryStore();
  themeUsage.mockClear();
});

describe('GET /theme-usage', () => {
  test('passes days, tz offset and the saved rules to the query', async () => {
    store.rules = [{ id: 1, themeId: 2, keyword: 'x', sortOrder: 0, enabled: true }];
    const res = await app().handle(req('GET', '/theme-usage?days=30&tzOffsetMinutes=540'));
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
    expect(themeUsage.mock.calls[0][0]).toEqual({
      days: 30,
      tzOffsetMinutes: 540,
      rules: store.rules,
    });
  });

  test.each(['/theme-usage?days=0', '/theme-usage?days=91', '/theme-usage?tzOffsetMinutes=900'])(
    '%s → 400',
    async (path) => {
      const res = await app().handle(req('GET', path));
      expect(res.status).toBe(400);
    },
  );
});

describe('classification rule endpoints', () => {
  test('rules round-trip and reject invalid entries', async () => {
    const put = await app().handle(
      req('PUT', '/usage-budget/rules', { rules: [{ themeId: 3, keyword: 'ui' }] }),
    );
    expect(put.status).toBe(200);
    const get = await app().handle(req('GET', '/usage-budget/rules'));
    expect((await get.json()).data).toEqual([
      { id: 1, themeId: 3, keyword: 'ui', sortOrder: 0, enabled: true },
    ]);
    const bad = await app().handle(req('PUT', '/usage-budget/rules', { rules: [{ themeId: 3 }] }));
    expect(bad.status).toBe(400);
  });

  test('a store failure maps to 500', async () => {
    store.getRules = async () => {
      throw new Error('db down');
    };
    const res = await app().handle(req('GET', '/usage-budget/rules'));
    expect(res.status).toBe(500);
  });
});
