/**
 * verify-hard-fail-repair.blocked-row.test
 *
 * The hard-fail hold leaves exactly one reason row, completing a cutoff row when the repair
 * already recorded one (task 1669).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
} from '../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb();
mock.module('../../config/database', () => ({ prisma: liveFakeDb(() => fake.db) }));
let cutoffRecorded = false;
mock.module('./verify-self-repair', () => ({
  attemptVerifyRepair: async () => ({ bounced: false, cutoffRecorded }),
}));

const { resolveHardFailVerify } = await import('./verify-hard-fail-repair');

const run = () =>
  resolveHardFailVerify({
    taskId: 1,
    transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'completed' },
    session: { id: 4 },
    currentWfStatus: 'in_progress',
    fileContent: '# verify',
    validation: { ok: false, severity: 90, summary: 'missing sections', missingSections: [] },
  });

beforeEach(() => {
  cutoffRecorded = false;
  fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }] });
});

describe('resolveHardFailVerify hold', () => {
  test('writes one row with cause, reason, session and taskStatusTo', async () => {
    await run();
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0]).toMatchObject({ cause: 'verify_validation_failed', sessionId: 4 });
    expect(metadataOf(fake.state.rows[0])).toMatchObject({
      reason: 'missing sections',
      taskStatusTo: 'blocked',
    });
  });

  test.each([
    'verify_repair_non_repairable',
    'verify_repair_non_convergence',
    'verify_repair_lifetime_exceeded',
    'verify_invariant_no_convergence',
  ])('completes the %s row instead of adding one', async (cause) => {
    cutoffRecorded = true;
    fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }], rows: [{ taskId: 1, cause }] });
    await run();
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe(cause);
  });

  test('a hold that fails twice keeps one row that does not read as a hold', async () => {
    fake.fail.taskUpdate = 2;
    await run();
    expect(fake.rowsWithCause('verify_validation_failed')).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(0);
  });
});
