/**
 * review-hold-resolve.blocked-row.test
 *
 * Accepting a review hold that ends in a block leaves exactly one reason row, run with the real
 * aggregate writer: after a repair cutoff the row already on record is completed (task 1669).
 */
import { describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
} from '../../tests/helpers/blocked-write-fake-db';
import { CUTOFF_CAUSES } from './blocked-write-support';
import type { OverridePublisher } from './publish/override-publisher';

let fake = createBlockedWriteFakeDb();
const prisma = liveFakeDb(() => fake.db);
mock.module('../../config/database', () => ({ prisma }));
mock.module('../../config', () => ({ prisma }));
mock.module('./review-hold', () => ({
  readReviewHold: async () => ({ reason: 'unresolved_dispute', findings: [], severity: 90 }),
  probeReviewHold: async () => ({ state: 'clear' }),
  clearReviewHold: async () => true,
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => '# verify' }));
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

const { resolveReviewHold } = await import('./review-hold-resolve');

const accept = (recorded: string | null) => {
  cutoff = recorded;
  fake = createBlockedWriteFakeDb({ tasks: [{ id: 5, workflowStatus: 'verify_done' }] });
  return resolveReviewHold({
    taskId: 5,
    action: 'accept',
    resolvedBy: 'u',
    publisher: {} as OverridePublisher,
  });
};

describe('review hold accepted into a block', () => {
  test.each([...CUTOFF_CAUSES])('completes the %s row instead of adding one', async (cause) => {
    expect(await accept(cause)).toMatchObject({ outcome: 'blocked' });
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe(cause);
    expect(metadataOf(fake.state.rows[0])).toMatchObject({ taskStatusTo: 'blocked' });
    expect(metadataOf(fake.state.rows[0]).reason).toBeTruthy();
  });

  test('writes its own row when no cutoff was recorded', async () => {
    await accept(null);
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe('adversarial_review_failed');
    expect(metadataOf(fake.state.rows[0])).toMatchObject({ taskStatusTo: 'blocked' });
  });
});
