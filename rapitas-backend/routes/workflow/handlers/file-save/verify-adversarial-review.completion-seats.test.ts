/**
 * verify-adversarial-review.completion-seats test
 *
 * Task 1589 (plan 表 D の R1・R4): the HTTP gate's completion record carries
 * the seats of the review that DECIDED it — the review itself on a pass, the
 * re-review after a worktree rebuild otherwise — so the below-tier relief
 * never reads another run's seats. Mocks mirror
 * verify-adversarial-review.follow-up-record.test.ts.
 */
import { beforeEach, expect, mock, test } from 'bun:test';
// Task 1687: a passing verify.md is reviewed while the task sits at in_progress.

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const mockPrisma = {
  task: {
    findUnique: mock(() =>
      Promise.resolve({ workflowStatus: 'in_progress', updatedAt: new Date(0) }),
    ),
    update: mock(() => Promise.resolve({})),
    updateMany: mock(() => Promise.resolve({ count: 1 })),
  },
  agentSession: { findFirst: mock(() => Promise.resolve({ worktreePath: '/wt/1' })) },
  workflowFile: { findFirst: mock(() => Promise.resolve({ sha256: 'sha-v1' })) },
};
mock.module('../../../../config', () => ({ prisma: mockPrisma }));

const appendedEvents: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
mock.module('../../../../services/memory/timeline', () => ({
  appendEvent: mock(async (e: { eventType: string; payload: Record<string, unknown> }) => {
    appendedEvents.push(e);
    return { id: appendedEvents.length };
  }),
  queryEvents: mock(async () => ({ events: [], total: 0 })),
}));
const completion = () =>
  appendedEvents.filter((e) => e.eventType === 'adversarial_review_gate_completed').at(-1)?.payload;

mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: mock(async () => {}),
}));
mock.module('./shared', () => ({
  markLatestExecutionFailed: mock(() => Promise.resolve()),
  wasNonConvergenceCutoffJustRecorded: mock(() => Promise.resolve(false)),
}));
const mockReview = mock(async (): Promise<Record<string, unknown>> => ({}));
mock.module('../../../../services/agents/verification/adversarial-diff-review', () => ({
  reviewDiffAdversarially: mockReview,
}));
let recovery: Record<string, unknown> = { recovered: false, reason: 'no_offending_files' };
mock.module('../../../../services/workflow/worktree-rebuild-recovery', () => ({
  tryRecoverFromHistoryContamination: mock(() => Promise.resolve(recovery)),
  notifyRecoveryFallbackBlocked: mock(() => Promise.resolve()),
}));
mock.module('../../../../services/workflow/jury-repair-history', () => ({
  buildJuryRepairReasonForTask: mock(async () => 'jury failed'),
}));
mock.module('../../../../services/workflow/verify-self-repair', () => ({
  attemptVerifyRepair: mock(async () => ({ bounced: false })),
}));

const { fakeJuryRunModule, fakeJuryRunState } =
  await import('../../../../services/workflow/jury-review-run.test-helpers');
const juryRun = fakeJuryRunState(() => 'sha-v1');
mock.module('../../../../services/workflow/jury-review-run', () => fakeJuryRunModule(juryRun));
const { runAdversarialDiffReview } = await import('./verify-adversarial-review');

const params = () => ({
  taskId: 1589,
  fileType: 'verify' as const,
  newStatus: 'verify_done',
  verifyGateBlocked: false,
  isConflictResolutionTask: false,
  savedContent: 'verify body',
  preferredBaseBranchForVerify: null,
});
/** A full SeatRecord, with the fields the completion record must drop. */
const seat = (seatId: string, verdict: string) => ({
  seatId,
  role: seatId === 'verifier' ? 'verifier' : 'reviewer',
  tier: 'premium',
  provider: 'claude',
  model: `model-${seatId}`,
  verdict,
  severity: 0,
  findingCount: 0,
});

beforeEach(() => {
  appendedEvents.length = 0;
  juryRun.stillBound = true;
  juryRun.acquire = true;
  recovery = { recovered: false, reason: 'no_offending_files' };
  mockReview.mockReset();
});

test('R1: a passing review writes its own seats (seatId / role / verdict only)', async () => {
  mockReview.mockResolvedValueOnce({
    verdict: 'pass',
    severity: 0,
    reasons: [],
    diffFingerprint: 'fp-A',
    seats: [seat('reviewer-1', 'pass'), seat('reviewer-2', 'pass')],
  });
  await runAdversarialDiffReview(params());
  expect(completion()).toMatchObject({ outcome: 'passed', verdict: 'pass' });
  expect(completion()!.seats).toEqual([
    { seatId: 'reviewer-1', role: 'reviewer', verdict: 'pass' },
    { seatId: 'reviewer-2', role: 'reviewer', verdict: 'pass' },
  ]);
});

test('R4: after a worktree rebuild the re-review (not the first review) owns the seats', async () => {
  recovery = { recovered: true, newWorktreePath: '/wt/rebuilt' };
  mockReview
    .mockResolvedValueOnce({
      verdict: 'fail',
      severity: 70,
      reasons: ['out-of-plan files from branch history'],
      diffFingerprint: 'fp-old',
      seats: [seat('reviewer-1', 'fail'), seat('reviewer-2', 'unknown')],
    })
    .mockResolvedValueOnce({
      verdict: 'pass',
      severity: 0,
      reasons: [],
      diffFingerprint: 'fp-new',
      seats: [seat('reviewer-1', 'pass'), seat('reviewer-2', 'pass'), seat('verifier', 'pass')],
    });
  await runAdversarialDiffReview(params());
  const done = completion()!;
  expect(done).toMatchObject({ diffFingerprint: 'fp-new', verdict: 'pass', outcome: 'passed' });
  expect(done.seats).toEqual([
    { seatId: 'reviewer-1', role: 'reviewer', verdict: 'pass' },
    { seatId: 'reviewer-2', role: 'reviewer', verdict: 'pass' },
    { seatId: 'verifier', role: 'verifier', verdict: 'pass' },
  ]);
});

test('a review without seats leaves the list absent (relief then refuses)', async () => {
  mockReview.mockResolvedValueOnce({
    verdict: 'pass',
    severity: 0,
    reasons: [],
    diffFingerprint: 'fp-A',
  });
  await runAdversarialDiffReview(params());
  expect(completion()).toBeDefined();
  expect(completion()!.seats).toBeUndefined();
});
