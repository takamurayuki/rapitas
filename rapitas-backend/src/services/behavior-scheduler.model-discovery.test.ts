/**
 * behavior-scheduler model-discovery wiring test
 *
 * Proves the minute tick runs the daily new-model discovery at 8:00 and only
 * then, that a failing discovery does not stop the tick, and that the 9:00
 * work is untouched.
 */
import { describe, it, expect, mock, beforeEach, afterEach, setSystemTime } from 'bun:test';

const discoveryCalls: number[] = [];
let discoveryShouldThrow = false;
let stallCalls = 0;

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
mock.module('../../services/goals/goal-stall-notice', () => ({
  notifyStalledGoals: async () => {
    stallCalls++;
  },
}));
mock.module('../../services/ai/model-discovery/new-model-discovery', () => ({
  runDailyModelDiscovery: async () => {
    discoveryCalls.push(1);
    if (discoveryShouldThrow) throw new Error('boom');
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

describe('BehaviorScheduler model discovery wiring', () => {
  beforeEach(() => {
    discoveryCalls.length = 0;
    discoveryShouldThrow = false;
    stallCalls = 0;
  });
  afterEach(() => setSystemTime());

  it('calls discovery only at 08:00', async () => {
    await tickAt('2026-12-22T08:00:10');
    expect(discoveryCalls).toHaveLength(1);
    for (const t of ['2026-12-22T07:59:10', '2026-12-22T08:01:10', '2026-12-22T09:00:10']) {
      await tickAt(t);
    }
    expect(discoveryCalls).toHaveLength(1);
  });

  it('a throwing discovery does not break the tick', async () => {
    discoveryShouldThrow = true;
    await tickAt('2026-12-22T08:00:10');
    expect(discoveryCalls).toHaveLength(1);
  });

  it('leaves the 9:00 goal stall work alone', async () => {
    await tickAt('2026-12-22T09:00:10');
    expect(stallCalls).toBe(1);
  });
});
