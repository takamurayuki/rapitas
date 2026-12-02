/**
 * verify-review-guard.test
 *
 * Task 1687 d3: while a passing verify.md is under review (or held for a
 * person at in_progress), another verify.md is answered 202 unless it is the
 * verifier's / operator's explicit failure (task 1663), which is admitted.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const recordTransition = mock(async (_t: { cause: string; fromStatus: string }) => {});
mock.module('../../../../services/workflow/transition-recorder', () => ({ recordTransition }));

type Probe =
  | { state: 'held'; hold: { heldAt?: string } }
  | { state: 'clear' }
  | { state: 'unknown' };
let probe: Probe = { state: 'clear' };
mock.module('../../../../services/workflow/review-hold', () => ({
  probeReviewHold: async () => probe,
}));
let admission: { actor: 'verifier' | 'system'; source: string } | null = null;
const judgeLateFailVerify = mock(async () => admission);
mock.module('./late-fail/admission', () => ({ judgeLateFailVerify }));

const { guardVerifyReview } = await import('./verify-review-guard');
const pending = await import('../../../../services/workflow/verify-review-pending');

const TASK = 1687;
const request = { body: { content: 'failing report' }, sourceHeader: undefined };

beforeEach(() => {
  pending.resetVerifyReviewReservations();
  probe = { state: 'clear' };
  admission = null;
  recordTransition.mockClear();
  judgeLateFailVerify.mockClear();
});
afterEach(() => pending.resetVerifyReviewReservations());

describe('guardVerifyReview', () => {
  test('the first save reserves the review and gets a release', async () => {
    const out = await guardVerifyReview(TASK, 'in_progress', request);
    expect(out.ok).toBe(true);
    expect(out.ok && typeof out.releaseReview).toBe('function');
    expect(pending.isVerifyReviewPending(TASK)).toBe(true);
    expect(judgeLateFailVerify).not.toHaveBeenCalled();
    if (out.ok) out.releaseReview?.();
    expect(pending.isVerifyReviewPending(TASK)).toBe(false);
  });

  test('a second save while the first holds the reservation is 202, whatever status it read', async () => {
    const first = await guardVerifyReview(TASK, 'plan_approved', request);
    const second = await guardVerifyReview(TASK, 'plan_approved', request);
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({
      ok: false,
      httpStatus: 202,
      body: { alreadyInFlight: true, reviewPending: true, workflowStatus: 'plan_approved' },
    });
    expect(recordTransition.mock.calls[0][0]).toMatchObject({
      cause: 'verify_inflight_retry_ignored',
      fromStatus: 'plan_approved',
    });
  });

  test('two concurrent saves: exactly one reserves', async () => {
    const [a, b] = await Promise.all([
      guardVerifyReview(TASK, 'in_progress', request),
      guardVerifyReview(TASK, 'in_progress', request),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
  });

  test('a save while a review hold waits at in_progress is 202 and reserves nothing', async () => {
    probe = { state: 'held', hold: { heldAt: 'in_progress' } };
    const out = await guardVerifyReview(TASK, 'in_progress', request);
    expect(out).toMatchObject({ ok: false, httpStatus: 202, body: { reviewHeld: true } });
    expect(pending.isVerifyReviewPending(TASK)).toBe(false);
    expect(recordTransition.mock.calls[0][0].cause).toBe(
      'verify_resave_during_review_hold_ignored',
    );
  });

  test('an explicit failure during the review is admitted at the status it was judged at', async () => {
    pending.reserveVerifyReview(TASK);
    admission = { actor: 'verifier', source: 'workflow-verifier' };
    const out = await guardVerifyReview(TASK, 'in_progress', request);
    expect(out).toEqual({
      ok: true,
      status: 'in_progress',
      lateFail: { actor: 'verifier', source: 'workflow-verifier', atStatus: 'in_progress' },
    });
    expect(recordTransition).not.toHaveBeenCalled();
  });

  test('an explicit failure during a hold is admitted too (1663 is not locked out)', async () => {
    probe = { state: 'held', hold: { heldAt: 'in_progress' } };
    admission = { actor: 'system', source: 'operator' };
    const out = await guardVerifyReview(TASK, 'in_progress', request);
    expect(out.ok && out.lateFail?.source).toBe('operator');
  });

  test('without a request body to judge, a pending save is simply 202', async () => {
    pending.reserveVerifyReview(TASK);
    const out = await guardVerifyReview(TASK, 'in_progress');
    expect(out.ok).toBe(false);
    expect(judgeLateFailVerify).not.toHaveBeenCalled();
  });

  test('an unreadable hold does not block the reservation (the save CAS refuses a hold)', async () => {
    probe = { state: 'unknown' };
    const out = await guardVerifyReview(TASK, 'in_progress', request);
    expect(out.ok).toBe(true);
  });

  test('a failing audit write still answers 202', async () => {
    pending.reserveVerifyReview(TASK);
    recordTransition.mockImplementationOnce(async () => {
      throw new Error('db down');
    });
    const out = await guardVerifyReview(TASK, 'in_progress', request);
    expect(out).toMatchObject({ ok: false, httpStatus: 202 });
  });
});
