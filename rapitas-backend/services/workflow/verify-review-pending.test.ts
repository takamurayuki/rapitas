/**
 * verify-review-pending.test
 *
 * The "審査中" signal of task 1687: one review reservation per task, taken
 * with no await between check and registration, released exactly once, and
 * read together with the post-verify in-flight registry.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

let taskRow: { workflowStatus: string | null; haltReason: string | null } | null = null;
const prismaStub = { task: { findUnique: async () => taskRow } };
mock.module('../../config', () => ({ prisma: prismaStub }));
mock.module('../../config/database', () => ({ prisma: prismaStub }));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const pending = await import('./verify-review-pending');
const inflight = await import('./verify-completion-inflight');

const TASK = 42;

beforeEach(() => {
  pending.resetVerifyReviewReservations();
  inflight.resetVerifyCompletionRegistry();
  taskRow = null;
});
afterEach(() => {
  pending.resetVerifyReviewReservations();
  inflight.resetVerifyCompletionRegistry();
});

describe('reserveVerifyReview', () => {
  test('a second reservation of the same task is refused until the first is released', () => {
    const release = pending.reserveVerifyReview(TASK);
    expect(release).not.toBeNull();
    expect(pending.reserveVerifyReview(TASK)).toBeNull();
    expect(pending.isVerifyReviewPending(TASK)).toBe(true);
    release!();
    expect(pending.isVerifyReviewPending(TASK)).toBe(false);
    expect(pending.reserveVerifyReview(TASK)).not.toBeNull();
  });

  test('other tasks are independent', () => {
    expect(pending.reserveVerifyReview(TASK)).not.toBeNull();
    expect(pending.reserveVerifyReview(TASK + 1)).not.toBeNull();
  });

  test('a released function called twice does not drop a newer reservation', () => {
    const first = pending.reserveVerifyReview(TASK)!;
    first();
    const second = pending.reserveVerifyReview(TASK);
    first();
    expect(second).not.toBeNull();
    expect(pending.hasHttpVerifyReview(TASK)).toBe(true);
  });

  test('refused while post-verify automation is registered in flight (CLI epilogue included)', async () => {
    let settle: () => void = () => {};
    inflight.registerVerifyCompletion(TASK, new Promise<void>((r) => (settle = r)));
    expect(pending.reserveVerifyReview(TASK)).toBeNull();
    expect(pending.isVerifyReviewPending(TASK)).toBe(true);
    expect(pending.hasHttpVerifyReview(TASK)).toBe(false);
    settle();
    await new Promise((r) => setTimeout(r, 0));
    expect(pending.reserveVerifyReview(TASK)).not.toBeNull();
  });
});

describe('waits', () => {
  test('awaitHttpVerifyReview returns false at once without a reservation', async () => {
    expect(await pending.awaitHttpVerifyReview(TASK, 10)).toBe(false);
  });

  test('awaitHttpVerifyReview resolves when the reservation is released', async () => {
    const release = pending.reserveVerifyReview(TASK)!;
    let done = false;
    const wait = pending.awaitHttpVerifyReview(TASK, 5_000).then((v) => {
      done = true;
      return v;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    release();
    expect(await wait).toBe(true);
  });

  test('awaitHttpVerifyReview gives up at its upper bound', async () => {
    pending.reserveVerifyReview(TASK);
    expect(await pending.awaitHttpVerifyReview(TASK, 20)).toBe(true);
    expect(pending.hasHttpVerifyReview(TASK)).toBe(true);
  });

  test('waitForVerifyReviewSettled reports a timeout and a settle', async () => {
    const release = pending.reserveVerifyReview(TASK)!;
    expect(await pending.waitForVerifyReviewSettled(TASK, 30, undefined, 5)).toBe(false);
    setTimeout(release, 10);
    expect(await pending.waitForVerifyReviewSettled(TASK, 1_000, undefined, 5)).toBe(true);
  });

  test('waitForVerifyReviewSettled stops on abort', async () => {
    pending.reserveVerifyReview(TASK);
    const ac = new AbortController();
    ac.abort();
    expect(await pending.waitForVerifyReviewSettled(TASK, 1_000, ac.signal, 5)).toBe(false);
  });
});

describe('readVerifyReviewGate', () => {
  test('pending only while reserved AND at in_progress', async () => {
    taskRow = { workflowStatus: 'in_progress', haltReason: null };
    expect(await pending.readVerifyReviewGate(TASK)).toBeNull();
    pending.reserveVerifyReview(TASK);
    expect(await pending.readVerifyReviewGate(TASK)).toBe('pending');
    taskRow = { workflowStatus: 'plan_approved', haltReason: null };
    expect(await pending.readVerifyReviewGate(TASK)).toBeNull();
  });

  test('held for a review hold at in_progress or (older) verify_done, not elsewhere', async () => {
    taskRow = { workflowStatus: 'in_progress', haltReason: 'awaiting_review_decision' };
    expect(await pending.readVerifyReviewGate(TASK)).toBe('held');
    taskRow = { workflowStatus: 'verify_done', haltReason: 'awaiting_review_decision' };
    expect(await pending.readVerifyReviewGate(TASK)).toBe('held');
    taskRow = { workflowStatus: 'plan_approved', haltReason: 'awaiting_review_decision' };
    expect(await pending.readVerifyReviewGate(TASK)).toBeNull();
    taskRow = { workflowStatus: 'in_progress', haltReason: 'iteration_budget' };
    expect(await pending.readVerifyReviewGate(TASK)).toBeNull();
  });

  test('a missing task is null', async () => {
    taskRow = null;
    expect(await pending.readVerifyReviewGate(TASK)).toBeNull();
  });
});
