/**
 * verify-commit-pr テスト
 *
 * runVerifyCommitPrCompletion の完了遷移CAS（compare-and-swap）を検証:
 * no-change完了 / conflict-resolution完了を同一タスクで並行に2回起動しても、
 * 完了遷移 (recordTransition) が1回しか記録されないこと (task 594 で
 * verify_no_change_confirmed が242ms差で二重記録された実測不具合の回帰防止)。
 * ゲート失敗分岐・PR必須ゲートは workflow-handlers-files.test.ts が担当する。
 */
import { describe, expect, test } from 'bun:test';
import {
  dbWorkflowStatus,
  completionRefusal,
  updateManyCalls,
  transitionCalls,
  mockTransitionFindFirst,
  mockTransitionUpdate,
  mockPrisma,
  sideEffectsCalls,
  prVerdictFixture,
  prVerdictCalls,
  repairFixture,
  repairCalls,
  awaitingRequiredMerge,
  mockHoldForRequiredMerge,
  buildParams,
  runVerifyCommitPrCompletion,
} from './verify-commit-pr.fixture';

describe('runVerifyCommitPrCompletion — 完了遷移のCAS（二重記録防止）', () => {
  test('conflict completion refuses a stop without writing completion or side effects', async () => {
    completionRefusal.current = 'stop_not_resumed';
    await expect(
      runVerifyCommitPrCompletion(
        buildParams({
          isConflictResolutionTask: true,
          conflictTask: { title: 'resolve conflict', githubPrId: 7 },
        }),
      ),
    ).rejects.toThrow('Reviewed conflict completion held');
    expect(transitionCalls).toEqual([]);
    expect(sideEffectsCalls).toEqual([]);
    expect(dbWorkflowStatus.current).toBe('verify_done');
  });
  test('no-change完了を並行2回起動しても verify_no_change_confirmed 遷移が1回のみ記録されること', async () => {
    const [r1, r2] = await Promise.all([
      runVerifyCommitPrCompletion(buildParams()),
      runVerifyCommitPrCompletion(buildParams()),
    ]);

    const noChangeTransitions = transitionCalls.filter(
      (t) => t.cause === 'verify_no_change_confirmed',
    );
    expect(noChangeTransitions.length).toBe(1);
    // 勝者のみ taskMarkedDone / newStatus=completed になること
    const done = [r1, r2].filter((r) => r.taskMarkedDone);
    expect(done.length).toBe(1);
    expect(done[0]!.newStatus).toBe('completed');
    // 完了副作用も勝者の1回のみ発火すること
    expect(sideEffectsCalls.length).toBe(1);
  });

  test('CAS空振り側（後着）は taskMarkedDone:false を返し newStatus を上書きしないこと', async () => {
    // 先着が既に completed へ進めた状態を模擬
    dbWorkflowStatus.current = 'completed';

    const res = await runVerifyCommitPrCompletion(buildParams());

    expect(res.taskMarkedDone).toBe(false);
    expect(res.newStatus).toBe('verify_done'); // 呼び出し時の newStatus を維持
    expect(transitionCalls.length).toBe(0);
    expect(sideEffectsCalls.length).toBe(0);
  });

  test('conflict-resolution完了を並行2回起動しても conflict_resolution_completed 遷移が1回のみ記録されること', async () => {
    const params = () =>
      buildParams({
        isConflictResolutionTask: true,
        conflictTask: { title: '競合解消', githubPrId: 42 },
      });

    const [r1, r2] = await Promise.all([
      runVerifyCommitPrCompletion(params()),
      runVerifyCommitPrCompletion(params()),
    ]);

    const transitions = transitionCalls.filter((t) => t.cause === 'conflict_resolution_completed');
    expect(transitions.length).toBe(1);
    const done = [r1, r2].filter((r) => r.taskMarkedDone);
    expect(done.length).toBe(1);
  });

  test('conflict-resolution完了のCAS空振り側は遷移を記録せず taskMarkedDone:false を返すこと', async () => {
    dbWorkflowStatus.current = 'completed';

    const res = await runVerifyCommitPrCompletion(
      buildParams({
        isConflictResolutionTask: true,
        conflictTask: { title: '競合解消', githubPrId: 42 },
      }),
    );

    expect(res.taskMarkedDone).toBe(false);
    expect(transitionCalls.length).toBe(0);
  });
});

describe('runVerifyCommitPrCompletion — 競合解消タスクは PR の mergeable を確認してから完了する', () => {
  const conflictParams = () =>
    buildParams({
      isConflictResolutionTask: true,
      conflictTask: { title: 'PR #534 の競合を解消', githubPrId: 534 },
    });

  test('PR が DIRTY のままなら完了せず self-repair で差し戻す（#762 再起票の再発防止）', async () => {
    prVerdictFixture.current = { dirty: true, state: 'DIRTY' };
    const res = await runVerifyCommitPrCompletion(conflictParams());
    expect(prVerdictCalls).toEqual([{ taskId: 594, prNumber: 534 }]);
    expect(res.taskMarkedDone).toBe(false);
    expect(res.newStatus).toBe('plan_approved');
    expect(repairCalls.length).toBe(1);
    expect(repairCalls[0]?.reason).toContain('#534');
    expect(transitionCalls.some((t) => t.cause === 'conflict_resolution_completed')).toBe(false);
    expect(updateManyCalls.length).toBe(0);
  });

  test('DIRTY かつ修復予算を使い切っていればブロックし conflict_pr_still_dirty を記録', async () => {
    prVerdictFixture.current = { dirty: true, state: 'DIRTY' };
    repairFixture.current = { bounced: false };
    const res = await runVerifyCommitPrCompletion(conflictParams());
    expect(res.taskMarkedDone).toBe(false);
    expect(mockPrisma.task.update).toHaveBeenCalledTimes(1);
    expect(transitionCalls.map((t) => t.cause)).toEqual(['conflict_pr_still_dirty']);
    const row = transitionCalls[0] as unknown as { metadata: string };
    expect(JSON.parse(row.metadata)).toMatchObject({ taskStatusTo: 'blocked', prNumber: 534 });
    expect(JSON.parse(row.metadata).reason).toContain('#534');
  });

  test.each([
    'verify_repair_non_repairable',
    'verify_repair_non_convergence',
    'verify_repair_lifetime_exceeded',
    'verify_invariant_no_convergence',
  ])('打ち切り %s の行を補完し、行を追加しない', async (cause) => {
    prVerdictFixture.current = { dirty: true, state: 'DIRTY' };
    repairFixture.current = { bounced: false, cutoffRecorded: true };
    mockTransitionUpdate.mockClear();
    mockTransitionFindFirst.mockResolvedValue({
      id: 1,
      cause,
      metadata: '{}',
      createdAt: new Date(),
    });
    await runVerifyCommitPrCompletion(conflictParams());
    expect(transitionCalls).toHaveLength(0);
    expect(mockTransitionUpdate).toHaveBeenCalledTimes(1);
    const completed = mockTransitionUpdate.mock.calls[0][0] as { data: { metadata: string } };
    expect(JSON.parse(completed.data.metadata).taskStatusTo).toBe('blocked');
    mockTransitionFindFirst.mockResolvedValue(null);
  });

  test('DIRTY でも verdict が stale なら何もしない（先に進んだワークフローを壊さない）', async () => {
    prVerdictFixture.current = { dirty: true, state: 'DIRTY' };
    repairFixture.current = { bounced: false, stale: true };
    const res = await runVerifyCommitPrCompletion(conflictParams());
    expect(res.taskMarkedDone).toBe(false);
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
    expect(transitionCalls.length).toBe(0);
  });

  test('PR が CLEAN なら従来どおり conflict_resolution_completed で完了', async () => {
    const res = await runVerifyCommitPrCompletion(conflictParams());
    expect(prVerdictCalls.length).toBe(1);
    expect(res.taskMarkedDone).toBe(true);
    expect(transitionCalls.map((t) => t.cause)).toEqual(['conflict_resolution_completed']);
  });

  test('missing PR number holds conflict completion without a lookup', async () => {
    const res = await runVerifyCommitPrCompletion(
      buildParams({
        isConflictResolutionTask: true,
        conflictTask: { title: '競合解消', githubPrId: null },
      }),
    );
    expect(prVerdictCalls.length).toBe(0);
    expect(res.taskMarkedDone).toBe(false);
    expect(transitionCalls).toHaveLength(0);
  });
});

describe('runVerifyCommitPrCompletion — 競合解消タスクの必須マージゲート (task 895)', () => {
  /** Non-DIRTY conflict-resolution completion input. / 非DIRTYの競合解消完了入力 */
  const conflictParams = () =>
    buildParams({
      isConflictResolutionTask: true,
      conflictTask: { title: '競合解消', githubPrId: 42 },
    });

  test('autoMergePR要求時はPRが非DIRTYでも完了させず verify_done で保留する', async () => {
    awaitingRequiredMerge.current = true;

    const res = await runVerifyCommitPrCompletion(conflictParams());

    expect(res.taskMarkedDone).toBe(false);
    expect(res.newStatus).toBe('verify_done');
    expect(mockHoldForRequiredMerge).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 594, source: 'verify-commit-pr:conflict-resolution' }),
    );
    expect(transitionCalls.filter((t) => t.cause === 'conflict_resolution_completed').length).toBe(
      0,
    );
    expect(updateManyCalls.length).toBe(0);
  });

  test('autoMergePR未要求なら従来どおり非DIRTYで完了する', async () => {
    awaitingRequiredMerge.current = false;

    const res = await runVerifyCommitPrCompletion(conflictParams());

    expect(res.taskMarkedDone).toBe(true);
    expect(mockHoldForRequiredMerge).not.toHaveBeenCalled();
    expect(transitionCalls.filter((t) => t.cause === 'conflict_resolution_completed').length).toBe(
      1,
    );
  });
});

test('unknown conflict PR evidence cannot complete a task', async () => {
  for (const state of [null, 'UNKNOWN']) {
    prVerdictFixture.current = { dirty: false, state };
    const result = await runVerifyCommitPrCompletion(
      buildParams({
        isConflictResolutionTask: true,
        conflictTask: { title: 'Resolve conflict', githubPrId: 534 },
      }),
    );
    expect(result.taskMarkedDone).toBe(false);
    expect(transitionCalls).toHaveLength(0);
  }
});
