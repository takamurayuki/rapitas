/**
 * review-hold-resolve テスト
 *
 * The two resolutions a human may take on a review hold: accept the findings
 * (repair loop) or override (commit/PR proceeds, bound to this artifact+diff).
 * This file covers accept; override is in review-hold-resolve.override.test.ts
 * (split for the file-size limit, same doubles).
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { OverridePublisher } from './publish/override-publisher';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
// Sessions as the DB would order them: findFirst honours the requested orderBy
// (and a worktreePath filter) so the test proves WHICH session is chosen.
type SessionRow = { worktreePath: string | null; createdAt: number; lastActivityAt: number };
let sessions: SessionRow[] = [];
const findFirst = mock(
  async (q: { where?: { worktreePath?: unknown }; orderBy?: Record<string, string> }) => {
    const key = Object.keys(q.orderBy ?? {})[0] as 'createdAt' | 'lastActivityAt';
    const rows = q.where?.worktreePath ? sessions.filter((s) => s.worktreePath) : sessions;
    const top = [...rows].sort((a, b) => b[key] - a[key])[0];
    return top ? { worktreePath: top.worktreePath } : null;
  },
);
// The task's completion criteria — the override binds to their revision (design 4.5).
let criteria = { goals: '["g"]', constraints: null as string | null, acceptanceCriteria: '["a"]' };
const taskFindUnique = mock(async (_q: unknown) => criteria);
// The accept hold runs through the real aggregate writer; its row reaches `recordTransition` too.
const holdUpdate = mock(async (_a: unknown) => ({}));
const db = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(db),
  agentSession: { findFirst },
  task: {
    update: holdUpdate,
    findUnique: async (q: unknown) => ({
      ...(await taskFindUnique(q)),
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

const HOLD = {
  reason: 'unresolved_dispute' as const,
  detail: '検証席が判定できませんでした',
  findings: [
    {
      severity: 'blocker' as const,
      summary: 'null 未処理',
      evidence: 'a.ts:1',
      gating: true,
      verification: 'undetermined' as const,
    },
    { severity: 'minor' as const, summary: '命名', gating: false },
  ],
  severity: 90,
};
type Hold = typeof HOLD & { heldAt?: 'in_progress' | 'verify_done' };
const readReviewHold = mock(async (_id: number): Promise<Hold | null> => HOLD);
const clearReviewHold = mock(async (_p: unknown) => true);
mock.module('./review-hold', () => ({
  readReviewHold,
  probeReviewHold: async () => ({ state: 'clear' }),
  clearReviewHold,
}));

const attemptVerifyRepair = mock(
  async (
    ..._a: unknown[]
  ): Promise<{
    bounced: boolean;
    newStatus?: string;
    stale?: boolean;
    cutoffRecorded?: boolean;
  }> => ({
    bounced: true,
    newStatus: 'plan_approved',
  }),
);
mock.module('./verify-self-repair', () => ({ attemptVerifyRepair }));
const markLatestExecutionFailed = mock(async () => {});
mock.module('./publish/mark-latest-execution-failed', () => ({
  markLatestExecutionFailed,
}));
const recordTransition = mock(async (_t: Record<string, unknown>) => {});
mock.module('./transition-recorder', () => ({ recordTransition }));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => '# verify' }));

const recordJuryGateCompletion = mock(async (_c: Record<string, unknown>) => {});
let sha: string | null = 'sha-5';
let fp: string | null = 'fp-5';
mock.module('./verify-jury-completion', () => ({
  readVerifySha256: async () => sha,
  recordJuryGateCompletion,
}));
mock.module('../agents/verification/review-diff-fingerprint', () => ({
  currentDiffFingerprint: async () => fp,
}));
let tree: string | null = 'tree-5';
const stagedTreeIdentity = mock(async (_cwd: string) => tree);
mock.module('./publish/workflow-auto-commit-tree-identity', () => ({
  stagedTreeIdentity,
  committedTreeIdentity: async () => tree,
}));
const publishAfterReviewOverride = mock(async (..._a: unknown[]) => 'completed');
mock.module('./review-hold-publish', () => ({ publishAfterReviewOverride }));
const registerVerifyCompletion = mock((_id: number, _w: Promise<unknown>) => {});
mock.module('./verify-completion-inflight', () => ({ registerVerifyCompletion }));

const { resolveReviewHold } = await import('./review-hold-resolve');

// Stand-in for the route's commit/PR operations; the service only passes it on.
const PUBLISHER = {
  performAutoCommitAndPR: async () => ({}),
  isNoChangeCompletion: () => false,
  handleVerifyGateBlocked: async () => ({}),
} as unknown as OverridePublisher;

beforeEach(() => {
  criteria = { goals: '["g"]', constraints: null, acceptanceCriteria: '["a"]' };
  readReviewHold.mockReset().mockResolvedValue(HOLD);
  sessions = [{ worktreePath: '/wt/5', createdAt: 1, lastActivityAt: 1 }];
  sha = 'sha-5';
  fp = 'fp-5';
  tree = 'tree-5';
  stagedTreeIdentity.mockClear();
  readReviewHold.mockReset().mockResolvedValue(HOLD);
  clearReviewHold.mockReset().mockResolvedValue(true);
  attemptVerifyRepair.mockReset().mockResolvedValue({ bounced: true, newStatus: 'plan_approved' });
  holdUpdate.mockClear();
  recordTransition.mockClear();
  recordJuryGateCompletion.mockClear();
  publishAfterReviewOverride.mockClear();
  registerVerifyCompletion.mockClear();
});

describe('resolveReviewHold', () => {
  test('保留していなければ何もしない', async () => {
    readReviewHold.mockResolvedValue(null);
    expect(
      await resolveReviewHold({
        taskId: 5,
        action: 'accept',
        resolvedBy: 'u',
        publisher: PUBLISHER,
      }),
    ).toEqual({
      ok: false,
      reason: 'not_held',
    });
    expect(clearReviewHold).not.toHaveBeenCalled();
  });

  test('解除の CAS に負けたら何もしない（二重操作）', async () => {
    clearReviewHold.mockResolvedValue(false);
    expect(
      await resolveReviewHold({
        taskId: 5,
        action: 'override',
        resolvedBy: 'u',
        publisher: PUBLISHER,
      }),
    ).toEqual({
      ok: false,
      reason: 'cas_lost',
    });
    expect(publishAfterReviewOverride).not.toHaveBeenCalled();
  });

  test('(a) 受け入れ → 判定を決めた指摘を差し戻し理由にして修復ループへ', async () => {
    const r = await resolveReviewHold({
      taskId: 5,
      action: 'accept',
      resolvedBy: 'ユーザー操作',
      publisher: PUBLISHER,
    });
    expect(r).toEqual({
      ok: true,
      action: 'accept',
      outcome: 'bounced',
      workflowStatus: 'plan_approved',
    });
    const [taskId, status, reason, content] = attemptVerifyRepair.mock.calls[0] as [
      number,
      string,
      string,
      string,
    ];
    expect([taskId, status, content]).toEqual([5, 'verify_done', '# verify']);
    expect(reason).toContain('null 未処理');
    expect(reason).not.toContain('命名');
    expect(recordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'adversarial_review_failed',
        toStatus: 'plan_approved',
        metadata: expect.objectContaining({ source: 'review_hold_accept' }),
      }),
    );
    expect(holdUpdate).not.toHaveBeenCalled();
  });

  test('(a) 受け入れで修復上限なら blocked', async () => {
    attemptVerifyRepair.mockResolvedValue({ bounced: false });
    const r = await resolveReviewHold({
      taskId: 5,
      action: 'accept',
      resolvedBy: 'u',
      publisher: PUBLISHER,
    });
    expect(r).toMatchObject({ ok: true, outcome: 'blocked' });
    expect(holdUpdate).toHaveBeenCalledTimes(1);
    expect(recordTransition).toHaveBeenCalledTimes(1);
    expect(recordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'adversarial_review_failed',
        metadata: expect.objectContaining({
          source: 'review_hold_accept',
          reason: expect.stringContaining('null 未処理'),
          taskStatusTo: 'blocked',
        }),
      }),
    );
  });

  // Task 1687: a hold written while the verify.md was under review sits at
  // in_progress — accepting it bounces from there, never from verify_done.
  test('(a) 受け入れ: in_progress の保留は in_progress から差し戻す（task 1687）', async () => {
    readReviewHold.mockResolvedValue({ ...HOLD, heldAt: 'in_progress' });
    const r = await resolveReviewHold({
      taskId: 5,
      action: 'accept',
      resolvedBy: 'u',
      publisher: PUBLISHER,
    });
    expect(r).toMatchObject({ ok: true, outcome: 'bounced' });
    expect(attemptVerifyRepair.mock.calls[0][1]).toBe('in_progress');
    expect(recordTransition).toHaveBeenCalledWith(
      expect.objectContaining({ cause: 'adversarial_review_failed', fromStatus: 'in_progress' }),
    );
  });

  test('(a) 受け入れ: in_progress の保留で修復上限なら in_progress のまま blocked（task 1687）', async () => {
    readReviewHold.mockResolvedValue({ ...HOLD, heldAt: 'in_progress' });
    attemptVerifyRepair.mockResolvedValue({ bounced: false });
    const r = await resolveReviewHold({
      taskId: 5,
      action: 'accept',
      resolvedBy: 'u',
      publisher: PUBLISHER,
    });
    expect(r).toEqual({
      ok: true,
      action: 'accept',
      outcome: 'blocked',
      workflowStatus: 'in_progress',
    });
  });
});
