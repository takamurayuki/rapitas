/**
 * usage-budget-store
 *
 * Persistence for the classification rules through a narrow `UsageBudgetDb`
 * interface (only the delegates this feature uses) and the `UsageBudgetStore`
 * the service depends on. NOT responsible for validation.
 */
import { prisma } from '../../config/database';
import type { ClassificationRule } from './usage-budget-types';

interface RuleRow {
  id: number;
  themeId: number;
  keyword: string;
  sortOrder: number;
  enabled: boolean;
}

/** Only the Prisma delegates this feature touches. */
export interface UsageBudgetDb {
  usageClassificationRule: {
    findMany(args: { orderBy: Array<Record<string, 'asc' | 'desc'>> }): Promise<RuleRow[]>;
    deleteMany(args: Record<string, never>): Promise<unknown>;
    create(args: { data: Omit<ClassificationRule, 'id'> }): Promise<unknown>;
  };
  $transaction<T>(fn: (tx: UsageBudgetDb) => Promise<T>): Promise<T>;
}

/** Persistence operations the usage-budget service depends on. */
export interface UsageBudgetStore {
  getRules(): Promise<ClassificationRule[]>;
  replaceRules(rules: ClassificationRule[]): Promise<void>;
}

// NOTE: Cast through unknown on purpose — the generated Prisma client only
// gains these delegates after the user restarts the server (prisma generate is
// never run by agents), and tests inject an in-memory UsageBudgetDb. A name
// drift against usage-budget.prisma is caught by usage-budget-schema-drift.test.ts.
const defaultDb = prisma as unknown as UsageBudgetDb;

/**
 * Fail loudly (instead of a TypeError deep inside a handler) when the running
 * Prisma client predates usage-budget.prisma.
 */
function assertDelegates(db: UsageBudgetDb): void {
  if (!db.usageClassificationRule) {
    throw new Error(
      'UsageBudget models are missing from the Prisma client — restart the server to regenerate it',
    );
  }
}

/**
 * Build a store over a UsageBudgetDb (the live Prisma client by default).
 *
 * @param db - Delegate source / Prisma delegate の供給元
 * @returns Store / ストア
 */
export function createUsageBudgetStore(db: UsageBudgetDb = defaultDb): UsageBudgetStore {
  const ready = (): UsageBudgetDb => {
    assertDelegates(db);
    return db;
  };

  return {
    async getRules() {
      const rows = await ready().usageClassificationRule.findMany({
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
      return rows.map((r) => ({
        id: r.id,
        themeId: r.themeId,
        keyword: r.keyword,
        sortOrder: r.sortOrder,
        enabled: r.enabled,
      }));
    },

    async replaceRules(rules) {
      await ready().$transaction(async (tx) => {
        await tx.usageClassificationRule.deleteMany({});
        for (const r of rules) {
          await tx.usageClassificationRule.create({
            data: {
              themeId: r.themeId,
              keyword: r.keyword,
              sortOrder: r.sortOrder,
              enabled: r.enabled,
            },
          });
        }
      });
    },
  };
}
