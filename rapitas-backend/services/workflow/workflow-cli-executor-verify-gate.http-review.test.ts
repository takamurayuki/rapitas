/**
 * workflow-cli-executor-verify-gate.http-review.test
 *
 * Task 1687: when the CLI epilogue runs, the HTTP save of the same verify.md
 * may still be under review at in_progress. The epilogue waits for it and
 * leaves the outcome to it, unless that review deferred to the epilogue.
 * Task 1845: it also yields to the publication of a review-hold override.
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
const claims = await import('./publish/override/override-publish-claim');
const { yieldToOverridePublish } = await import('./verify-gate-finalize');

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

describe('resolveVerifyPhaseStatus — override の公開に譲る（task 1845）', () => {
  const run = () => resolveVerifyPhaseStatus(params());
  const startedBefore = () => new Date(Date.now() - 60_000);
  const published = () => {
    expect(autoCommit).not.toHaveBeenCalled();
    expect(completeReview).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    pending.resetVerifyReviewReservations();
    claims.resetOverridePublishClaims();
    flags.sessionCreatedAt = startedBefore();
  });

  test('override の公開中は後処理が待って譲る', async () => {
    const claim = claims.claimOverridePublish(895);
    let done = false;
    const epilogue = run().then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    expect(reviewReplan).not.toHaveBeenCalled();
    flags.liveTask = { workflowStatus: 'completed', haltReason: null };
    claim.settle();
    expect(await epilogue).toBe('completed');
    published();
  });

  test('公開終了後に着いた同じ実行の後処理も公開しない', async () => {
    claims.claimOverridePublish(895).settle();
    flags.liveTask = { workflowStatus: 'verify_done', haltReason: 'awaiting_review_decision' };
    expect(await run()).toBe('verify_done');
    published();
  });

  test('印と同時刻のセッションは譲る', async () => {
    claims.claimOverridePublish(895).settle();
    flags.sessionCreatedAt = new Date(claims.readOverridePublishClaim(895)!.claimedAt);
    expect(await run()).toBe('verify_done');
    published();
  });

  test('上書き後に始まった実行の後処理は進む', async () => {
    claims.claimOverridePublish(895);
    flags.sessionCreatedAt = new Date(claims.readOverridePublishClaim(895)!.claimedAt + 1);
    expect(await run()).toBe('completed');
    expect(autoCommit).toHaveBeenCalledTimes(1);
  });

  test('セッションを読めなければ譲る', async () => {
    claims.claimOverridePublish(895).settle();
    flags.sessionCreatedAt = null;
    expect(await run()).toBe('verify_done');
    published();
  });

  test('公開が終わらなくても後処理は公開しない', async () => {
    claims.claimOverridePublish(895);
    expect(await yieldToOverridePublish(895, { id: 7 }, 'verify_done', 5)).toBe('verify_done');
  });

  test('差分審査中に上書きされたら後処理は commit しない', async () => {
    fallbackJury.mockImplementation(async () => {
      flags.liveTask = { workflowStatus: 'verify_done', haltReason: null };
      claims.claimOverridePublish(895).settle();
      return { stop: false };
    });
    expect(await run()).toBe('verify_done');
    expect(reviewReplan).toHaveBeenCalledTimes(1);
    published();
  });
});
