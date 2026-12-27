/**
 * usage-budget-service unit tests
 *
 * Runs the classification-rule service against an in-memory store: defaults on
 * save and input validation.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import { createUsageBudgetService, UsageBudgetValidationError } from './usage-budget-service';
import { MemoryStore } from './usage-budget-memory-store.test-helpers';

let store: MemoryStore;

function service() {
  return createUsageBudgetService({ store });
}

beforeEach(() => {
  store = new MemoryStore();
});

describe('replaceRules', () => {
  test('stores trimmed rules with default sortOrder and enabled', async () => {
    const rules = await service().replaceRules([{ themeId: 2, keyword: ' bug ' }]);
    expect(rules).toEqual([{ id: 1, themeId: 2, keyword: 'bug', sortOrder: 0, enabled: true }]);
  });

  test('rejects empty keywords and non-positive themeIds', async () => {
    await expect(service().replaceRules([{ themeId: 2, keyword: ' ' }])).rejects.toBeInstanceOf(
      UsageBudgetValidationError,
    );
    await expect(service().replaceRules([{ themeId: 0, keyword: 'x' }])).rejects.toBeInstanceOf(
      UsageBudgetValidationError,
    );
    await expect(service().replaceRules('nope')).rejects.toBeInstanceOf(UsageBudgetValidationError);
  });
});
