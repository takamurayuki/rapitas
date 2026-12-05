/**
 * verify-fallback-jury-fail.blocked-row.test
 *
 * A failing fallback review that ends in a block leaves exactly one reason row, run with the real
 * aggregate writer: after a repair cutoff the row already on record is completed (task 1669).
 */
import { describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
} from '../../tests/helpers/blocked-write-fake-db';
import { CUTOFF_CAUSES } from './blocked-write-support';

let fake = createBlockedWriteFakeDb();
const prisma = liveFakeDb(() => fake.db);
mock.module('../../config/database', () => ({ prisma }));
mock.module('../../config', () => ({ prisma }));
mock.module('./jury-repair-history', () => ({
  buildJuryRepairReasonForTask: async () => 'review failed',
}));
mock.module('./repair-cause', () => ({ juryBounceGrounds: () => ({}) }));
mock.module('./publish/mark-latest-execution-failed', () => ({
  markLatestExecutionFailed: async () => {},
}));
/** The cutoff row attemptVerifyRepair records before it reports `cutoffRecorded`. */
let cutoff: string | null = null;
mock.module('./verify-self-repair', () => ({
  attemptVerifyRepair: async () => {
    if (!cutoff) return { bounced: false };
    await fake.db.workflowTransition.create({ data: { taskId: 5, cause: cutoff } });
    return { bounced: false, cutoffRecorded: true };
  },
}));

const { applyFallbackFail } = await import('./verify-fallback-jury-fail');

const complete = mock(async () => {});
const fail = (recorded: string | null) => {
  cutoff = recorded;
  fake = createBlockedWriteFakeDb({ tasks: [{ id: 5, workflowStatus: 'verify_done' }] });
  return applyFallbackFail({
    taskId: 5,
    currentWfStatus: 'verify_done',
    verifyContent: '# verify',
    actor: 'verifier' as never,
    sessionId: 7,
    review: { severity: 90, reasons: ['x'], findings: [] } as never,
    complete,
    seen: () => ({}) as never,
  });
};

describe('fallback jury FAIL into a block', () => {
  test.each([...CUTOFF_CAUSES])('completes the %s row instead of adding one', async (cause) => {
    await fail(cause);
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe(cause);
    expect(metadataOf(fake.state.rows[0])).toMatchObject({
      reason: 'review failed',
      taskStatusTo: 'blocked',
    });
  });

  test('writes its own row when no cutoff was recorded', async () => {
    await fail(null);
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe('adversarial_review_failed');
    expect(metadataOf(fake.state.rows[0])).toMatchObject({ taskStatusTo: 'blocked' });
  });

  test('a hold that cannot be written keeps one row that does not read as a hold', async () => {
    cutoff = null;
    fake = createBlockedWriteFakeDb({ tasks: [{ id: 5, workflowStatus: 'verify_done' }] });
    fake.fail.taskUpdate = 1;
    await applyFallbackFail({
      taskId: 5,
      currentWfStatus: 'verify_done',
      verifyContent: '# verify',
      actor: 'verifier' as never,
      sessionId: 7,
      review: { severity: 90, reasons: [], findings: [] } as never,
      complete,
      seen: () => ({}) as never,
    });
    expect(fake.state.tasks[0].status).toBe('in-progress');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(0);
  });
});
