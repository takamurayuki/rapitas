/**
 * workflow-runner-plan-approval.cancelled.test
 *
 * A cancelled task sitting at plan_created is never auto-approved (task 2303), both from
 * settlePlanCreated and through the item loop. The database and the loop collaborators are doubles.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { QueueItem } from './workflow-queue';

type Row = { status: string; workflowStatus: string; updatedAt: Date };
let row: Row;
let growthHook: (() => void) | null = null;

const updateMany = mock(
  async (args: {
    where: { workflowStatus: string; updatedAt: Date };
    data: { workflowStatus: string; status: string };
  }) => {
    const { where, data } = args;
    if (where.workflowStatus !== row.workflowStatus) return { count: 0 };
    if (where.updatedAt.getTime() !== row.updatedAt.getTime()) return { count: 0 };
    row = { ...row, ...data };
    return { count: 1 };
  },
);
const prisma = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(prisma),
  task: { updateMany, findUnique: async () => ({ ...row }) },
  workflowTransition: { findFirst: async () => null, create: async () => ({}) },
};
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

mock.module('../../config', () => ({ prisma }));
mock.module('../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('./plan-growth/plan-growth-gate', () => ({
  PLAN_GROWTH_HOLD_CAUSE: 'plan_growth_hold',
  MAX_CARVE_OUTS: 2,
  evaluatePlanGrowth: async () => {
    growthHook?.();
    return { verdict: 'pass', content: null };
  },
}));
mock.module('./workflow-runner-item-helpers', () => ({
  shouldAutoApprovePlan: async () => true,
  resolveMaxIterations: () => 5,
  resolvePhaseTimeoutMs: async () => 1_000,
  raceWorkflowAdvance: async () => ({ success: true, status: 'in_progress' }),
  waitBeforeNextPhase: async () => {},
  propagateSubtaskCompletion: () => {},
  notifyParentOnSubtaskFailure: async () => {},
  stopFailedPhaseAgents: async () => {},
  logPhaseFailure: () => {},
  slowQueueFields: () => ({}),
}));
mock.module('../task/task-resolver', () => ({
  resolveTaskWorkflowState: async () => ({
    id: 1,
    status: row.status,
    workflowStatus: row.workflowStatus,
    workflowMode: null,
    parentId: null,
  }),
  taskRowConfirmedAbsent: async () => false,
}));
mock.module('./workflow-runner-item-claim', () => ({
  claimOf: () => ({ itemId: 9, claimedAt: null }),
  claimAdvance: async (o: unknown) => o,
  handOffAfterAdvance: async () => false,
  isClaimStillOwned: async () => true,
  runIfOwned: async () => ({ ran: true }),
}));
const startPhaseUnlessHalted = mock(async () => null);
mock.module('./workflow-runner-halt-guard', () => ({ startPhaseUnlessHalted }));
mock.module('./workflow-runner-queue-guard', () => ({ guardQueueWrites: (q: unknown) => q }));

const { settlePlanCreated } = await import('./workflow-runner-plan-approval');
const { runItemPhaseLoop } = await import('./workflow-runner-item-loop');

const updateStatus = mock(async (..._args: unknown[]) => true);
const broadcast = mock((..._args: unknown[]) => {});
const step = () => settlePlanCreated({ updateStatus }, { id: 9, taskId: 1 }, broadcast);
const cancel = () => (row = { ...row, status: 'cancelled', updatedAt: new Date(1) });

beforeEach(() => {
  row = { status: 'todo', workflowStatus: 'plan_created', updatedAt: new Date(0) };
  growthHook = null;
  updateMany.mockClear();
  updateStatus.mockClear();
  broadcast.mockClear();
  startPhaseUnlessHalted.mockClear();
});

describe('plan auto-approval of a cancelled task (task 2303)', () => {
  test('leaves a cancelled plan_created task unapproved', async () => {
    cancel();
    expect(await step()).toBe('break');
    expect(row).toMatchObject({ status: 'cancelled', workflowStatus: 'plan_created' });
    expect(updateMany).not.toHaveBeenCalled();
    expect(updateStatus).toHaveBeenCalledWith(9, 'cancelled', { currentPhase: 'plan_created' });
    expect(broadcast).toHaveBeenCalledWith(9, 1, 'execution_cancelled', 'plan_created');
  });

  test('does not approve a task cancelled during judging', async () => {
    growthHook = cancel;
    expect(await step()).toBe('continue');
    expect(row).toMatchObject({ status: 'cancelled', workflowStatus: 'plan_created' });
    growthHook = null;
    expect(await step()).toBe('break');
    expect(row).toMatchObject({ status: 'cancelled', workflowStatus: 'plan_created' });
  });

  test('the item loop leaves a cancelled plan_created task unapproved', async () => {
    cancel();
    const deps = {
      queue: { updateStatus },
      orchestrator: {},
      broadcastItemUpdate: broadcast,
      logPhaseTransition: async () => {},
    } as unknown as Parameters<typeof runItemPhaseLoop>[0];
    const item = { id: 9, taskId: 1, startedAt: null } as unknown as QueueItem;

    await runItemPhaseLoop(deps, item, { currentPhase: 'draft' } as never, new AbortController());

    expect(row).toMatchObject({ status: 'cancelled', workflowStatus: 'plan_created' });
    expect(updateStatus).toHaveBeenCalledTimes(1);
    expect(updateStatus).toHaveBeenCalledWith(9, 'cancelled', { currentPhase: 'plan_created' });
    expect(startPhaseUnlessHalted).not.toHaveBeenCalled();
  });
});
