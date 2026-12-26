/**
 * usage-budget-store unit tests
 *
 * Runs the store over a fake UsageBudgetDb: rule replacement and the explicit
 * error when the running Prisma client predates usage-budget.prisma.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import { createUsageBudgetStore, type UsageBudgetDb } from './usage-budget-store';

function fakeDb() {
  const state = {
    rules: [] as Array<{
      id: number;
      themeId: number;
      keyword: string;
      sortOrder: number;
      enabled: boolean;
    }>,
  };
  const db: UsageBudgetDb = {
    usageClassificationRule: {
      findMany: async () => [...state.rules].sort((a, b) => a.sortOrder - b.sortOrder),
      deleteMany: async () => {
        state.rules = [];
      },
      create: async ({ data }) => {
        state.rules.push({ id: state.rules.length + 1, ...data });
      },
    },
    $transaction: async (fn) => fn(db),
  };
  return { db, state };
}

let f: ReturnType<typeof fakeDb>;
beforeEach(() => {
  f = fakeDb();
});

describe('createUsageBudgetStore', () => {
  test('replaceRules swaps the whole rule list', async () => {
    const store = createUsageBudgetStore(f.db);
    await store.replaceRules([{ themeId: 1, keyword: 'a', sortOrder: 1, enabled: true }]);
    await store.replaceRules([{ themeId: 2, keyword: 'b', sortOrder: 0, enabled: false }]);
    expect(await store.getRules()).toEqual([
      { id: 1, themeId: 2, keyword: 'b', sortOrder: 0, enabled: false },
    ]);
  });

  test('throws an explicit restart hint when the Prisma client lacks the delegates', async () => {
    const store = createUsageBudgetStore({} as unknown as UsageBudgetDb);
    await expect(store.getRules()).rejects.toThrow(/restart the server/);
  });
});
