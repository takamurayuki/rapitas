/**
 * blocked-write-support.test
 *
 * The options added for task 1669 (row columns, conflict code) and the helpers around the
 * aggregate writer: cutoff-cause lookup and the row kept when a hold cannot be written.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  metadataOf,
  type FakeRow,
} from '../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }] });
const prismaProxy = {
  get task() {
    return fake.db.task;
  },
  get workflowTransition() {
    return fake.db.workflowTransition;
  },
};
mock.module('../../config/database', () => ({ prisma: prismaProxy }));

const { writeBlockedTaskWithReason } = await import('./blocked-task-write');
const { blockTaskOrRecordReason, isBlockedTaskConflict, readRecordedCutoffCause, CUTOFF_CAUSES } =
  await import('./blocked-write-support');
const { VERIFY_NON_CONVERGENCE_CAUSE, VERIFY_REPAIR_LIFETIME_CAUSE } =
  await import('./blocked-task-policy');
const { INVARIANT_NON_CONVERGENCE_CAUSE } = await import('./verify-invariant-repair');
const { VERIFY_NON_REPAIRABLE_CAUSE } = await import('./verify-self-repair');

const input = {
  taskId: 1,
  cause: 'verify_validation_failed',
  reason: 'validator rejected the report',
  actor: 'verifier' as const,
  source: 'test',
};
const log = { error: mock(() => {}) };
const client = () => fake.db as never;

beforeEach(() => {
  fake = createBlockedWriteFakeDb({ tasks: [{ id: 1, workflowStatus: 'verify_done' }] });
  log.error.mockClear();
});

describe('aggregate writer options', () => {
  test('stores sessionId and the invariant columns on a new row', async () => {
    await writeBlockedTaskWithReason(client(), {
      ...input,
      sessionId: 42,
      invariantViolation: true,
      invariantMessage: 'broken',
      rowStatus: { fromStatus: null, toStatus: 'blocked' },
    });
    expect(fake.state.rows[0]).toMatchObject({
      sessionId: 42,
      invariantViolation: true,
      invariantMessage: 'broken',
      fromStatus: null,
      toStatus: 'blocked',
    });
  });

  test('completing a recorded row leaves its columns alone', async () => {
    fake = createBlockedWriteFakeDb({
      tasks: [{ id: 1 }],
      rows: [{ taskId: 1, cause: input.cause, sessionId: 7, metadata: '{}' }],
    });
    await writeBlockedTaskWithReason(client(), {
      ...input,
      sessionId: 99,
      invariantViolation: true,
      alreadyRecordedCause: input.cause,
    });
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0].sessionId).toBe(7);
    expect(fake.state.rows[0].invariantViolation).toBeUndefined();
  });

  test('a stale expected revision throws a conflict and writes nothing', async () => {
    const err = await writeBlockedTaskWithReason(client(), {
      ...input,
      expected: { updatedAt: new Date(0) },
    }).catch((e: unknown) => e);
    expect(isBlockedTaskConflict(err)).toBe(true);
    expect(fake.state.rows).toHaveLength(0);
    expect(fake.state.tasks[0].status).toBe('in-progress');
  });

  test('a write failure is not reported as a conflict', async () => {
    fake.fail.transitionCreate = 1;
    const err = await writeBlockedTaskWithReason(client(), input).catch((e: unknown) => e);
    expect(isBlockedTaskConflict(err)).toBe(false);
    expect(fake.state.tasks[0].status).toBe('in-progress');
  });
});

describe('cutoff causes', () => {
  test('match the constants of the modules that record them', () => {
    expect([...CUTOFF_CAUSES].sort()).toEqual(
      [
        VERIFY_NON_REPAIRABLE_CAUSE,
        VERIFY_NON_CONVERGENCE_CAUSE,
        VERIFY_REPAIR_LIFETIME_CAUSE,
        INVARIANT_NON_CONVERGENCE_CAUSE,
      ].sort(),
    );
  });

  test.each([...CUTOFF_CAUSES])('returns %s when it is the latest row', async (cause) => {
    fake = createBlockedWriteFakeDb({ rows: [{ taskId: 1, cause }] });
    expect(await readRecordedCutoffCause(1)).toBe(cause);
  });

  test('returns null for another latest cause, no row, or an unreadable log', async () => {
    fake = createBlockedWriteFakeDb({ rows: [{ taskId: 1, cause: 'verify_repair' }] });
    expect(await readRecordedCutoffCause(1)).toBeNull();
    expect(await readRecordedCutoffCause(2)).toBeNull();
    fake.db.workflowTransition.findFirst = async () => {
      throw new Error('read unavailable');
    };
    expect(await readRecordedCutoffCause(1)).toBeNull();
  });
});

describe('blockTaskOrRecordReason', () => {
  test('writes one hold row and returns true', async () => {
    expect(await blockTaskOrRecordReason(client(), input, log)).toBe(true);
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(1);
    expect(log.error).not.toHaveBeenCalled();
  });

  test('keeps a row without taskStatusTo when the hold cannot be written', async () => {
    fake.fail.taskUpdate = 1;
    const kept = await blockTaskOrRecordReason(
      client(),
      {
        ...input,
        sessionId: 3,
        rowStatus: { fromStatus: 'verify_done', toStatus: 'verify_done' },
        metadata: { findings: 1 },
      },
      log,
    );
    expect(kept).toBe(false);
    expect(fake.state.tasks[0].status).toBe('in-progress');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(0);
    const row = fake.state.rows[0] as FakeRow;
    expect(row).toMatchObject({ cause: input.cause, toStatus: 'verify_done', sessionId: 3 });
    expect(metadataOf(row)).toMatchObject({
      reason: input.reason,
      findings: 1,
      blockWriteFailed: true,
      blockWriteError: 'injected taskUpdate failure',
    });
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  test('adds no row on failure when the caller already recorded the cause', async () => {
    fake.fail.taskUpdate = 1;
    await blockTaskOrRecordReason(client(), { ...input, alreadyRecordedCause: input.cause }, log);
    expect(fake.state.rows).toHaveLength(0);
  });

  test('a row written between the record and the block still leaves one hold row', async () => {
    fake = createBlockedWriteFakeDb({
      tasks: [{ id: 1 }],
      rows: [
        { taskId: 1, cause: input.cause, createdAt: new Date(Date.now() - 1000) },
        { taskId: 1, cause: 'other_cause' },
      ],
    });
    await blockTaskOrRecordReason(client(), { ...input, alreadyRecordedCause: input.cause }, log);
    expect(fake.holdRows()).toHaveLength(1);
  });
});
