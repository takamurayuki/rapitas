/**
 * verify-post-save-pipeline テスト
 *
 * runVerifyPostSaveAutomation が registerVerifyCompletion に渡す Promise が、
 * 完了ゲート（runVerifyCompletionGate）→ 陪審審査（runAdversarialDiffReview）
 * → commit/PR（runVerifyCommitPrCompletion）の全区間をカバーし、かつ各段階の
 * early-return 分岐すべてで最終的に登録が解除されることを固定する回帰テスト。
 *
 * task 660: 旧実装は commit/PR 段階（verify-commit-pr.ts）だけを登録していた。
 * タスク658は verify_done 書き込み後、完了ゲート＋LLM陪審の実行中（未登録区間）
 * に60秒の基本猶予が切れて blocked と誤判定され、その3.5分後に PR #458 が
 * 作成された。ここでは REAL の verify-completion-inflight レジストリを使い、
 * 各段階が未解決の間 hasVerifyCompletionInFlight が true を維持することを
 * 直接検証する。
 *
 * task 1687: 保存直後は in_progress（審査中）で、陪審が止めなかったときだけ
 * advanceReviewedVerify で verify_done へ進めてから commit/PR に入る。替え玉は
 * verify-post-save-pipeline.fixture.ts（行数制限で分割）。
 */
import { describe, expect, test, beforeEach } from 'bun:test';
import {
  ADVANCED,
  GATE_OPEN,
  advanceMock,
  commitPrMock,
  gateMock,
  hasVerifyCompletionInFlight,
  live,
  params,
  recordTransitionMock,
  reliefMock,
  resetPipelineDoubles,
  resolution,
  reviewMock,
  runVerifyPostSaveAutomation,
  stages,
  tick,
} from './verify-post-save-pipeline.fixture';

describe('runVerifyPostSaveAutomation — in-flight は完了ゲート〜commit/PR の全区間をカバーする', () => {
  beforeEach(resetPipelineDoubles);

  test('検証役の実モデル未報告で先送りされたら、陪審は走らせ commit/PR は止める', async () => {
    const running = runVerifyPostSaveAutomation(params(701));
    stages.gate.resolve({ ...GATE_OPEN, completionDeferred: true });
    await tick();
    expect(reviewMock).toHaveBeenCalledWith(expect.objectContaining({ verifyGateBlocked: false }));
    stages.review.resolve({
      newStatus: 'verify_done',
      verifyGateBlocked: false,
      staleVerifyRequest: false,
    });
    await tick();
    expect(commitPrMock).toHaveBeenCalledWith(
      expect.objectContaining({ verifyGateBlocked: true, newStatus: 'in_progress' }),
    );
    // A deferral is not a pass (task 1687): the task never reaches verify_done here.
    expect(advanceMock).not.toHaveBeenCalled();
    stages.commitPr.resolve({
      newStatus: 'in_progress',
      taskMarkedDone: false,
      autoCommitPRResult: {},
    });
    expect((await running).reviewOutcome).toBe('deferred');
  });

  test('(d) 正常完了: 完了ゲート実行中から commit/PR 解決まで in-flight を維持し、解決後に解除される', async () => {
    const taskId = 658;
    const run = runVerifyPostSaveAutomation(params(taskId));

    // Registered synchronously, before the gate has even resolved — this is
    // the window in which task 658 was wrongly judged stuck.
    expect(hasVerifyCompletionInFlight(taskId)).toBe(true);
    await tick();
    expect(gateMock).toHaveBeenCalledTimes(1);
    expect(reviewMock).not.toHaveBeenCalled();

    stages.gate.resolve(GATE_OPEN);
    await tick();
    expect(hasVerifyCompletionInFlight(taskId)).toBe(true);
    expect(reviewMock).toHaveBeenCalledTimes(1);
    expect(commitPrMock).not.toHaveBeenCalled();

    stages.review.resolve({
      newStatus: 'verify_done',
      verifyGateBlocked: false,
      staleVerifyRequest: false,
    });
    await tick();
    expect(hasVerifyCompletionInFlight(taskId)).toBe(true);
    // Task 1687: advance in_progress → verify_done first; commit/PR gets the new receipt.
    expect(advanceMock).toHaveBeenCalledTimes(1);
    expect(advanceMock.mock.calls[0][1]).toMatchObject({
      taskId,
      evaluatedUpdatedAt: new Date(1_000),
    });
    expect(commitPrMock).toHaveBeenCalledTimes(1);
    expect(commitPrMock.mock.calls[0][0]).toMatchObject({
      completionReceipt: ADVANCED,
      taskId,
      newStatus: 'verify_done',
      verifyGateBlocked: false,
      staleVerifyRequest: false,
      isConflictResolutionTask: false,
      conflictTask: GATE_OPEN.conflictTask,
      preferredBaseBranchForVerify: 'develop',
    });

    stages.commitPr.resolve({
      newStatus: 'completed',
      taskMarkedDone: true,
      autoCommitPRResult: {},
    });
    const result = await run;
    await tick();

    expect(result).toEqual({
      newStatus: 'completed',
      taskMarkedDone: true,
      autoCommitPRResult: {},
      reviewOutcome: 'passed',
    });
    expect(hasVerifyCompletionInFlight(taskId)).toBe(false);
  });

  test('(a) 完了ゲート blocked: 後段は通常どおり呼ばれ、解決後に in-flight が解除される', async () => {
    const taskId = 601;
    const run = runVerifyPostSaveAutomation(params(taskId));
    expect(hasVerifyCompletionInFlight(taskId)).toBe(true);

    stages.gate.resolve({ ...GATE_OPEN, verifyGateBlocked: true });
    await tick();
    expect(hasVerifyCompletionInFlight(taskId)).toBe(true);
    expect(reviewMock.mock.calls[0][0]).toMatchObject({ verifyGateBlocked: true });

    // The downstream stages short-circuit on verifyGateBlocked (unchanged logic).
    stages.review.resolve({
      newStatus: 'verify_done',
      verifyGateBlocked: true,
      staleVerifyRequest: false,
    });
    await tick();
    stages.commitPr.resolve({
      newStatus: 'verify_done',
      taskMarkedDone: false,
      autoCommitPRResult: {},
    });
    const result = await run;
    await tick();

    expect(result.taskMarkedDone).toBe(false);
    expect(commitPrMock.mock.calls[0][0]).toMatchObject({
      verifyGateBlocked: true,
      newStatus: 'in_progress',
    });
    expect(advanceMock).not.toHaveBeenCalled();
    expect(hasVerifyCompletionInFlight(taskId)).toBe(false);
  });

  test('前進の CAS に負けたら in_progress のまま止め、記録して commit/PR しない（task 1687）', async () => {
    const taskId = 607;
    advanceMock.mockImplementation(async () => {
      throw new Error('Reviewed verify transition held: stale_task');
    });
    const run = runVerifyPostSaveAutomation(params(taskId));
    stages.gate.resolve(GATE_OPEN);
    await tick();
    stages.review.resolve({
      newStatus: 'verify_done',
      verifyGateBlocked: false,
      staleVerifyRequest: false,
    });
    await tick();
    expect(commitPrMock.mock.calls[0][0]).toMatchObject({
      newStatus: 'in_progress',
      verifyGateBlocked: true,
    });
    stages.commitPr.resolve({
      newStatus: 'in_progress',
      taskMarkedDone: false,
      autoCommitPRResult: {},
    });
    expect((await run).reviewOutcome).toBe('advance_failed');
    expect(recordTransitionMock.mock.calls.map((c) => c[0].cause)).toEqual([
      'verify_review_advance_failed',
    ]);
  });

  test('保留（陪審 hold）は held として返し、verify_done へ進めない（task 1687）', async () => {
    const run = runVerifyPostSaveAutomation(params(608));
    stages.gate.resolve(GATE_OPEN);
    await tick();
    live.task = { status: 'in-progress', haltReason: 'awaiting_review_decision' };
    stages.review.resolve({
      newStatus: 'verify_done',
      verifyGateBlocked: true,
      staleVerifyRequest: false,
    });
    await tick();
    stages.commitPr.resolve({
      newStatus: 'in_progress',
      taskMarkedDone: false,
      autoCommitPRResult: {},
    });
    expect((await run).reviewOutcome).toBe('held');
    expect(advanceMock).not.toHaveBeenCalled();
  });

  test('(b) 陪審 FAIL → self-repair バウンス: in_progress へ戻った後も in-flight が解除される', async () => {
    const taskId = 602;
    const run = runVerifyPostSaveAutomation(params(taskId));

    stages.gate.resolve(GATE_OPEN);
    await tick();
    // While the jury deliberates (the 120s-per-juror stage) the task is live work.
    expect(hasVerifyCompletionInFlight(taskId)).toBe(true);

    stages.review.resolve({
      newStatus: 'in_progress',
      verifyGateBlocked: false,
      staleVerifyRequest: false,
    });
    await tick();
    expect(commitPrMock.mock.calls[0][0]).toMatchObject({ newStatus: 'in_progress' });
    stages.commitPr.resolve({
      newStatus: 'in_progress',
      taskMarkedDone: false,
      autoCommitPRResult: {},
    });
    const result = await run;
    await tick();

    expect(result.newStatus).toBe('in_progress');
    expect(result.reviewOutcome).toBe('failed');
    expect(advanceMock).not.toHaveBeenCalled();
    expect(hasVerifyCompletionInFlight(taskId)).toBe(false);
  });

  test('(c) 陪審 FAIL → history-contamination recovery 失敗で blocked: in-flight が解除される', async () => {
    const taskId = 603;
    const run = runVerifyPostSaveAutomation(params(taskId));

    stages.gate.resolve(GATE_OPEN);
    await tick();
    stages.review.resolve({
      newStatus: 'verify_done',
      verifyGateBlocked: true,
      staleVerifyRequest: false,
    });
    await tick();
    expect(hasVerifyCompletionInFlight(taskId)).toBe(true);
    stages.commitPr.resolve({
      newStatus: 'verify_done',
      taskMarkedDone: false,
      autoCommitPRResult: {},
    });
    const result = await run;
    await tick();

    expect(result.taskMarkedDone).toBe(false);
    expect(hasVerifyCompletionInFlight(taskId)).toBe(false);
  });

  test('段階が例外を投げても in-flight 登録が解除され、例外は呼び出し元へ伝播する', async () => {
    const taskId = 604;
    const run = runVerifyPostSaveAutomation(params(taskId));
    expect(hasVerifyCompletionInFlight(taskId)).toBe(true);

    await tick(); // the gate must be awaiting its stage before the stage rejects
    stages.gate.reject(new Error('gate threw'));
    await expect(run).rejects.toThrow('gate threw');
    await tick();

    expect(hasVerifyCompletionInFlight(taskId)).toBe(false);
    expect(reviewMock).not.toHaveBeenCalled();
    // Task 1687: the abort is recorded so a task left in_progress is explainable.
    expect(recordTransitionMock.mock.calls.map((c) => c[0].cause)).toEqual([
      'verify_review_aborted',
    ]);
  });

  test('差分審査中の override では書かない: 審査前に読んだ解消記録を両方の照会へ渡す（task 1845）', async () => {
    resolution.resolvedId = 3;
    const run = runVerifyPostSaveAutomation(params(609));
    await tick();
    stages.gate.resolve(GATE_OPEN);
    await tick();
    resolution.resolvedId = 8; // a person overrides while the jury deliberates
    stages.review.resolve({
      newStatus: 'verify_done',
      verifyGateBlocked: false,
      staleVerifyRequest: false,
    });
    await tick();
    stages.commitPr.resolve({
      newStatus: 'completed',
      taskMarkedDone: true,
      autoCommitPRResult: {},
    });
    await run;
    const atStart = { baseline: { readable: true, resolvedId: 3, action: null } };
    expect(gateMock.mock.calls[0][0]).toMatchObject(atStart);
    expect(reliefMock.mock.calls[0][0]).toMatchObject(atStart);
  });

  test('verify 以外の保存 / verify_done 以外の遷移では段階を呼ばず登録もしない', async () => {
    const research = await runVerifyPostSaveAutomation(params(605, 'research'));
    expect(research).toEqual({
      newStatus: 'verify_done',
      taskMarkedDone: false,
      autoCommitPRResult: {},
    });

    const notDone = await runVerifyPostSaveAutomation({
      ...params(606),
      newStatus: 'in_progress',
    });
    expect(notDone).toEqual({
      newStatus: 'in_progress',
      taskMarkedDone: false,
      autoCommitPRResult: {},
    });

    expect(gateMock).not.toHaveBeenCalled();
    expect(hasVerifyCompletionInFlight(605)).toBe(false);
    expect(hasVerifyCompletionInFlight(606)).toBe(false);
  });
});
