/**
 * Decision inbox: budget halts
 *
 * Tasks stopped because they hit the cost cap, which only a person can lift.
 * Other halt reasons (time, attempts, no progress) are not in scope.
 */
import {
  BUDGET_COST_HALT_REASON,
  type DecisionItem,
  type InboxStore,
} from './decision-inbox-types';

/**
 * Collect the tasks halted by the cost budget.
 *
 * @param store - Inbox read store / 読み取りストア
 * @returns One item per cost-halted task / 費用停止のタスクごとの項目
 */
export async function collectBudgetHalts(store: InboxStore): Promise<DecisionItem[]> {
  const tasks = await store.findHaltedTasks();
  return (
    tasks
      // Exact match on purpose: the other budget_* reasons recover on their own or need no money decision.
      .filter((t) => t.haltReason === BUDGET_COST_HALT_REASON)
      .map((t) => ({
        taskId: t.id,
        kind: 'budgetHalt' as const,
        summary: `費用の上限で停止中: ${t.title}`,
        recommended: '',
        recommendedReason: '',
      }))
  );
}
