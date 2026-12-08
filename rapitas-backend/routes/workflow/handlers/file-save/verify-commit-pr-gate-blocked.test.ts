/**
 * verify-commit-pr-gate-blocked tests — a gate failure whose signature equals
 * the last verify_repair bounce holds (blocked + diagnosis) instead of
 * re-running the implementer; a different failure still bounces.
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  metadataOf,
} from '../../../../tests/helpers/blocked-write-fake-db';

let priorTransition: { metadata: string; createdAt: Date } | null = null;
mock.module('../../../../config', () => ({
  prisma: {
    workflowTransition: { findFirst: () => Promise.resolve(priorTransition) },
    task: { updateMany: () => Promise.resolve({ count: 1 }) },
  },
}));
// The holds run through the real durable writer, so the rows counted are the ones it leaves.
let fake = createBlockedWriteFakeDb({ tasks: [{ id: 912 }] });
mock.module('../../../../config/database', () => ({
  prisma: {
    get task() {
      return fake.db.task;
    },
    get workflowTransition() {
      return fake.db.workflowTransition;
    },
    $transaction: <T>(fn: (tx: unknown) => Promise<T>) => fake.db.$transaction(fn),
  },
}));
mock.module('../../../../services/workflow/worktree-rebuild-recovery', () => ({
  notifyRecoveryFallbackBlocked: () => Promise.resolve(),
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));
const failed: string[] = [];
mock.module('./shared', () => ({
  markLatestExecutionFailed: (_id: number, msg: string) => {
    failed.push(msg);
    return Promise.resolve();
  },
}));
mock.module('../../../../services/workflow/verify-self-repair-budget', () => ({
  resolveRepairWindowStart: () => Promise.resolve(null),
}));
const repairCalls: string[] = [];
// When set, the mocked repair stops the loop the way the real cutoff does: it records its row first.
let repeatedReasonStop = false;
mock.module('../../../../services/workflow/verify-self-repair', () => ({
  attemptVerifyRepair: (_id: number, _s: string, reason: string) => {
    repairCalls.push(reason);
    if (!repeatedReasonStop) {
      return Promise.resolve({ bounced: true, newStatus: 'plan_approved', attempt: 2 });
    }
    fake.state.rows.push({
      id: 1,
      taskId: 912,
      cause: 'verify_repair_non_convergence',
      createdAt: new Date(),
      toStatus: 'verify_done',
      metadata: JSON.stringify({ reason, repeatedReason: reason }),
    });
    return Promise.resolve({ bounced: false, cutoffRecorded: true, repeatedReasonCutoff: true });
  },
}));

const { handleVerifyGateBlocked, gateFailureSignature, findRepeatedGateFailure } =
  await import('./verify-commit-pr-gate-blocked');

const REASON =
  '自動検証に失敗しました（自動検証: lint=ok / typecheck=ok / test=ok / format=ok / runtime=UNVERIFIED）。ローカルコミットは保持し、push/PR を中止してタスクをブロックしました。';

beforeEach(() => {
  fake = createBlockedWriteFakeDb({ tasks: [{ id: 912, workflowStatus: 'verify_done' }] });
  failed.length = 0;
  repairCalls.length = 0;
  repeatedReasonStop = false;
});

test('signature strips the prose around the check summary', () => {
  expect(gateFailureSignature(REASON)).toBe(
    '自動検証: lint=ok / typecheck=ok / test=ok / format=ok / runtime=UNVERIFIED',
  );
  expect(gateFailureSignature('plain reason')).toBe('plain reason');
});

test('same signature as the last bounce → hold: blocked + diagnosis, no implementer re-run', async () => {
  priorTransition = {
    metadata: JSON.stringify({ attempt: 1, max: 10, reason: REASON }),
    createdAt: new Date('2026-09-13T12:00:00Z'),
  };
  expect(await findRepeatedGateFailure(912, REASON)).toMatchObject({ attempt: 1 });
  const out = await handleVerifyGateBlocked({
    taskId: 912,
    gateReason: REASON,
    gateRecoveryBlocked: null,
    savedContent: '# verify',
  });
  expect(out).toEqual({});
  expect(repairCalls).toEqual([]);
  expect(fake.state.tasks[0].status).toBe('blocked');
  expect(failed).toEqual([REASON]);
  expect(fake.state.rows).toHaveLength(1);
  expect(fake.state.rows[0]).toMatchObject({
    taskId: 912,
    cause: 'verification_gate_repeat_hold',
  });
  expect(metadataOf(fake.state.rows[0])).toMatchObject({
    priorAttempt: 1,
    reason: REASON,
    taskStatusTo: 'blocked',
  });
});

test('unavailable contamination recovery holds with one verification_gate_failed row', async () => {
  await handleVerifyGateBlocked({
    taskId: 912,
    gateReason: REASON,
    gateRecoveryBlocked: 'recovery_already_used',
    savedContent: '# verify',
  });
  expect(repairCalls).toEqual([]);
  expect(fake.state.tasks[0].status).toBe('blocked');
  expect(fake.state.rows).toHaveLength(1);
  expect(fake.state.rows[0]).toMatchObject({
    cause: 'verification_gate_failed',
    invariantViolation: true,
    toStatus: 'verify_done',
  });
  expect(metadataOf(fake.state.rows[0])).toMatchObject({
    reason: REASON,
    taskStatusTo: 'blocked',
    recoveryExhausted: true,
  });
});

test('a hold that cannot be written keeps its reason without marking a hold', async () => {
  fake.fail.taskUpdate = 2;
  await handleVerifyGateBlocked({
    taskId: 912,
    gateReason: REASON,
    gateRecoveryBlocked: 'recovery_already_used',
    savedContent: '# verify',
  });
  expect(fake.state.rows).toHaveLength(1);
  expect(fake.holdRows()).toHaveLength(0);
});

test('a different failure than the last bounce still goes to self-repair', async () => {
  priorTransition = {
    metadata: JSON.stringify({ attempt: 1, reason: '自動検証に失敗しました（lint=NG(2)）。' }),
    createdAt: new Date(),
  };
  const out = await handleVerifyGateBlocked({
    taskId: 912,
    gateReason: REASON,
    gateRecoveryBlocked: null,
    savedContent: '# verify',
  });
  expect(repairCalls).toEqual([REASON]);
  expect(out).toEqual({ newStatus: 'plan_approved' });
  expect(fake.state.rows).toHaveLength(0);
});

test('no prior bounce → self-repair as before', async () => {
  priorTransition = null;
  await handleVerifyGateBlocked({
    taskId: 912,
    gateReason: REASON,
    gateRecoveryBlocked: null,
    savedContent: '# verify',
  });
  expect(repairCalls).toEqual([REASON]);
});

test('a repeated-reason stop blocks the task and completes the cutoff row (task 1797)', async () => {
  priorTransition = null;
  repeatedReasonStop = true;
  const out = await handleVerifyGateBlocked({
    taskId: 912,
    gateReason: REASON,
    gateRecoveryBlocked: null,
    savedContent: '# verify',
  });
  expect(out).toEqual({});
  expect(fake.state.tasks[0].status).toBe('blocked');
  expect(fake.state.rows).toHaveLength(1);
  expect(fake.state.rows[0]).toMatchObject({ cause: 'verify_repair_non_convergence' });
  expect(metadataOf(fake.state.rows[0])).toMatchObject({ taskStatusTo: 'blocked' });
  expect(failed).toEqual([REASON]);
});

test('a repeated-reason stop whose hold cannot be written still fails the execution', async () => {
  priorTransition = null;
  repeatedReasonStop = true;
  fake.fail.taskUpdate = 2;
  await handleVerifyGateBlocked({
    taskId: 912,
    gateReason: REASON,
    gateRecoveryBlocked: null,
    savedContent: '# verify',
  });
  expect(fake.holdRows()).toHaveLength(0);
  expect(fake.state.rows).toHaveLength(1);
  expect(failed).toEqual([REASON]);
});
