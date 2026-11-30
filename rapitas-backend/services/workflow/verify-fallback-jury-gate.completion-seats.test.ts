/**
 * verify-fallback-jury-gate.completion-seats test
 *
 * Task 1589 (plan 表 D の R1, CLI): the fallback jury gate's completion record
 * carries the seats of the one review it ran, on a pass and on a fail, so the
 * below-tier relief reads that run's seats and never another run's event.
 * Mocks mirror verify-fallback-jury-gate.test.ts.
 */
import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('../../config', () => ({
  prisma: {
    task: {
      findUnique: mock(async () => ({
        title: 'Add feature',
        githubPrId: null,
        workflowStatus: 'in_progress',
      })),
    },
    workflowFile: { findFirst: mock(async () => ({ sha256: 'sha-v1' })) },
    agentSession: { findFirst: mock(async () => ({ worktreePath: '/wt' })) },
  },
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

type Ev = { eventType: string; correlationId?: string; payload: Record<string, unknown> };
let timeline: Ev[] = [];
mock.module('../memory/timeline', () => ({
  appendEvent: mock(async (e: Ev) => {
    timeline.unshift(e);
    return { id: timeline.length };
  }),
  queryEvents: mock(async (o: { eventType?: string; correlationId?: string; limit?: number }) => {
    const events = timeline
      .filter(
        (e) =>
          (!o.eventType || e.eventType === o.eventType) &&
          (!o.correlationId || e.correlationId === o.correlationId),
      )
      .slice(0, o.limit ?? 50);
    return { events, total: events.length };
  }),
}));
mock.module('../agents/verification/review-diff-fingerprint', () => ({
  currentDiffFingerprint: mock(async () => 'fp-A'),
  fingerprintDiff: () => 'fp-A',
}));
const review = mock(async (_p: unknown): Promise<Record<string, unknown>> => ({}));
mock.module('../agents/verification/adversarial-diff-review', () => ({
  reviewDiffAdversarially: review,
}));
mock.module('./verify-self-repair', () => ({
  attemptVerifyRepair: mock(async () => ({ bounced: true, newStatus: 'plan_approved' })),
}));
mock.module('./transition-recorder', () => ({ recordTransition: mock(async () => {}) }));
mock.module('./blocked-task-write', () => ({
  writeBlockedTask: mock(async () => {}),
  writeBlockedTaskWithReason: mock(async () => ({ task: {}, transitionWritten: true })),
  writeBlockedTaskWithReasonInTx: mock(async () => ({ task: {}, transitionWritten: true })),
}));
mock.module('./publish/mark-latest-execution-failed', () => ({
  markLatestExecutionFailed: mock(async () => {}),
}));
mock.module('./review-hold', () => ({ holdFromReview: mock(async () => 'held') }));
mock.module('./jury-repair-history', () => ({
  buildJuryRepairReasonForTask: mock(async () => 'jury failed'),
}));

const { fakeJuryRunModule, fakeJuryRunState } = await import('./jury-review-run.test-helpers');
const juryRun = fakeJuryRunState(() => 'sha-v1');
mock.module('./jury-review-run', () => fakeJuryRunModule(juryRun));

const { runFallbackJuryGate } = await import('./verify-fallback-jury-gate');
const { JURY_GATE_COMPLETED_EVENT } = await import('./verify-jury-completion');

const completion = () => timeline.find((e) => e.eventType === JURY_GATE_COMPLETED_EVENT)?.payload;
const params = () => ({
  taskId: 9,
  currentWfStatus: 'in_progress',
  verifyContent: '# verify',
  worktreePath: '/wt' as string | null,
  actor: 'verifier' as const,
  sessionId: 3,
});
const seat = (seatId: string, verdict: string) => ({
  seatId,
  role: 'reviewer',
  tier: 'premium',
  provider: 'codex',
  model: `m-${seatId}`,
  verdict,
  severity: 10,
  findingCount: 1,
});

beforeEach(() => {
  timeline = [];
  juryRun.stillBound = true;
  juryRun.acquire = true;
  review.mockReset();
});

test('R1 (CLI): a passing review writes its seats into the completion record', async () => {
  review.mockResolvedValueOnce({
    verdict: 'pass',
    severity: 0,
    reasons: [],
    diffFingerprint: 'fp-A',
    seats: [seat('reviewer-1', 'pass'), seat('reviewer-2', 'fail')],
  });
  const out = await runFallbackJuryGate(params());
  expect(out.stop).toBe(false);
  expect(completion()).toMatchObject({ outcome: 'passed', source: 'cli_epilogue' });
  expect(completion()!.seats).toEqual([
    { seatId: 'reviewer-1', role: 'reviewer', verdict: 'pass' },
    { seatId: 'reviewer-2', role: 'reviewer', verdict: 'fail' },
  ]);
});

test('a failing review also records its seats on the stopped completion', async () => {
  review.mockResolvedValueOnce({
    verdict: 'fail',
    severity: 70,
    reasons: ['broken'],
    findings: [],
    diffFingerprint: 'fp-A',
    seats: [seat('reviewer-1', 'fail'), seat('reviewer-2', 'fail')],
  });
  const out = await runFallbackJuryGate(params());
  expect(out.stop).toBe(true);
  expect(completion()).toMatchObject({ outcome: 'stopped', verdict: 'fail' });
  expect(completion()!.seats).toHaveLength(2);
});
