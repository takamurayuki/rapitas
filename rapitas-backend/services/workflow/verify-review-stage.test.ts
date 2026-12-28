/**
 * verify-review-stage tests
 *
 * The display state must say "checking" only between a passed diff review and
 * the end of the post-verify work, and go back to "pending" for a new verify.md.
 * After a passed publication the latest transition decides between CI 待ち, a
 * stopped merge and a CI repair (task 2350).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

let transitions: string[] = [];
let transitionReadFails = false;
const prismaMock = {
  task: {
    findUnique: async () => ({
      status: 'in-progress',
      workflowStatus: 'verify_done',
      haltReason: null,
      themeId: 1,
    }),
  },
  timelineEvent: {
    findMany: async () => [
      {
        eventType: 'verify_stages_settled',
        payload: JSON.stringify({ taskId: 7, executionId: 1, outcome: 'passed' }),
      },
    ],
  },
  workflowTransition: {
    findFirst: async ({ where }: { where: { NOT?: { cause: { in: string[] } } } }) => {
      if (transitionReadFails) throw new Error('down');
      const skipped = where.NOT?.cause.in ?? [];
      const cause = [...transitions].reverse().find((c) => !skipped.includes(c));
      return cause ? { cause, metadata: null } : null;
    },
  },
};
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../config', () => ({ prisma: prismaMock }));

const {
  clearVerifyReviewDecided,
  markVerifyReviewDecided,
  readPostVerify,
  resetVerifyReviewStage,
  toVerifyReviewDisplay,
} = await import('./verify-review-stage');

beforeEach(() => {
  resetVerifyReviewStage();
  transitions = [];
  transitionReadFails = false;
});

describe('readPostVerify after a passed publication', () => {
  const read = async (cause: string) => {
    transitions = [cause];
    return readPostVerify(7, null);
  };

  test('row1 required-merge hold reads ci_waiting', async () => {
    expect(await read('verify_awaiting_required_merge')).toEqual({
      state: 'ci_waiting',
      running: true,
    });
  });

  test('row2 exhausted reads auto_merge_stopped', async () => {
    expect(await read('auto_merge_exhausted')).toEqual({
      state: 'auto_merge_stopped',
      running: false,
    });
  });

  test('row3 blocked reads auto_merge_stopped', async () => {
    expect((await read('auto_merge_blocked'))?.state).toBe('auto_merge_stopped');
  });

  test('row4 conflict filed reads auto_merge_stopped', async () => {
    expect((await read('auto_merge_conflict_filed'))?.state).toBe('auto_merge_stopped');
  });

  test('row6 ci repair claims no state', async () => {
    expect(await read('ci_repair')).toBeNull();
  });

  test('a failed transition read keeps the derived state', async () => {
    transitionReadFails = true;
    expect((await read('auto_merge_exhausted'))?.state).toBe('ci_waiting');
  });
});

describe('toVerifyReviewDisplay', () => {
  test('a pending review that has not been decided stays pending', () => {
    expect(toVerifyReviewDisplay(1, 'pending')).toBe('pending');
  });

  test('a pending gate after the review passed is shown as checking', () => {
    markVerifyReviewDecided(1);
    expect(toVerifyReviewDisplay(1, 'pending')).toBe('checking');
  });

  test('the decision of one task does not change another task', () => {
    markVerifyReviewDecided(1);
    expect(toVerifyReviewDisplay(2, 'pending')).toBe('pending');
  });

  test('a new verify.md (cleared decision) is under review again', () => {
    markVerifyReviewDecided(1);
    clearVerifyReviewDecided(1);
    expect(toVerifyReviewDisplay(1, 'pending')).toBe('pending');
  });

  test('held and null pass through even when a decision is remembered', () => {
    markVerifyReviewDecided(1);
    expect(toVerifyReviewDisplay(1, 'held')).toBe('held');
    expect(toVerifyReviewDisplay(1, null)).toBeNull();
  });
});
