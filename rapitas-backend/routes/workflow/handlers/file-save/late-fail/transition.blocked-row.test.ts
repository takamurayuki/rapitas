/**
 * late-fail/transition.blocked-row.test
 *
 * A late failure that cannot be bounced completes the row already on record, so exactly one row
 * marks the hold and a rejection stays the latest one (task 1669).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
} from '../../../../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb();
const prisma = liveFakeDb(() => fake.db);
mock.module('../../../../../config', () => ({ prisma }));
mock.module('../../../../../config/database', () => ({ prisma }));
let repair: Record<string, unknown> = { bounced: false };
let repairCalls = 0;
mock.module('../../../../../services/workflow/verify-self-repair', () => ({
  attemptVerifyRepair: async () => {
    repairCalls += 1;
    return repair;
  },
}));
mock.module('../../../../../services/workflow/review-hold', () => ({
  probeReviewHold: async () => ({ state: 'clear' }),
}));
let verdict: Record<string, unknown> = { ok: false, summary: 'F1' };
mock.module('../../../../../services/workflow/phase-output-validator', () => ({
  validateVerify: () => verdict,
}));
mock.module('../../../../../services/workflow/plan-for-verify', () => ({
  loadPlanContentForVerify: async () => null,
}));
mock.module('../../../../../services/workflow/verify-claim-loader', () => ({
  loadMeasuredVerification: async () => null,
}));
mock.module('../shared', () => ({ markLatestExecutionFailed: async () => {} }));
mock.module('./requeue', () => ({ requeueLateFailRepair: async () => {} }));

const { runLateFailTransition } = await import('./transition');

const ADMITTED = 'late_fail_verify_admitted';
// A readable failure claim keeps the validator's summary as the repair feedback.
const CLAIMED_FAIL = [
  '```json:verify-claim',
  '{"version":1,"overall":"failure","runId":"r","sha":"s","tests":{"ran":true,"failed":1,"passed":0}}',
  '```',
].join(String.fromCharCode(10));
const seed = (causes: string[]) =>
  createBlockedWriteFakeDb({
    tasks: [{ id: 1, workflowStatus: 'verify_done' }],
    rows: causes.map((cause, i) => ({
      taskId: 1,
      cause,
      toStatus: 'verify_done',
      createdAt: new Date(Date.now() - (causes.length - i) * 1000),
    })),
  });

beforeEach(() => {
  repair = { bounced: false };
  repairCalls = 0;
  verdict = { ok: false, summary: 'F1' };
  fake = seed([ADMITTED]);
});

describe('runLateFailTransition hold', () => {
  test('completes the admission row with reason and taskStatusTo', async () => {
    await runLateFailTransition(1, CLAIMED_FAIL);
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe(ADMITTED);
    expect(metadataOf(fake.state.rows[0])).toMatchObject({ taskStatusTo: 'blocked' });
    expect(metadataOf(fake.state.rows[0]).reason).toContain('F1');
  });

  test.each([
    'verify_repair_non_repairable',
    'verify_repair_non_convergence',
    'verify_repair_lifetime_exceeded',
    'verify_invariant_no_convergence',
  ])('completes the %s row, leaving one hold row', async (cause) => {
    repair = { bounced: false, cutoffRecorded: true };
    fake = seed([ADMITTED, cause]);
    await runLateFailTransition(1, CLAIMED_FAIL);
    expect(fake.state.rows).toHaveLength(2);
    expect(fake.holdRows().map((r) => r.cause)).toEqual([cause]);
  });

  test('申告なしの不合格は不合格の要約で差し戻す', async () => {
    await runLateFailTransition(1, '- ❌ parseFoo が失敗');
    const { reason } = metadataOf(fake.state.rows[0]);
    expect(reason).toContain('failed or partial overall verdict');
    expect(reason).toContain('parseFoo');
    expect(reason).not.toContain('F1');
  });

  test('引用された前回の指摘の中の申告は、この報告の申告として読まない', async () => {
    const quoted = ['<!-- repair-feedback:start -->', CLAIMED_FAIL, '<!-- repair-feedback:end -->'];
    await runLateFailTransition(
      1,
      ['- ❌ parseFoo が失敗', ...quoted].join(String.fromCharCode(10)),
    );
    const { reason } = metadataOf(fake.state.rows[0]);
    expect(reason).toContain('failed or partial overall verdict');
    expect(reason).not.toContain('F1');
  });

  test('a stale verdict holds nothing', async () => {
    repair = { bounced: false, stale: true };
    await runLateFailTransition(1, CLAIMED_FAIL);
    expect(fake.state.tasks[0].status).toBe('in-progress');
    expect(fake.holdRows()).toHaveLength(0);
  });

  test('件数を読めない不合格提出は保留し差し戻さない', async () => {
    verdict = { ok: false, summary: 'COUNT', infrastructureHold: { checks: ['test'] } };
    fake = createBlockedWriteFakeDb({
      tasks: [{ id: 1, workflowStatus: 'verify_done' }],
      rows: [{ taskId: 1, cause: ADMITTED, toStatus: 'verify_done' }],
    });
    expect(await runLateFailTransition(1, CLAIMED_FAIL)).toEqual({});
    expect(repairCalls).toBe(0);
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.holdRows().map((r) => r.cause)).toEqual(['verification_unverifiable_hold']);
    expect(metadataOf(fake.holdRows()[0])).toMatchObject({
      reason: 'COUNT',
      unverifiableChecks: ['test'],
    });
  });
});
