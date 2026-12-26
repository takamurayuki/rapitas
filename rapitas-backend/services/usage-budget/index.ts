/**
 * usage-budget — barrel
 *
 * Re-exports the classification-rule and usage-math API and wires the default
 * service instance to the live store.
 */
import { createUsageBudgetStore } from './usage-budget-store';
import { createUsageBudgetService } from './usage-budget-service';

export * from './usage-budget-types';
export * from './usage-budget-math';
export {
  createUsageBudgetStore,
  type UsageBudgetStore,
  type UsageBudgetDb,
} from './usage-budget-store';
export {
  createUsageBudgetService,
  UsageBudgetValidationError,
  type UsageBudgetService,
  type UsageBudgetDeps,
} from './usage-budget-service';

/** Process-wide service bound to the live database. */
export const usageBudgetService = createUsageBudgetService({
  store: createUsageBudgetStore(),
});
