/**
 * status-transition テスト
 *
 * task 710: 非収束カットオフ時の `verify_validation_failed` 二重記録防止を
 * `repair.cutoffRecorded`（attemptVerifyRepair 呼び出し自身が返す帯域内シグナル）
 * で検証する。task 674/705 で導入された DB 読み取りガード
 * (wasNonConvergenceCutoffJustRecorded) は task 715 で同一事象が再発した実測が
 * あり単独では不十分 — このテストは DB 読み取りガードがすり抜けるケース
 * （false を返す）を模擬しても、cutoffRecorded フラグ単体で冗長な
 * recordTransition を止めることを実証する。ブロック処理・実行失敗マークは
 * cutoffRecorded の値に関わらず従来どおり実行されることも検証する。
 */
import { describe, expect, test, mock, beforeEach } from 'bun:test';

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const mockTaskUpdate = mock(() => Promise.resolve({})) as any;
// Task 1687: a passing verify.md enters the review with a CAS to in_progress.
const mockTaskUpdateMany = mock(async (_a: unknown) => ({ count: 1 }));
const mockWorkflowTransitionFindFirst = mock(() => Promise.resolve(null)) as any;
// The hold and its reason row are written together (task 1669): rows reach this fake as `tx`.
const mockTransitionCreate = mock(async ({ data }: { data: { cause: string } }) => {
  transitionCalls.push(data);
  return data;
});
const mockTransitionUpdate = mock(async (_a: unknown) => ({}));
const mockPrisma = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(mockPrisma),
  task: {
    update: mockTaskUpdate,
    updateMany: mockTaskUpdateMany,
    findUnique: mock(() =>
      Promise.resolve({ githubPrId: null as number | null, updatedAt: new Date(0) }),
    ),
  },
  workflowTransition: {
    findFirst: mockWorkflowTransitionFindFirst,
    create: mockTransitionCreate,
    update: mockTransitionUpdate,
  },
};
mock.module('../../../../config', () => ({ prisma: mockPrisma }));
mock.module('../../../../config/database', () => ({ prisma: mockPrisma }));

mock.module('../../../../services/workflow/completion-gate', () => ({
  researchConcludesNoChange: () => false,
}));

const transitionCalls: Array<{ cause: string }> = [];
const mockRecordTransition = mock((args: { cause: string }) => {
  transitionCalls.push(args);
  return Promise.resolve();
}) as any;
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: mockRecordTransition,
}));

mock.module('../../../../services/workflow/workflow-invariants', () => ({
  checkWorkflowInvariants: mock(() => Promise.resolve([])),
}));

const mockMarkLatestExecutionFailed = mock(() => Promise.resolve()) as any;
// The DB-read guard is forced to `false` throughout — simulating the task 715
// recurrence where this guard alone failed to catch the duplicate — so every
// test here isolates whether `repair.cutoffRecorded` alone stops the record.
const mockWasNonConvergenceCutoffJustRecorded = mock(() => Promise.resolve(false)) as any;
mock.module('./shared', () => ({
  markLatestExecutionFailed: mockMarkLatestExecutionFailed,
  wasNonConvergenceCutoffJustRecorded: mockWasNonConvergenceCutoffJustRecorded,
}));

const mockValidateVerify = mock(() => ({
  ok: false,
  missingSections: [],
  severity: 80,
  summary: 'verify.md self-contradicts',
}));
mock.module('../../../../services/workflow/phase-output-validator', () => ({
  validateVerify: mockValidateVerify,
}));

const mockAttemptVerifyRepair = mock(() => Promise.resolve({ bounced: false })) as any;
const mockRequirementReplan = mock(
  async (): Promise<{
    committed: boolean;
    reason: string;
    completionReceipt?: { taskId: number; evaluatedUpdatedAt: Date };
  }> => ({ committed: false, reason: 'no_mismatch' }),
);
const advanceVerify = mock(async (_db: unknown, receipt: unknown) => receipt);
const assertVerify = mock(async (_db: unknown, _receipt: unknown) => {});
mock.module('../../../../services/workflow/requirement-replan-commit', () => ({
  advanceReviewedVerify: advanceVerify,
  assertReviewedTaskCurrent: assertVerify,
}));
mock.module('../../../../services/workflow/requirement-replan-service', () => ({
  attemptRequirementReplan: mockRequirementReplan,
}));
mock.module('../../../../services/workflow/verify-self-repair', () => ({
  attemptVerifyRepair: mockAttemptVerifyRepair,
}));

const { computeAndApplyStatusTransition } = await import('./status-transition');
const { RequirementReplanHeldError } = await import('../../../../middleware/error-handler');

function buildParams() {
  return {
    taskId: 715,
    fileType: 'verify' as const,
    currentStatus: 'in_progress',
    savedContent: 'verify body',
  };
}

describe('computeAndApplyStatusTransition — 非収束カットオフの二重記録防止', () => {
  beforeEach(() => {
    advanceVerify.mockReset().mockImplementation(async (_db, receipt) => receipt);
    assertVerify.mockReset().mockImplementation(async () => {});
    mockTaskUpdateMany.mockReset().mockResolvedValue({ count: 1 });
    mockRequirementReplan
      .mockReset()
      .mockResolvedValue({ committed: false, reason: 'no_mismatch' });
    mockValidateVerify.mockReset().mockReturnValue({
      ok: false,
      missingSections: [],
      severity: 80,
      summary: 'verify.md self-contradicts',
    });
    transitionCalls.length = 0;
    mockTransitionCreate.mockClear();
    mockTransitionUpdate.mockClear();
    mockRecordTransition.mockClear();
    mockTaskUpdate.mockClear();
    mockPrisma.task.findUnique
      .mockReset()
      .mockResolvedValue({ githubPrId: null, updatedAt: new Date(0) });
    mockMarkLatestExecutionFailed.mockClear();
    mockWorkflowTransitionFindFirst.mockReset().mockResolvedValue(null);
    mockAttemptVerifyRepair.mockReset().mockResolvedValue({ bounced: false });
  });

  test('committed replan returns before verification repair and completion advancement', async () => {
    mockRequirementReplan.mockResolvedValueOnce({
      committed: true,
      reason: 'requirement_evidence_replan',
    });
    const result = await computeAndApplyStatusTransition(buildParams());
    expect(result.newStatus).toBe('research_done');
    expect(result.verifyRepairBounced).toBe(true);
    expect(mockValidateVerify).not.toHaveBeenCalled();
    expect(mockAttemptVerifyRepair).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  test('unknown replan review cannot advance or consume implementation repair', async () => {
    mockRequirementReplan.mockResolvedValueOnce({ committed: false, reason: 'unknown' });
    await expect(computeAndApplyStatusTransition(buildParams())).rejects.toThrow('review held');
    expect(mockAttemptVerifyRepair).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  test.each([
    'not_reviewable',
    'stale_task',
    'stale_snapshot',
    'execution_superseded',
    'review_in_progress',
    'theme_paused',
  ])(
    '想定内の保留理由 %s は RequirementReplanHeldError(409) で投げられ、ERRORログを誘発しない(#1023)',
    async (reason) => {
      mockRequirementReplan.mockResolvedValueOnce({ committed: false, reason });
      let caught: unknown;
      try {
        await computeAndApplyStatusTransition(buildParams());
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(RequirementReplanHeldError);
      expect((caught as Error).message).toBe(`Requirement replan review held: ${reason}`);
      expect(mockTaskUpdate).not.toHaveBeenCalled();
    },
  );

  test('未知の保留理由は従来どおり汎用 Error のまま(ERRORログで可視化)', async () => {
    mockRequirementReplan.mockResolvedValueOnce({ committed: false, reason: 'unknown' });
    let caught: unknown;
    try {
      await computeAndApplyStatusTransition(buildParams());
    } catch (e) {
      caught = e;
    }
    expect(caught).not.toBeInstanceOf(RequirementReplanHeldError);
  });

  test('budget_exhausted は RequirementReplanHeldError(AppError) として投げられ、ERRORログを誘発しない(#961)', async () => {
    // priorReplans>=3 に達した状態は再計画不能を示す想定内の打ち止めであり、
    // 未知のクラッシュではない。plain Error のままだと error-handler.ts の
    // Generic server error 分岐(log.error 'Unhandled error')に落ちるため、
    // AppError 化して同分岐を回避することを検証する。
    mockRequirementReplan.mockResolvedValueOnce({ committed: false, reason: 'budget_exhausted' });
    let caught: unknown;
    try {
      await computeAndApplyStatusTransition(buildParams());
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RequirementReplanHeldError);
    expect((caught as InstanceType<typeof RequirementReplanHeldError>).message).toBe(
      'Requirement replan review held: budget_exhausted',
    );
    expect((caught as InstanceType<typeof RequirementReplanHeldError>).statusCode).toBe(409);
    expect(mockAttemptVerifyRepair).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  test('validator exception never advances a saved artifact to verify_done', async () => {
    mockValidateVerify.mockImplementationOnce(() => {
      throw new Error('validator unavailable');
    });
    await expect(computeAndApplyStatusTransition(buildParams())).rejects.toThrow(
      'validator unavailable',
    );
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockAttemptVerifyRepair).not.toHaveBeenCalled();
  });

  test('repair exception never advances the failed artifact to verify_done', async () => {
    mockAttemptVerifyRepair.mockRejectedValueOnce(new Error('repair database unavailable'));
    await expect(computeAndApplyStatusTransition(buildParams())).rejects.toThrow(
      'repair database unavailable',
    );
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(transitionCalls).toHaveLength(0);
  });

  test('a prior pass and existing PR cannot override the current partial verdict', async () => {
    mockWorkflowTransitionFindFirst.mockResolvedValue({ id: 1 });
    mockPrisma.task.findUnique.mockResolvedValue({ githubPrId: 100, updatedAt: new Date(0) });
    mockAttemptVerifyRepair.mockResolvedValue({ bounced: true, newStatus: 'plan_approved' });
    const result = await computeAndApplyStatusTransition({
      ...buildParams(),
      savedContent: '| 全体判定 | ⚠️ 一部失敗 |',
    });
    expect(result.newStatus).toBe('plan_approved');
    expect(mockAttemptVerifyRepair).toHaveBeenCalledTimes(1);
  });

  for (const [severity, savedContent] of [
    [80, '✅ 検証成功\n2 failed'],
    [90, '実装済みのはずだが空diffで❌ 実装漏れと誤検知された本文'],
    [100, '[Claude Code] Starting execution...'],
    [100, ''],
  ] as const) {
    test(`current failure ${severity}: ${JSON.stringify(savedContent)} cannot be rescued by a prior pass and PR`, async () => {
      mockWorkflowTransitionFindFirst.mockResolvedValue({ id: 1 });
      mockPrisma.task.findUnique.mockResolvedValue({ githubPrId: 100, updatedAt: new Date(0) });
      mockValidateVerify.mockReturnValue({
        ok: false,
        missingSections: [],
        severity,
        summary: 'current validation failed',
      });
      mockAttemptVerifyRepair.mockResolvedValue({ bounced: true, newStatus: 'plan_approved' });
      const result = await computeAndApplyStatusTransition({ ...buildParams(), savedContent });
      expect(result.newStatus).toBe('plan_approved');
      expect(result.verifyRerunAlreadyDone).toBe(false);
      expect(mockAttemptVerifyRepair).toHaveBeenCalledTimes(1);
      expect(mockTaskUpdate).not.toHaveBeenCalled();
    });
  }

  test.each([
    'verify_repair_non_repairable',
    'verify_repair_non_convergence',
    'verify_repair_lifetime_exceeded',
    'verify_invariant_no_convergence',
  ])('打ち切り %s の行を補完し、行を追加しないこと', async (cause) => {
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: false, cutoffRecorded: true });
    mockWorkflowTransitionFindFirst.mockResolvedValue({
      id: 1,
      cause,
      metadata: '{}',
      createdAt: new Date(),
    });

    const result = await computeAndApplyStatusTransition(buildParams());

    expect(transitionCalls).toHaveLength(0);
    expect(mockTransitionUpdate).toHaveBeenCalledTimes(1);
    const completed = mockTransitionUpdate.mock.calls[0][0] as { data: { metadata: string } };
    expect(JSON.parse(completed.data.metadata)).toMatchObject({
      reason: 'verify.md self-contradicts',
      taskStatusTo: 'blocked',
    });
    // ブロック処理・実行失敗マークは cutoffRecorded の値に関わらず従来どおり実行される。
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 715, updatedAt: new Date(0) },
        data: expect.objectContaining({ status: 'blocked' }),
      }),
    );
    expect(mockMarkLatestExecutionFailed).toHaveBeenCalledTimes(1);
    expect(result.newStatus).toBeUndefined();
  });

  test('cutoffRecorded が undefined（予算枯渇など非収束カットオフ以外）なら従来どおり記録すること', async () => {
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: false });

    await computeAndApplyStatusTransition(buildParams());

    expect(transitionCalls.filter((c) => c.cause === 'verify_validation_failed')).toHaveLength(1);
    expect(transitionCalls).toHaveLength(1);
    const row = transitionCalls[0] as unknown as { metadata: string; invariantViolation: boolean };
    expect(row.invariantViolation).toBe(true);
    expect(JSON.parse(row.metadata)).toMatchObject({
      reason: 'verify.md self-contradicts',
      taskStatusTo: 'blocked',
      sizeBytes: 'verify body'.length,
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 715, updatedAt: new Date(0) },
        data: expect.objectContaining({ status: 'blocked' }),
      }),
    );
  });
});
