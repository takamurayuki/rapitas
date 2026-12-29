/**
 * behavior-scheduler milestone-notice wiring test
 *
 * Proves the scheduler runs the milestone confirmation check at start and on
 * the 9:00 tick only, and that a failing check does not stop the tick.
 */
import { describe, it, expect, mock, beforeEach, afterEach, setSystemTime } from 'bun:test';

let checks = 0;
let checkShouldThrow = false;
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
mock.module('../../services/goals/goal-stall-notice', () => ({ notifyStalledGoals: noop }));
mock.module('../../services/goals/milestone-confirm-notice', () => ({
  notifyReadyMilestones: async () => {
    checks++;
    if (checkShouldThrow) throw new Error('boom');
  },
}));

const { BehaviorScheduler } = await import('./behavior-scheduler');

const flush = () => new Promise((r) => setTimeout(r, 50));

/** Start the scheduler, let the start-up work settle, then run one tick. */
async function startAndTick(iso: string) {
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
  await flush();
  const atStart = checks;
  setSystemTime(new Date(iso));
  await cb?.();
  BehaviorScheduler.stop();
  return { atStart, onTick: checks - atStart };
}

describe('BehaviorScheduler milestone confirm wiring', () => {
  beforeEach(() => {
    checks = 0;
    checkShouldThrow = false;
    remindCalls = 0;
  });
  afterEach(() => setSystemTime());

  it('runs the milestone check at scheduler start', async () => {
    expect((await startAndTick('2026-12-22T10:30:10')).atStart).toBe(1);
  });

  it('runs the milestone check on the 9:00 tick', async () => {
    expect((await startAndTick('2026-12-22T09:00:10')).onTick).toBe(1);
  });

  it('does not run it on the 8:59 or 10:00 tick', async () => {
    for (const t of ['2026-12-22T08:59:10', '2026-12-22T10:00:10']) {
      checks = 0;
      expect((await startAndTick(t)).onTick).toBe(0);
    }
  });

  it('a throwing check does not break start or the 9 AM tick', async () => {
    checkShouldThrow = true;
    const result = await startAndTick('2026-12-22T09:00:10');
    expect(result).toEqual({ atStart: 1, onTick: 1 });
    expect(remindCalls).toBe(1);
  });
});
