/**
 * review-hold-publish.fixture
 *
 * Module mocks and publish helper for review-hold-publish.test.ts.
 * Split from the test file for the file-size limit (task 1669).
 */
import { mock } from 'bun:test';
import type { OverridePublisher } from './publish/override-publisher';

export const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
export const updateMany = mock(async (_a: unknown) => ({ count: 1 }));
export const recordTransition = mock(async (_t: Record<string, unknown>) => {});
mock.module('./transition-recorder', () => ({ recordTransition }));
// The holds run through the real aggregate writer; its row reaches `recordTransition` too.
export const holdUpdate = mock(async (_a: unknown) => ({}));
export const db = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(db),
  task: {
    updateMany,
    update: holdUpdate,
    findUnique: async () => ({
      updatedAt: new Date(0),
      status: 'in-progress',
      workflowStatus: 'verify_done',
    }),
  },
  workflowTransition: {
    create: async ({ data }: { data: Record<string, unknown> }) =>
      recordTransition({ ...data, metadata: JSON.parse(data.metadata as string) }),
  },
};
mock.module('../../config/database', () => ({ prisma: db }));
export const linked = { current: false };
mock.module('./workflow-cli-executor-helpers', () => ({
  taskHasLinkedPr: async () => linked.current,
}));
export const holdForRequiredMerge = mock(async (_p: unknown) => true);
mock.module('./required-merge-hold', () => ({ holdForRequiredMerge }));
export const mergeRequired = { current: false };
mock.module('./verify-settle-artifact-recovery', () => ({
  isAwaitingRequiredMerge: async () => mergeRequired.current,
  isAwaitingStagedPrCompletion: async () => false,
}));
export type Acpr = Record<string, unknown>;
export const performAutoCommitAndPR = mock(async (..._a: unknown[]): Promise<Acpr> => ({}));
// The REAL classifier: a stub that always says "changed" hid the path where a
// no-change verdict swallowed a stop/publication error (G2 re-review item 2).
export const { isNoChangeCompletion } =
  await import('../../routes/workflow/workflow-auto-commit-classify');
export const handleVerifyGateBlocked = mock(async (_p: unknown) => ({
  newStatus: 'plan_approved',
}));
// Injected by the route in production (services must not import routes).
export const PUBLISHER = {
  performAutoCommitAndPR,
  isNoChangeCompletion,
  handleVerifyGateBlocked,
} as unknown as OverridePublisher;

export const currentSha: { current: string | null } = { current: 'sha-5' };
export const currentFp: { current: string | null } = { current: 'fp-5' };
mock.module('./verify-jury-completion', () => ({
  readVerifySha256: async () => currentSha.current,
}));
mock.module('../agents/verification/review-diff-fingerprint', () => ({
  currentDiffFingerprint: async () => currentFp.current,
}));
export const holdForHumanReview = mock(async (_p: Record<string, unknown>) => 'held' as const);
mock.module('./review-hold', () => ({ holdForHumanReview }));

// Verifier eligibility is fixed as confirmed here; refusal is covered through the
// real check in the *.verifier-eligibility.test.ts files.
mock.module('./verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));

export const { publishAfterReviewOverride } = await import('./review-hold-publish');

export const HOLD = {
  reason: 'unresolved_dispute' as const,
  detail: '検証席が判定できませんでした',
  findings: [{ severity: 'blocker' as const, summary: 'null 未処理', gating: true }],
  severity: 90,
};
export const CTX = {
  binding: { verifySha256: 'sha-5', diffFingerprint: 'fp-5', worktreePath: '/wt/5' },
  hold: HOLD,
};
export const publish = () => publishAfterReviewOverride(5, '# verify', CTX, PUBLISHER);
