/**
 * workflow-cli-executor-verify-gate.http-review.test
 *
 * Task 1687: when the CLI epilogue runs, the HTTP save of the same verify.md
 * may still be under review at in_progress. The epilogue waits for it and
 * leaves the outcome to it, unless that review deferred to the epilogue.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  autoCommit,
  completeReview,
  fallbackJury,
  flags,
  params,
  resolveVerifyPhaseStatus,
  reviewReplan,
} from './workflow-cli-executor-verify-gate.fixture';

const pending = await import('./verify-review-pending');

// Task 1687: the HTTP save of the same verify.md may still be under review at
// in_progress when the epilogue runs. It must wait and leave the outcome to it,
// unless that review deferred to the epilogue (verifier model not reported yet).
describe('resolveVerifyPhaseStatus — HTTP の審査中は待って任せる（task 1687）', () => {
  const atInProgress = () =>
    ({ ...params(), currentWfStatus: 'in_progress' }) as Parameters<
      typeof resolveVerifyPhaseStatus
    >[0];

  beforeEach(() => {
    pending.resetVerifyReviewReservations();
    flags.liveTask = null;
    flags.latestVerify = null;
  });

  test('HTTP の審査が終わるまで自分のゲートを走らせず、終わったら実際の状態を返す', async () => {
    const release = pending.reserveVerifyReview(895)!;
    let done = false;
    const run = resolveVerifyPhaseStatus(atInProgress()).then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    expect(reviewReplan).not.toHaveBeenCalled();
    flags.liveTask = { workflowStatus: 'verify_done', haltReason: null };
    flags.latestVerify = { cause: 'file_saved:verify' };
    release();
    expect(await run).toBe('verify_done');
    expect(reviewReplan).not.toHaveBeenCalled();
    expect(fallbackJury).not.toHaveBeenCalled();
    expect(autoCommit).not.toHaveBeenCalled();
    expect(completeReview).not.toHaveBeenCalled();
  });

  test('HTTP の審査が保留で終われば、その状態（in_progress）を返して commit しない', async () => {
    const release = pending.reserveVerifyReview(895)!;
    flags.liveTask = { workflowStatus: 'in_progress', haltReason: 'awaiting_review_decision' };
    flags.latestVerify = { cause: 'verifier_eligibility_deferred' };
    const run = resolveVerifyPhaseStatus(atInProgress());
    release();
    expect(await run).toBe('in_progress');
    expect(autoCommit).not.toHaveBeenCalled();
  });

  test('HTTP の審査が先送りで終われば、エピローグが自分のゲートを続ける', async () => {
    const release = pending.reserveVerifyReview(895)!;
    flags.liveTask = { workflowStatus: 'in_progress', haltReason: null };
    flags.latestVerify = { cause: 'verifier_eligibility_deferred' };
    const run = resolveVerifyPhaseStatus(atInProgress());
    await new Promise((r) => setTimeout(r, 10));
    expect(reviewReplan).not.toHaveBeenCalled();
    release();
    expect(await run).toBe('completed');
    expect(reviewReplan).toHaveBeenCalledTimes(1);
    expect(completeReview).toHaveBeenCalledTimes(1);
  });

  test('HTTP の審査がなければ待たずに従来どおり進む', async () => {
    expect(await resolveVerifyPhaseStatus(atInProgress())).toBe('completed');
    expect(reviewReplan).toHaveBeenCalledTimes(1);
  });
});
