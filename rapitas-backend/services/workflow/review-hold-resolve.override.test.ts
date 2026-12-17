/**
 * review-hold-resolve.override テスト
 *
 * The override resolution of a review hold: commit/PR proceeds, bound to this
 * artifact + diff and to the criteria revision the held review judged. Split
 * out of review-hold-resolve.test.ts for the file-size limit (same doubles).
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
mock.module('../../config/database', () => ({
  prisma: { agentSession: { findFirst }, task: { findUnique: taskFindUnique } },
}));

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

const attemptVerifyRepair = mock(async (..._a: unknown[]) => ({ bounced: false })); // never called on override
mock.module('./verify-self-repair', () => ({ attemptVerifyRepair }));
mock.module('./publish/mark-latest-execution-failed', () => ({
  markLatestExecutionFailed: async () => {},
}));
mock.module('./blocked-task-write', () => ({ writeBlockedTaskWithReason: async () => {} }));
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

// The finished-screen check is covered by review-hold-resolve.screen-result.test.ts; here no mock was chosen.
mock.module('./screen-mock/screen-mock-result-question', () => ({
  gateScreenMockResult: async () => 'pass',
}));

const { resolveReviewHold } = await import('./review-hold-resolve');
const claims = await import('./publish/override/override-publish-claim');
const { computeCriteriaRevision } = await import('../task/task-criteria-revision');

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
  clearReviewHold.mockReset().mockResolvedValue(true);
  attemptVerifyRepair.mockClear();
  recordTransition.mockClear();
  recordJuryGateCompletion.mockClear();
  publishAfterReviewOverride.mockClear();
  registerVerifyCompletion.mockClear();
  claims.resetOverridePublishClaims();
});

describe('resolveReviewHold — override', () => {
  test('(b) 上書き: in_progress の保留を解除へ渡し、拒否記録も in_progress で残す（task 1687）', async () => {
    readReviewHold.mockResolvedValue({ ...HOLD, heldAt: 'in_progress' });
    sessions = [{ worktreePath: null, createdAt: 1, lastActivityAt: 1 }];
    const refused = await resolveReviewHold({
      taskId: 5,
      action: 'override',
      resolvedBy: 'u',
      publisher: PUBLISHER,
    });
    expect(refused).toMatchObject({ ok: false, reason: 'unbound' });
    expect(recordTransition).toHaveBeenCalledWith(
      expect.objectContaining({ fromStatus: 'in_progress', toStatus: 'in_progress' }),
    );
    sessions = [{ worktreePath: '/wt/5', createdAt: 1, lastActivityAt: 1 }];
    await resolveReviewHold({
      taskId: 5,
      action: 'override',
      resolvedBy: 'u',
      publisher: PUBLISHER,
    });
    expect(clearReviewHold.mock.calls.at(-1)?.[0]).toMatchObject({
      action: 'override',
      hold: { heldAt: 'in_progress' },
    });
  });

  test('(b) 上書き → この成果物と差分に束ねて通過を記録し、commit/PR を背景で始める', async () => {
    const r = await resolveReviewHold({
      taskId: 5,
      action: 'override',
      resolvedBy: 'ユーザー操作',
      publisher: PUBLISHER,
    });
    expect(r).toEqual({
      ok: true,
      action: 'override',
      outcome: 'publishing',
      workflowStatus: 'verify_done',
    });
    expect(recordJuryGateCompletion).toHaveBeenCalledWith({
      taskId: 5,
      verifySha256: 'sha-5',
      diffFingerprint: 'fp-5',
      criteriaRevision: computeCriteriaRevision(criteria),
      verdict: 'hold',
      outcome: 'passed',
      source: 'human_override',
    });
    // The route's publisher is what publishes — passed through untouched.
    expect(publishAfterReviewOverride).toHaveBeenCalledWith(
      5,
      '# verify',
      {
        binding: { verifySha256: 'sha-5', diffFingerprint: 'fp-5', worktreePath: '/wt/5' },
        hold: HOLD,
      },
      PUBLISHER,
    );
    // ...and it is not written into the hold's resolution record.
    expect(clearReviewHold.mock.calls[0][0]).not.toHaveProperty('publisher');
    // The resolution records the commit-stable target the completion paths
    // compare against (verify.md sha256 + publish worktree + git tree id).
    expect(clearReviewHold.mock.calls[0][0]).toMatchObject({
      target: {
        verifySha256: 'sha-5',
        treeId: 'tree-5',
        worktreePath: '/wt/5',
        criteriaRevision: computeCriteriaRevision(criteria),
      },
    });
    expect(stagedTreeIdentity).toHaveBeenCalledWith('/wt/5');
    // Registered in flight so the runner's verify-settle wait sees live work.
    expect(registerVerifyCompletion.mock.calls[0][0]).toBe(5);
    expect(attemptVerifyRepair).not.toHaveBeenCalled();
  });

  test.each([
    ['verify.md の sha256', () => (sha = null)],
    ['差分の fingerprint', () => (fp = null)],
    ['差分の git tree', () => (tree = null)],
  ])('(b) 上書きで %s が取得できなければ、保留を解かず公開もしない', async (_l, unset) => {
    unset();
    const r = await resolveReviewHold({
      taskId: 5,
      action: 'override',
      resolvedBy: 'u',
      publisher: PUBLISHER,
    });
    expect(r).toEqual({ ok: false, reason: 'unbound' });
    expect(clearReviewHold).not.toHaveBeenCalled();
    expect(recordJuryGateCompletion).not.toHaveBeenCalled();
    expect(publishAfterReviewOverride).not.toHaveBeenCalled();
    expect(recordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'adversarial_review_override_refused',
        toStatus: 'verify_done',
        metadata: expect.objectContaining({ reason: expect.any(String) }),
      }),
    );
  });

  test('(b) 上書きは公開処理と同じ「最後に動いたセッション」の worktree に束ねる', async () => {
    // A was created last, B was active last — commit/PR publishes from B.
    sessions = [
      { worktreePath: '/wt/A', createdAt: 9, lastActivityAt: 1 },
      { worktreePath: '/wt/B', createdAt: 1, lastActivityAt: 9 },
    ];
    await resolveReviewHold({
      taskId: 5,
      action: 'override',
      resolvedBy: 'u',
      publisher: PUBLISHER,
    });
    expect(publishAfterReviewOverride).toHaveBeenCalledWith(
      5,
      '# verify',
      expect.objectContaining({ binding: expect.objectContaining({ worktreePath: '/wt/B' }) }),
      PUBLISHER,
    );
  });

  test('(b) 公開処理が使うセッションに worktree が無ければ、上書きを受け付けない', async () => {
    // Publication would fall back to the theme directory — not what was reviewed.
    sessions = [
      { worktreePath: '/wt/A', createdAt: 1, lastActivityAt: 1 },
      { worktreePath: null, createdAt: 2, lastActivityAt: 9 },
    ];
    const r = await resolveReviewHold({
      taskId: 5,
      action: 'override',
      resolvedBy: 'u',
      publisher: PUBLISHER,
    });
    expect(r).toEqual({ ok: false, reason: 'unbound' });
    expect(clearReviewHold).not.toHaveBeenCalled();
    expect(publishAfterReviewOverride).not.toHaveBeenCalled();
  });

  describe('the override is bound to the criteria revision of the held review (design 4.5)', () => {
    const heldUnder = (revision: string) => ({ ...HOLD, criteriaRevision: revision });

    test('criteria changed since the hold → refused (criteria_changed_since), the hold stays', async () => {
      readReviewHold.mockResolvedValue(heldUnder(computeCriteriaRevision(criteria)) as never);
      criteria = { ...criteria, acceptanceCriteria: '["a","新しい条件"]' };
      const r = await resolveReviewHold({
        taskId: 5,
        action: 'override',
        resolvedBy: 'u',
        publisher: PUBLISHER,
      });
      expect(r).toEqual({ ok: false, reason: 'criteria_changed_since' });
      expect(clearReviewHold).not.toHaveBeenCalled();
      expect(recordJuryGateCompletion).not.toHaveBeenCalled();
      expect(publishAfterReviewOverride).not.toHaveBeenCalled();
      expect(recordTransition).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: 'adversarial_review_override_refused',
          metadata: expect.objectContaining({ reason: 'criteria_changed_since' }),
        }),
      );
    });

    test('same revision → the override proceeds', async () => {
      readReviewHold.mockResolvedValue(heldUnder(computeCriteriaRevision(criteria)) as never);
      const r = await resolveReviewHold({
        taskId: 5,
        action: 'override',
        resolvedBy: 'u',
        publisher: PUBLISHER,
      });
      expect(r).toEqual(expect.objectContaining({ ok: true, outcome: 'publishing' }));
    });

    test('a hold from before revisions existed binds to the current criteria', async () => {
      const r = await resolveReviewHold({
        taskId: 5,
        action: 'override',
        resolvedBy: 'u',
        publisher: PUBLISHER,
      });
      expect(r).toEqual(expect.objectContaining({ ok: true }));
      expect(recordJuryGateCompletion).toHaveBeenCalledWith(
        expect.objectContaining({ criteriaRevision: computeCriteriaRevision(criteria) }),
      );
    });
  });
});

// Task 1845: the mark that keeps the verifier run's epilogue from publishing.
describe('resolveReviewHold — 公開の印', () => {
  const override = () =>
    resolveReviewHold({ taskId: 5, action: 'override', resolvedBy: 'u', publisher: PUBLISHER });

  test('上書きは保留の解除より前に印を立てる', async () => {
    let marked = false;
    clearReviewHold.mockImplementation(async () => {
      marked = claims.readOverridePublishClaim(5) !== null;
      return true;
    });
    await override();
    expect(marked).toBe(true);
    expect(claims.readOverridePublishClaim(5)).not.toBeNull();
  });

  test('解除に負けた要求は印を残さない', async () => {
    clearReviewHold.mockResolvedValue(false);
    expect(await override()).toEqual({ ok: false, reason: 'cas_lost' });
    expect(claims.readOverridePublishClaim(5)).toBeNull();
  });

  test('解除に負けた要求は先行の印を消さない', async () => {
    claims.claimOverridePublish(5);
    const first = claims.readOverridePublishClaim(5);
    clearReviewHold.mockResolvedValue(false);
    await override();
    expect(claims.readOverridePublishClaim(5)?.settled).toBe(first!.settled);
  });

  test('先に印を作った要求が負けても、勝った要求の印は残る', async () => {
    const loser = claims.claimOverridePublish(5);
    claims.claimOverridePublish(5);
    loser.cancel();
    expect(claims.readOverridePublishClaim(5)).not.toBeNull();
  });

  test('公開の開始前に例外が出たら印を取り消す', async () => {
    recordJuryGateCompletion.mockImplementationOnce(async () => {
      throw new Error('db down');
    });
    await expect(override()).rejects.toThrow('db down');
    expect(claims.readOverridePublishClaim(5)).toBeNull();
  });

  test('accept は印を立てない', async () => {
    await resolveReviewHold({ taskId: 5, action: 'accept', resolvedBy: 'u', publisher: PUBLISHER });
    expect(claims.readOverridePublishClaim(5)).toBeNull();
  });
});
