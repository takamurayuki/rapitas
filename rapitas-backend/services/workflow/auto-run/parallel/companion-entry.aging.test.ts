/**
 * companion-entry.aging.test
 *
 * Task 1820: when the head is not evaluated (handed to companion selection, per-theme limit,
 * resource gate) the reason and the waiting urgent/high tasks are recorded; nothing waiting
 * records nothing. Run on its own: bun's mock.module is process-global.
 */
import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('./theme-active-set', () => ({
  parseCompanions: () => [],
  loadThemeActiveSet: async () => ({}),
  activeTaskIds: () => [7],
}));
let effective = 2;
mock.module('../auto-run-concurrency', () => ({
  resolveAutoRunMaxConcurrencyPerTheme: async () => ({ effective }),
}));
let held = false;
mock.module('../auto-run-advance-gates', () => ({
  peekCalendarHold: async () => false,
  peekMergeBarrierHold: () => false,
  checkResourceContentionGate: async () => held,
}));
mock.module('./companion-selection', () => ({ selectCompanionTask: async () => ({}) }));

const { delegateToCompanionSelection } = await import('./companion-entry');
const aging = await import('../auto-run-wait-aging');
let rows: Array<Record<string, unknown>> = [];
let readFails = false;
const prisma = {
  task: {
    findMany: async () => {
      if (readFails) throw new Error('db down');
      return rows;
    },
  },
} as unknown as Parameters<typeof delegateToCompanionSelection>[0];
const row = (id: number, priority: string) => ({
  id,
  status: 'todo',
  workflowStatus: 'plan_approved',
  priority,
  createdAt: new Date(1_000),
  complexityScore: null,
});

let events: Array<Record<string, unknown>> = [];
beforeEach(() => {
  effective = 2;
  held = false;
  events = [];
  readFails = false;
  rows = [row(1803, 'urgent')];
  aging.resetWaitAging();
  aging.setAgingEmit((f) => events.push(f));
});
afterAll(() => {
  aging.resetWaitAging();
  aging.setAgingEmit();
  mock.restore();
});

const waitFor = (reason: string) => async () => {
  expect(await delegateToCompanionSelection(prisma, 3, 'priority')).toBe(true);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    cause: 'head_not_evaluated',
    theme: 3,
    reason,
    waiting: [{ task: 1803, aged: false }],
  });
};

describe('delegateToCompanionSelection — head skipped is recorded (task 1820)', () => {
  it('handed to companion selection', waitFor('delegated_companion'));
  it('per-theme limit below 2', async () => {
    effective = 1;
    await waitFor('per_theme_limit')();
  });
  it('resource gate holds', async () => {
    held = true;
    await waitFor('resource_gate')();
  });
  it('nothing waiting: nothing recorded', async () => {
    rows = [row(5, 'low')];
    expect(await delegateToCompanionSelection(prisma, 3, 'priority')).toBe(true);
    expect(events).toHaveLength(0);
  });

  it('the read failing leaves the branch unchanged and records nothing', async () => {
    readFails = true;
    expect(await delegateToCompanionSelection(prisma, 3, 'priority')).toBe(true);
    expect(events).toHaveLength(0);
  });

  it('the first branch starts the clock: a later pass sees the wait grow', async () => {
    let t = 1_000_000;
    aging.resetWaitAging(() => t);
    await delegateToCompanionSelection(prisma, 3, 'priority');
    t += 2_700_000;
    held = true; // another reason, so the 5-minute throttle of the first reason is not in the way
    await delegateToCompanionSelection(prisma, 3, 'priority');
    expect(events[1]).toMatchObject({
      reason: 'resource_gate',
      waiting: [{ task: 1803, aged: true }],
    });
  });
});
