/**
 * usage-budget-memory-store test helpers
 *
 * In-memory UsageBudgetStore shared by the service and router tests.
 */
import type { UsageBudgetStore } from './usage-budget-store';
import type { ClassificationRule } from './usage-budget-types';

/** In-memory store; fields are public so tests can assert on state. */
export class MemoryStore implements UsageBudgetStore {
  rules: ClassificationRule[] = [];
  async getRules() {
    return [...this.rules];
  }
  async replaceRules(rules: ClassificationRule[]) {
    this.rules = rules.map((r, i) => ({ ...r, id: i + 1 }));
  }
}
