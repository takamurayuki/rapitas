/**
 * review-hold テスト
 *
 * The hold reuses the halt columns (every selector already skips a halted
 * task) plus a same-status transition at the evaluated status (task 1687: it
 * no longer moves the task to verify_done), and never overwrites a different halt.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

const updateMany = mock(async (_a: unknown) => ({ count: 1 }));
const findUnique = mock(async (_a: unknown): Promise<Record<string, unknown> | null> => null);
const transitionFindFirst = mock(
  async (_a: unknown): Promise<{ metadata: unknown } | null> => null,
);
/** Resolution records: written inside the release's transaction (task 1845). */
const transitionCreate = mock(async (_a: { data: Record<string, unknown> }) => ({ id: 1 }));
const db = {
  task: { updateMany, findUnique },
  workflowTransition: { findFirst: transitionFindFirst, create: transitionCreate },
};
mock.module('../../config/database', () => ({
  prisma: { ...db, $transaction: async (run: (tx: typeof db) => unknown) => run(db) },
}));
const resolutionMetadata = () =>
  JSON.parse(String(transitionCreate.mock.calls.at(-1)?.[0].data.metadata));
const recordTransition = mock(async (_t: Record<string, unknown>) => {});
mock.module('./transition-recorder', () => ({ recordTransition }));
const appendEvent = mock(async (_e: Record<string, unknown>) => ({ id: 1 }));
mock.module('../memory/timeline', () => ({ appendEvent }));

const {
  holdForHumanReview,
  holdFromReview,
  readReviewHold,
  clearReviewHold,
  REVIEW_HOLD_HALT_REASON,
  REVIEW_HOLD_CAUSE,
  REVIEW_HOLD_RESOLVED_CAUSE,
} = await import('./review-hold');

const FINDING = {
  severity: 'blocker' as const,
  summary: 'null 未処理',
  evidence: 'a.ts:1',
  gating: true,
};

beforeEach(() => {
  updateMany.mockReset().mockResolvedValue({ count: 1 });
  findUnique.mockReset().mockResolvedValue(null);
  transitionFindFirst.mockReset().mockResolvedValue(null);
  recordTransition.mockClear();
  transitionCreate.mockClear();
  appendEvent.mockClear();
});

describe('holdForHumanReview', () => {
  test('verify_done に止め、停止列に保留理由を書き、遷移と timeline に理由を残す', async () => {
    const r = await holdForHumanReview({
      taskId: 5,
      reason: 'unresolved_dispute',
      detail: '検証席が判定できませんでした',
      findings: [FINDING],
      severity: 90,
      source: 'http_save',
    });
    expect(r).toBe('held');
    const arg = updateMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(arg.where).toMatchObject({
      id: 5,
      workflowStatus: 'verify_done',
      status: { in: ['in-progress', 'in_progress'] },
    });
    // Never written over a different halt (e.g. the iteration budget's).
    expect(arg.where.OR).toEqual([
      { haltReason: null },
      { haltReason: '' },
      { haltReason: REVIEW_HOLD_HALT_REASON },
    ]);
    expect(arg.data).toMatchObject({ haltReason: REVIEW_HOLD_HALT_REASON });
    // Task 1687: the hold never moves the status (default evaluated status = verify_done).
    expect(arg.data).not.toHaveProperty('workflowStatus');
    expect(recordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: REVIEW_HOLD_CAUSE,
        fromStatus: 'verify_done',
        toStatus: 'verify_done',
        metadata: expect.objectContaining({
          holdReason: 'unresolved_dispute',
          findings: [FINDING],
        }),
      }),
    );
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'review_hold', correlationId: 'task-5' }),
    );
  });

  test('評価状態（in_progress）のまま止め、verify_done へは移さない（task 1687）', async () => {
    await holdForHumanReview({
      taskId: 5,
      fromStatus: 'in_progress',
      reason: 'jury_unavailable_high_risk',
      detail: 'x',
      findings: [],
      source: 'cli_epilogue',
    });
    const arg = updateMany.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(arg.where.workflowStatus).toBe('in_progress');
    expect((updateMany.mock.calls[0][0] as { data: object }).data).not.toHaveProperty(
      'workflowStatus',
    );
    expect(recordTransition.mock.calls[0][0]).toMatchObject({
      fromStatus: 'in_progress',
      toStatus: 'in_progress',
    });
  });

  test('CAS に負けたら何も記録しない', async () => {
    updateMany.mockResolvedValue({ count: 0 });
    const r = await holdForHumanReview({
      taskId: 5,
      reason: 'unresolved_dispute',
      detail: 'x',
      findings: [],
      source: 'http_save',
    });
    expect(r).toBe('cas_lost');
    expect(recordTransition).not.toHaveBeenCalled();
    expect(appendEvent).not.toHaveBeenCalled();
  });
});

describe('holdFromReview', () => {
  test('レビュー結果から理由・説明・指摘・席・争点・リスク根拠をそのまま記録する', async () => {
    await holdFromReview({
      taskId: 6,
      source: 'cli_epilogue',
      fromStatus: 'in_progress',
      review: {
        severity: 70,
        reasons: ['r'],
        findings: [FINDING],
        awaitingHuman: { reason: 'jury_unavailable_high_risk', detail: 'リスクの根拠: x' },
        seats: [{ seatId: 'reviewer-1' }],
        unavailableRisk: { high: true, source: 'diff_paths' },
      },
    });
    const t = recordTransition.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect(t.metadata).toMatchObject({
      source: 'cli_epilogue',
      holdReason: 'jury_unavailable_high_risk',
      detail: 'リスクの根拠: x',
      findings: [FINDING],
      severity: 70,
      seats: [{ seatId: 'reviewer-1' }],
      risk: { high: true, source: 'diff_paths' },
    });
  });
});

describe('readReviewHold', () => {
  test('保留中なら最新の保留遷移から理由と指摘を返す', async () => {
    findUnique.mockResolvedValue({
      haltReason: REVIEW_HOLD_HALT_REASON,
      workflowStatus: 'verify_done',
    });
    transitionFindFirst.mockResolvedValue({
      metadata: JSON.stringify({
        holdReason: 'unresolved_dispute',
        detail: 'd',
        findings: [FINDING],
        severity: 90,
      }),
    });
    expect(await readReviewHold(5)).toEqual({
      reason: 'unresolved_dispute',
      detail: 'd',
      findings: [FINDING],
      severity: 90,
      heldAt: 'verify_done',
    });
  });

  test('in_progress の保留（審査中に保留、task 1687）も保留として読み、heldAt を返す', async () => {
    findUnique.mockResolvedValue({
      haltReason: REVIEW_HOLD_HALT_REASON,
      workflowStatus: 'in_progress',
    });
    transitionFindFirst.mockResolvedValue({ metadata: '{}' });
    expect(await readReviewHold(5)).toMatchObject({ heldAt: 'in_progress' });
  });

  test('別の停止理由・verify_done 以外なら保留ではない', async () => {
    findUnique.mockResolvedValue({
      haltReason: 'iteration_budget_cost',
      workflowStatus: 'verify_done',
    });
    expect(await readReviewHold(5)).toBeNull();
    findUnique.mockResolvedValue({
      haltReason: REVIEW_HOLD_HALT_REASON,
      workflowStatus: 'plan_approved',
    });
    expect(await readReviewHold(5)).toBeNull();
  });
});

describe('clearReviewHold', () => {
  const hold = { reason: 'unresolved_dispute' as const, detail: 'd', findings: [] };

  test('レビュー保留だけを解除し、誰がどう解消したかを記録する', async () => {
    expect(
      await clearReviewHold({
        taskId: 5,
        action: 'override',
        resolvedBy: 'ユーザー操作',
        note: '確認済み',
        hold,
      }),
    ).toBe(true);
    const arg = updateMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(arg.where).toEqual({
      id: 5,
      workflowStatus: 'verify_done',
      haltReason: REVIEW_HOLD_HALT_REASON,
    });
    expect(arg.data).toEqual({ haltReason: null, haltedAt: null, resumeCondition: null });
    expect(transitionCreate.mock.calls.at(-1)?.[0].data).toMatchObject({
      cause: REVIEW_HOLD_RESOLVED_CAUSE,
      actor: 'user',
    });
    expect(resolutionMetadata()).toMatchObject({
      action: 'override',
      resolvedBy: 'ユーザー操作',
      note: '確認済み',
    });
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'review_hold_resolved' }),
    );
  });

  test('上書きの対象（sha256・tree・worktree）を解消記録に残す', async () => {
    const target = { verifySha256: 'sha-5', treeId: 'tree-5', worktreePath: '/wt/5' };
    await clearReviewHold({ taskId: 5, action: 'override', resolvedBy: 'u', hold, target });
    expect(resolutionMetadata()).toMatchObject({ binding: target });
  });

  test('既に解除済みなら false で、何も記録しない', async () => {
    updateMany.mockResolvedValue({ count: 0 });
    expect(await clearReviewHold({ taskId: 5, action: 'accept', resolvedBy: 'x', hold })).toBe(
      false,
    );
    expect(transitionCreate).not.toHaveBeenCalled();
  });
});
