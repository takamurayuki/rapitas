/**
 * verify-review-order.test
 *
 * Task 1687: a passing verify.md must not reach `verify_done` before the
 * independent diff review (jury) passed. Drives the real save transition and
 * the real post-save pipeline on an isolated SQLite database; only the jury,
 * the repair loop and commit/PR are doubles (verify-review-order.fixture.ts).
 * Before the change the save itself wrote `verify_done` (and
 * `verify_review_admitted`) — cases A and B fail there.
 */
import { describe, expect, test } from 'bun:test';
import {
  TASK_ID,
  attemptVerifyRepair,
  commitCalls,
  env,
  evaluatedAt,
  liveTask,
  saveAndReview,
  state,
  transitions,
} from './verify-review-order.fixture';

describe('verify.md save → independent review → verify_done (task 1687)', () => {
  test('A: stays in_progress while the jury decides, reaches verify_done only after it passed', async () => {
    let duringReview: Awaited<ReturnType<typeof liveTask>> = null;
    let admittedDuringReview = -1;
    state.onReview = async () => {
      duringReview = await liveTask();
      admittedDuringReview = (await transitions({ cause: 'verify_review_admitted' })).length;
    };
    const outcome = await saveAndReview();

    expect(duringReview).toMatchObject({ workflowStatus: 'in_progress' });
    expect(admittedDuringReview).toBe(0);
    expect(await liveTask()).toMatchObject({ workflowStatus: 'verify_done', haltReason: null });
    const admitted = await transitions({ cause: 'verify_review_admitted' });
    expect(admitted).toHaveLength(1);
    expect(admitted[0]).toMatchObject({ fromStatus: 'in_progress', toStatus: 'verify_done' });
    expect(commitCalls).toEqual([{ newStatus: 'verify_done', verifyGateBlocked: false }]);
    expect(outcome.reviewOutcome).toBe('passed');
  });

  test('A: the save transition records in_progress with reviewPending, not verify_done', async () => {
    await saveAndReview();
    const saved = await transitions({ cause: 'file_saved:verify' });
    expect(saved).toHaveLength(1);
    expect(saved[0].toStatus).toBe('in_progress');
    expect(JSON.parse(saved[0].metadata ?? '{}')).toMatchObject({ reviewPending: true });
  });

  test('B: a FAIL bounces from in_progress without ever recording verify_done', async () => {
    state.reviewResult = {
      verdict: 'fail',
      severity: 80,
      reasons: ['受入基準を満たさない'],
      findings: [],
    };
    const outcome = await saveAndReview();

    expect(attemptVerifyRepair).toHaveBeenCalledTimes(1);
    expect(attemptVerifyRepair.mock.calls[0][1]).toBe('in_progress');
    expect(await transitions({ toStatus: 'verify_done' })).toHaveLength(0);
    const repair = await transitions({ cause: 'verify_repair' });
    expect(repair).toHaveLength(1);
    expect(repair[0]).toMatchObject({ fromStatus: 'in_progress', toStatus: 'plan_approved' });
    expect((await liveTask())?.workflowStatus).toBe('plan_approved');
    expect(commitCalls[0]).toMatchObject({ newStatus: 'plan_approved', verifyGateBlocked: true });
    expect(outcome.reviewOutcome).toBe('failed');
  });

  test('C: a held review parks the task at in_progress for a human, not verify_done', async () => {
    state.reviewResult = {
      verdict: 'hold',
      severity: 60,
      reasons: ['判断できない'],
      findings: [],
      awaitingHuman: { reason: 'unresolved_dispute', detail: '陪審の意見が割れた' },
    };
    const outcome = await saveAndReview();

    expect(await liveTask()).toMatchObject({
      workflowStatus: 'in_progress',
      haltReason: 'awaiting_review_decision',
    });
    expect(await transitions({ toStatus: 'verify_done' })).toHaveLength(0);
    const hold = await transitions({ cause: 'adversarial_review_awaiting_human' });
    expect(hold[0]).toMatchObject({ fromStatus: 'in_progress', toStatus: 'in_progress' });
    expect(commitCalls[0]).toMatchObject({ newStatus: 'in_progress', verifyGateBlocked: true });
    expect(outcome.reviewOutcome).toBe('held');
  });

  test('D: a deferred verifier judgement leaves the task in_progress without an advance', async () => {
    state.eligibilityAtGate = 'deferred';
    const outcome = await saveAndReview();

    expect((await liveTask())?.workflowStatus).toBe('in_progress');
    expect(await transitions({ cause: 'verify_review_admitted' })).toHaveLength(0);
    expect(commitCalls[0]).toMatchObject({ newStatus: 'in_progress', verifyGateBlocked: true });
    expect(outcome.reviewOutcome).toBe('deferred');
  });

  test('E: a verify.md re-saved while the first is under review is answered 202', async () => {
    const { guardVerifyReview } = await import('./verify-review-guard');
    let guarded: Awaited<ReturnType<typeof guardVerifyReview>> | null = null;
    state.onReview = async () => {
      guarded = await guardVerifyReview(TASK_ID, 'in_progress');
    };
    await saveAndReview();

    expect(guarded).toMatchObject({
      ok: false,
      httpStatus: 202,
      body: { alreadyInFlight: true, reviewPending: true },
    });
    expect(await transitions({ cause: 'verify_inflight_retry_ignored' })).toHaveLength(1);
  });

  test('a change to the task during the review fails the advance closed (stays in_progress)', async () => {
    state.onReview = async () => {
      await env.db.$executeRawUnsafe(
        'UPDATE Task SET updatedAt = ? WHERE id = ?',
        new Date(evaluatedAt.getTime() + 60_000),
        TASK_ID,
      );
    };
    const outcome = await saveAndReview();

    expect((await liveTask())?.workflowStatus).toBe('in_progress');
    expect(await transitions({ cause: 'verify_review_advance_failed' })).toHaveLength(1);
    expect(await transitions({ toStatus: 'verify_done' })).toHaveLength(0);
    expect(commitCalls[0]).toMatchObject({ newStatus: 'in_progress', verifyGateBlocked: true });
    expect(outcome.reviewOutcome).toBe('advance_failed');
  });

  test('a save over a review hold is refused by the save CAS (stale_task)', async () => {
    await env.db.$executeRawUnsafe(
      "UPDATE Task SET haltReason = 'awaiting_review_decision' WHERE id = ?",
      TASK_ID,
    );
    await expect(saveAndReview()).rejects.toThrow();
    expect(await transitions({ cause: 'file_saved:verify' })).toHaveLength(0);
    expect((await liveTask())?.workflowStatus).toBe('in_progress');
  });
});
