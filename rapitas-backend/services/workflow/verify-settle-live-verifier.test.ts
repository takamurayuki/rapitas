/**
 * verify-settle-live-verifier — the gap after the verifier exits
 *
 * Task 1548 (2026-11-26): the Codex verifier exited at 02:47:12 and the
 * commit / PR epilogue started at 02:47:30. The settle wait looked in between,
 * at 02:47:23: no agent alive, nothing registered in flight, the 60 s window
 * spent, so it was blocked before its PR. A just-finished verifier now still
 * counts for a short grace after it exits.
 *
 * Task 1678: an open verifier-eligibility deferral counts as work too.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

let live = false;
let lastCompletedAgoMs: number | null = null;
let lookupFails = false;
/** Verify-related transition causes of the task, oldest first. */
let causes: string[] = [];
let transitionLookupFails = false;
let queriedCauses: string[] = [];
/** Whether every record carries the same createdAt (only the row id then tells the order). */
let sameInstant = false;

mock.module('./auto-run/auto-run-selection', () => ({
  hasLiveExecution: async () => {
    if (lookupFails) throw new Error('db down');
    return live;
  },
}));
mock.module('../../config/database', () => ({
  prisma: {
    agentExecution: {
      findFirst: async (args: { where: { completedAt: { gte: Date } } }) => {
        if (lookupFails) throw new Error('db down');
        if (lastCompletedAgoMs === null) return null;
        const completedAt = new Date(Date.now() - lastCompletedAgoMs);
        return completedAt >= args.where.completedAt.gte ? { id: 1 } : null;
      },
    },
    workflowTransition: {
      findFirst: async (args: {
        where: { cause: { in: string[] } };
        orderBy: { createdAt?: 'desc'; id?: 'desc' } | { createdAt?: 'desc'; id?: 'desc' }[];
      }) => {
        if (transitionLookupFails) throw new Error('db down');
        queriedCauses = args.where.cause.in;
        const keys = [args.orderBy].flat().flatMap((o) => Object.keys(o) as ('createdAt' | 'id')[]);
        const rows = causes
          .map((cause, i) => ({ cause, id: i + 1, createdAt: sameInstant ? 0 : i }))
          .filter((row) => queriedCauses.includes(row.cause))
          .sort((a, b) => keys.reduce((order, key) => order || b[key] - a[key], 0));
        return rows[0] ?? null;
      },
    },
  },
}));

const { isVerifierStillRunning, VERIFIER_EXIT_GRACE_MS } =
  await import('./verify-settle-live-verifier');
const { REVIEW_HOLD_CAUSE, REVIEW_HOLD_RESOLVED_CAUSE } = await import('./review-hold');

describe('isVerifierStillRunning', () => {
  beforeEach(() => {
    live = false;
    lastCompletedAgoMs = null;
    lookupFails = false;
    causes = [];
    transitionLookupFails = false;
    queriedCauses = [];
    sameInstant = false;
  });

  test('is true while the verifier is alive', async () => {
    live = true;
    expect(await isVerifierStillRunning(1548)).toBe(true);
  });

  test('is still true just after the verifier exits, before the epilogue registers', async () => {
    lastCompletedAgoMs = 11_000;
    expect(await isVerifierStillRunning(1548)).toBe(true);
  });

  test('is false once the exit grace has passed', async () => {
    lastCompletedAgoMs = VERIFIER_EXIT_GRACE_MS + 5_000;
    expect(await isVerifierStillRunning(1548)).toBe(false);
  });

  test('is false when the lookup fails, keeping the old window', async () => {
    lookupFails = true;
    expect(await isVerifierStillRunning(1548)).toBe(false);
  });

  test('is true while the eligibility deferral is the newest verify record', async () => {
    causes = ['file_saved:verify', 'verifier_eligibility_deferred'];
    expect(await isVerifierStillRunning(1597)).toBe(true);
  });

  test('is false once the deferral is settled', async () => {
    causes = ['verifier_eligibility_deferred', 'verifier_eligibility_settled'];
    expect(await isVerifierStillRunning(1597)).toBe(false);
  });

  test('is false once a person holds the review after the deferral', async () => {
    causes = ['verifier_eligibility_deferred', REVIEW_HOLD_CAUSE];
    expect(await isVerifierStillRunning(1597)).toBe(false);
    // Both review-hold causes must stay in the query, or a resolved hold would revive the deferral.
    expect(queriedCauses).toContain(REVIEW_HOLD_CAUSE);
    expect(queriedCauses).toContain(REVIEW_HOLD_RESOLVED_CAUSE);
  });

  test('takes the later row when the deferral and its end share a timestamp', async () => {
    sameInstant = true;
    causes = ['verifier_eligibility_deferred', 'verifier_eligibility_settled'];
    expect(await isVerifierStillRunning(1597)).toBe(false);
  });

  test('is false when only the deferral lookup fails', async () => {
    causes = ['verifier_eligibility_deferred'];
    transitionLookupFails = true;
    expect(await isVerifierStillRunning(1597)).toBe(false);
  });
});
