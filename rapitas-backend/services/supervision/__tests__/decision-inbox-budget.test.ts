import { describe, expect, test } from 'bun:test';
import { collectBudgetHalts } from '../decision-inbox-budget';
import { fakeInboxStore } from './decision-inbox-fakes';

describe('collectBudgetHalts', () => {
  test('includes only tasks halted by the cost cap', async () => {
    const store = fakeInboxStore({
      findHaltedTasks: async () => [
        { id: 1, title: 'cost', haltReason: 'budget_cost_exceeded' },
        { id: 2, title: 'time', haltReason: 'budget_time_exceeded' },
        { id: 3, title: 'noprog', haltReason: 'no_progress' },
        { id: 4, title: 'review', haltReason: 'awaiting_review_decision' },
        { id: 5, title: 'none', haltReason: null },
      ],
    });
    const items = await collectBudgetHalts(store);
    expect(items.map((i) => i.taskId)).toEqual([1]);
    expect(items[0]).toMatchObject({ kind: 'budgetHalt', recommended: '', recommendedReason: '' });
    expect(items[0]!.summary).toContain('cost');
  });

  test('empty input yields an empty list', async () => {
    expect(await collectBudgetHalts(fakeInboxStore())).toEqual([]);
  });
});
