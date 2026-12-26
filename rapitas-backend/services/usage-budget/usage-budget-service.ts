/**
 * usage-budget-service
 *
 * Classification-rule read and replace with input validation, used by the theme
 * usage aggregation. Nothing here blocks, defers or throttles an execution.
 */
import type { ClassificationRule } from './usage-budget-types';
import type { UsageBudgetStore } from './usage-budget-store';

const MAX_KEYWORD_LENGTH = 100;

/** Rejected input — routes map this to HTTP 400. */
export class UsageBudgetValidationError extends Error {}

/** Collaborators, injected so tests run without a database. */
export interface UsageBudgetDeps {
  store: UsageBudgetStore;
}

/**
 * Build the usage-budget service over the given collaborators.
 *
 * @param deps - Rule store / 依存関係
 * @returns Service operations / サービス操作
 */
export function createUsageBudgetService(deps: UsageBudgetDeps) {
  async function replaceRules(raw: unknown): Promise<ClassificationRule[]> {
    await deps.store.replaceRules(parseRules(raw));
    return deps.store.getRules();
  }

  return {
    getRules: () => deps.store.getRules(),
    replaceRules,
  };
}

/** Service instance type. */
export type UsageBudgetService = ReturnType<typeof createUsageBudgetService>;

function parseRules(raw: unknown): ClassificationRule[] {
  if (!Array.isArray(raw)) throw new UsageBudgetValidationError('rules must be an array');
  return raw.map((r, i) => {
    const o = (r ?? {}) as Record<string, unknown>;
    const keyword = typeof o.keyword === 'string' ? o.keyword.trim() : '';
    if (keyword.length === 0 || keyword.length > MAX_KEYWORD_LENGTH) {
      throw new UsageBudgetValidationError(
        `rules[${i}].keyword must be 1-${MAX_KEYWORD_LENGTH} chars`,
      );
    }
    if (typeof o.themeId !== 'number' || !Number.isInteger(o.themeId) || o.themeId <= 0) {
      throw new UsageBudgetValidationError(`rules[${i}].themeId must be a positive integer`);
    }
    const sortOrder = o.sortOrder === undefined ? i : o.sortOrder;
    if (typeof sortOrder !== 'number' || !Number.isInteger(sortOrder)) {
      throw new UsageBudgetValidationError(`rules[${i}].sortOrder must be an integer`);
    }
    return { themeId: o.themeId, keyword, sortOrder, enabled: o.enabled !== false };
  });
}
