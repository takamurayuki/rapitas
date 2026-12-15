/**
 * blocked-retry-dispatch.resume-condition.test
 *
 * Production entry (resetBlockedTaskForRetry) with a real approval row folded through
 * evaluateResumeCondition + resolveResumeReleases (task 1922): an approved, live condition
 * resumes a verify_no_convergence stop; no / expired / mismatched / already-used approvals do not.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noopLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
};
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

type Recorded = { toStatus: string; cause: string; metadata?: Record<string, unknown> };
let transitions: Recorded[] = [];
mock.module('./transition-recorder', () => ({
  recordTransition: async (t: Recorded) => {
    transitions.push(t);
  },
}));
const realCycle = await import('../observability/cycle-event-logger');
mock.module('../observability/cycle-event-logger', () => ({
  ...realCycle,
  logCycleEvent: () => {},
}));

let updateCalls = 0;
const fakePrisma = {
  task: {
    findUnique: async () => ({ status: 'blocked', autoRunExcluded: false }),
    update: async () => {
      updateCalls++;
      return {};
    },
    updateMany: async () => {
      updateCalls++;
      return { count: 1 };
    },
  },
  workflowTransition: {
    findFirst: async () => ({ id: 1 }),
    update: async () => ({}),
    count: () => Promise.resolve(0),
  },
  userSettings: { findFirst: () => Promise.resolve({ autoRunMaxConcurrency: 4 }) },
  themeAutoRun: { findFirst: () => Promise.resolve(null), count: () => Promise.resolve(0) },
};
mock.module('../../config/database', () => ({ prisma: fakePrisma }));

const { resetBlockedTaskForRetry } = await import('./blocked-retry-dispatch');
const { evaluateResumeCondition } = await import('./resume-condition/validity');
const { resolveResumeReleases } = await import('./resume-condition/override');

// biome-ignore lint: test double
const db = fakePrisma as never;

const APPROVED_AT = Date.parse('2026-12-16T02:14:00Z');
const EXPIRES_AT = APPROVED_AT + 24 * 60 * 60_000;
const SNAP = { status: 'blocked', workflowStatus: 'in_progress', stopMarkerId: 10 };

/** Builds the approval row exactly as approveCondition stores it. */
const approvalRow = (reason: string) => ({
  id: 1,
  cause: 'resume_condition_approved',
  createdAt: new Date(APPROVED_AT),
  metadata: JSON.stringify({
    questionId: 'q1',
    reason,
    spec: { kind: 'boolean', value: true },
    approvedAt: APPROVED_AT,
    expiresAt: EXPIRES_AT,
    snapshot: SNAP,
  }),
});

const releasesFor = (rows: ReturnType<typeof approvalRow>[], nowMs: number, stopMarkerId = 10) =>
  resolveResumeReleases(evaluateResumeCondition(rows, { ...SNAP, stopMarkerId }, nowMs, 1922));

const run = (
  releases: ReturnType<typeof releasesFor>,
  opts: { cause?: string; canRevive?: boolean } = {},
) =>
  resetBlockedTaskForRetry(
    db,
    { id: 1922, themeId: 7, workflowStatus: 'in_progress' },
    1,
    {
      select: async () => {},
      facts: async () => ({
        stage: 'in_progress',
        dirExists: true,
        hasPr: false,
        prState: null,
        unpushedCommits: 0,
        blockedCause: opts.cause ?? 'verify_repair_non_convergence',
      }),
      canRevive: async () => opts.canRevive ?? true,
    } as never,
    releases,
  );

const resumed = () => updateCalls > 0 && transitions.some((t) => t.cause === 'blocked_auto_retry');

beforeEach(() => {
  updateCalls = 0;
  transitions = [];
});

describe('resetBlockedTaskForRetry with a resume condition (task 1922)', () => {
  test('approved verify_no_convergence is resumed', async () => {
    await run(releasesFor([approvalRow('verify_no_convergence')], APPROVED_AT + 60_000));
    expect(resumed()).toBe(true);
    expect(transitions[0].metadata?.releasedBy).toBe('verify_no_convergence');
  });

  test('no approval leaves verify_repair_non_convergence blocked', async () => {
    expect(await run(releasesFor([], APPROVED_AT + 60_000))).toBe('not_needed');
    expect(updateCalls).toBe(0);
    expect(transitions).toEqual([]);
  });

  test('no releases argument leaves it blocked', async () => {
    expect(
      await resetBlockedTaskForRetry(
        db,
        { id: 1922, themeId: 7, workflowStatus: 'in_progress' },
        1,
        {
          facts: async () => ({
            stage: 'in_progress',
            dirExists: true,
            hasPr: false,
            prState: null,
            unpushedCommits: 0,
            blockedCause: 'verify_repair_non_convergence',
          }),
          canRevive: async () => true,
        } as never,
      ),
    ).toBe('not_needed');
    expect(updateCalls).toBe(0);
  });

  test('expiry boundary', async () => {
    await run(releasesFor([approvalRow('verify_no_convergence')], EXPIRES_AT));
    expect(updateCalls).toBe(0);
    await run(releasesFor([approvalRow('verify_no_convergence')], EXPIRES_AT - 1));
    expect(resumed()).toBe(true);
  });

  test('approval for another reason does not release', async () => {
    await run(releasesFor([approvalRow('verify_repair_exhausted')], APPROVED_AT + 60_000));
    expect(updateCalls).toBe(0);
  });

  test('an approval already used does not release a second stop', async () => {
    // After the resume a new stop row exists, so the stop marker moved on (10 -> 11).
    await run(releasesFor([approvalRow('verify_no_convergence')], APPROVED_AT + 60_000, 11));
    expect(updateCalls).toBe(0);
  });

  test('stop guard wins over an approval', async () => {
    await run(releasesFor([approvalRow('verify_no_convergence')], APPROVED_AT + 60_000), {
      canRevive: false,
    });
    expect(updateCalls).toBe(0);
  });

  test('an approval does not release an unrelated cause', async () => {
    await run(releasesFor([approvalRow('verify_no_convergence')], APPROVED_AT + 60_000), {
      cause: 'auto_run_stop_revert',
    });
    expect(updateCalls).toBe(0);
  });
});

describe('requeueBlockedTasks wiring', () => {
  test('passes releases to resetBlockedTaskForRetry', async () => {
    const src = await Bun.file(
      new URL('./reconciler/requeue-blocked-tasks.ts', import.meta.url),
    ).text();
    expect(src).toMatch(/resetBlockedTaskForRetry\(prisma, t, attempts \+ 1, \{\}, releases\)/);
  });
});
