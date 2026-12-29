/**
 * behavior-scheduler goal-stall wiring test
 *
 * Proves the minute tick calls the goal stall check at 9:00 and only then, and
 * that a failing check does not stop the other 9 AM work.
 */
import { describe, it, expect, mock, beforeEach, afterEach, setSystemTime } from 'bun:test';

const stallCalls: Date[] = [];
let stallShouldThrow = false;
let remindCalls = 0;

const noop = async () => undefined;
mock.module('./user-behavior-service', () => ({
  UserBehaviorService: { updateBehaviorSummary: noop },
}));
mock.module('../../services/memory', () => ({ memoryTaskQueue: { enqueue: noop } }));
mock.module('../../services/memory/knowledge-reminder', () => ({
  scanAndRemind: async () => {
    remindCalls++;
  },
}));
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
mock.module('../../services/goals/goal-stall-notice', () => ({
  notifyStalledGoals: async (now: Date) => {
    stallCalls.push(now);
    if (stallShouldThrow) throw new Error('boom');
  },
}));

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

describe('BehaviorScheduler goal stall wiring', () => {
  beforeEach(() => {
    stallCalls.length = 0;
    stallShouldThrow = false;
    remindCalls = 0;
  });
  afterEach(() => setSystemTime());

  it('calls the goal stall check on the 9:00 tick', async () => {
    await tickAt('2026-12-22T09:00:10');
    expect(stallCalls).toHaveLength(1);
  });

  it('does not call it at 8:59, 9:01 or 10:00', async () => {
    for (const t of ['2026-12-22T08:59:10', '2026-12-22T09:01:10', '2026-12-22T10:00:10']) {
      await tickAt(t);
    }
    expect(stallCalls).toHaveLength(0);
  });

  it('a throwing check does not break the 9 AM tick', async () => {
    stallShouldThrow = true;
    await tickAt('2026-12-22T09:00:10');
    expect(stallCalls).toHaveLength(1);
    expect(remindCalls).toBe(1);
  });
});
