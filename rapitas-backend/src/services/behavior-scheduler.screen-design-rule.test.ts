/**
 * behavior-scheduler design-rule proposal wiring test
 *
 * Proves the minute tick runs the design-rule proposals on Monday 7:05 only.
 */
import { describe, it, expect, mock, beforeEach, afterEach, setSystemTime } from 'bun:test';

const discoveryCalls: number[] = [];
let discoveryShouldThrow = false;
const proposalCalls: number[] = [];
let proposalShouldThrow = false;

const noop = async () => undefined;
mock.module('./user-behavior-service', () => ({
  UserBehaviorService: { updateBehaviorSummary: noop },
}));
mock.module('../../services/memory', () => ({ memoryTaskQueue: { enqueue: noop } }));
mock.module('../../services/memory/knowledge-reminder', () => ({ scanAndRemind: noop }));
mock.module('../../services/memory/contradiction-sweep', () => ({ drainStaleConflicts: noop }));
mock.module('../../services/memory/contradiction-negative-cleanup', () => ({
  cleanupNegativeContradictions: noop,
}));
mock.module('../../services/memory/validation', () => ({ revalidatePendingBacklog: noop }));
mock.module('../../services/workflow/learning/workflow-learning-optimizer', () => ({
  generateOptimizationRules: noop,
}));
mock.module('../../services/scheduling/recurring-task-service', () => ({
  processAllPendingRecurrences: noop,
}));
mock.module('../../services/misc/tech-debt-liquidator', () => ({ runScheduledTechDebtScan: noop }));
mock.module('../../services/analytics/project-health-monitor', () => ({
  runProjectHealthScan: noop,
}));
mock.module('../../services/ai/weekly-review-service', () => ({ generateWeeklyReview: noop }));
mock.module('../../config/database', () => ({ prisma: {} }));
mock.module('../../services/workflow/screen-mock/screen-design-rule-proposal', () => ({
  runScreenDesignRuleProposals: async () => {
    proposalCalls.push(1);
    if (proposalShouldThrow) throw new Error('boom');
  },
}));
mock.module('../../services/self-learning/prompt-evolution-auto-approve', () => ({
  autoApproveEligibleProposals: noop,
}));
mock.module('../../services/self-learning/prompt-evolution-settle', () => ({
  settleApprovedEvolutions: noop,
}));
mock.module('../../services/goals/goal-stall-notice', () => ({ notifyStalledGoals: noop }));

const { BehaviorScheduler } = await import('./behavior-scheduler');

async function tickAt(iso: string) {
  const realSetInterval = globalThis.setInterval;
  let cb: (() => Promise<void>) | undefined;
  globalThis.setInterval = ((fn: () => Promise<void>, ms?: number) => {
    if (ms === 60_000) cb = fn;
    return 0 as unknown as NodeJS.Timeout;
  }) as typeof setInterval;
  try {
    BehaviorScheduler.start();
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  setSystemTime(new Date(iso));
  await cb?.();
  BehaviorScheduler.stop();
}

describe('BehaviorScheduler design rule proposal wiring', () => {
  beforeEach(() => {
    proposalCalls.length = 0;
    proposalShouldThrow = false;
  });
  afterEach(() => setSystemTime());

  it('月曜7時5分に提案を作る', async () => {
    // 2026-12-21 is a Monday.
    await tickAt('2026-12-21T07:05:10');
    expect(proposalCalls).toHaveLength(1);
    for (const t of ['2026-12-21T07:04:10', '2026-12-21T08:05:10', '2026-12-22T07:05:10']) {
      await tickAt(t);
    }
    expect(proposalCalls).toHaveLength(1);
  });

  it('a failing proposal does not break the tick', async () => {
    proposalShouldThrow = true;
    await tickAt('2026-12-21T07:05:10');
    expect(proposalCalls).toHaveLength(1);
  });
});
