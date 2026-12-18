/**
 * no-change-shortcut.withdraw.test
 *
 * Task 2023: every way the verifier can end without confirming takes the
 * shortcut back — no repair row, no retry spent, the server's plan archived.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addRun,
  causesOf,
  db,
  dispose,
  planRow,
  runner,
  saveFile,
  seedResearched,
  taskRow,
} from './no-change-shortcut.test-helpers';

/** What the mocked requirement reviewer answers. */
const review = { kind: 'mismatch' as 'mismatch' | 'no_mismatch' };
const { replanSnapshotDigest } = await import('../requirement-replan-evidence');
mock.module('../requirement-replan-review', () => ({
  reviewRequirementReplan: async (snapshot: Parameters<typeof replanSnapshotDigest>[0]) => ({
    verdict: { kind: review.kind, reason: 'r' },
    snapshotDigest: replanSnapshotDigest(snapshot),
    durationMs: 1,
    tokensUsed: 1,
    modelName: null,
  }),
}));

const { runPreflight } = await import('../workflow-orchestrator-preflight');
const { resolveHardFailVerify } = await import('../verify-hard-fail-repair');
const { handleVerifyGateBlocked } =
  await import('../../../routes/workflow/handlers/file-save/verify-commit-pr-gate-blocked');
const { runVerifySaveGate } =
  await import('../../../routes/workflow/handlers/file-save/status-transition-verify-gate');
const { runLateFailTransition } =
  await import('../../../routes/workflow/handlers/file-save/late-fail/transition');
const { applyFailVerdict } =
  await import('../../../routes/workflow/handlers/file-save/verify-adversarial-review-fail');
const { applyFallbackFail } = await import('../verify-fallback-jury-fail');
const { applyVerifyRoundsAnswer } = await import('../verify-rounds-answer');
const { resolveReviewHold } = await import('../review-hold-resolve');
const { holdForHumanReview } = await import('../review-hold');
const { writeBlockedTaskWithReason } = await import('../blocked-task-write');
const { holdForVerifyInfrastructure } = await import('../verify-infrastructure-hold-write');
const { blockVerifyWithoutChanges } = await import('../workflow-cli-executor-no-change-block');
const { blockReviewedEmptyDiff } = await import('../reviewed-empty-diff');
const { resolveVerifyPhaseStatus } = await import('../workflow-cli-executor-verify-gate');
const { requirementReplannedSince } = await import('../requirement-replan-guard');
const { finishWithdraw, withdrawShortcutInTx } = await import('./withdraw');
const { REVIEW_HOLD_HALT_REASON } = await import('../review-hold-state');

afterAll(dispose);

type Guarded = Parameters<typeof requirementReplannedSince>[0];
const client = db as unknown as Guarded;
const REJECTED = '# 検証レポート\n\n## 検証結果サマリ\n❌ 検証失敗\n';
const FAIL_REASON = '検証が認めませんでした';

/** A task inside the shortcut: preflight entered it and the verifier has run. */
async function inShortcut(options: { verifierRan?: boolean; mode?: string } = {}) {
  const seeded = await seedResearched({ mode: options.mode });
  const preflight = await runPreflight(seeded.taskId);
  expect(preflight.done ? null : preflight.currentStatus).toBe('in_progress');
  const executionId =
    options.verifierRan === false
      ? null
      : await addRun(seeded.taskId, 'workflow-verifier', { worktreePath: seeded.worktree });
  await saveFile(seeded.taskId, 'verify', REJECTED);
  return { ...seeded, executionId };
}

/** The next phase is the planner, nothing counts as a bounce, the server's plan is gone. */
async function expectPlannerNext(taskId: number, implementFirst = false) {
  const preflight = await runPreflight(taskId);
  expect(preflight.done ? null : preflight.transition.role).toBe(
    implementFirst ? 'implementer' : 'planner',
  );
  const causes = await causesOf(taskId);
  expect(causes).toContain('no_change_shortcut_withdrawn');
  expect(causes.filter((c) => c === 'verify_repair')).toEqual([]);
  expect(causes.filter((c) => c === 'requirement_evidence_replan')).toEqual([]);
  expect((await planRow(taskId))?.content ?? '').not.toContain('サーバーが作成');
  const task = await taskRow(taskId);
  expect(task.status).not.toBe('blocked');
}

const session = { id: 1 };
const transition = { role: 'verifier', outputFile: 'verify', nextStatus: 'verify_done' } as const;

describe('差し戻しの全呼び出し元で取り下げて計画役', () => {
  test('CLI の hard fail', async () => {
    const { taskId } = await inShortcut();
    await resolveHardFailVerify({
      taskId,
      transition,
      session,
      currentWfStatus: 'in_progress',
      fileContent: REJECTED,
      validation: { ok: false, severity: 90, summary: FAIL_REASON },
    } as never);
    await expectPlannerNext(taskId);
    expect(runner.started).toBeGreaterThan(0);
  });

  test('HTTP の verify 保存', async () => {
    review.kind = 'no_mismatch';
    const { taskId } = await inShortcut();
    await runVerifySaveGate({ taskId, currentStatus: 'in_progress', savedContent: REJECTED });
    await expectPlannerNext(taskId);
  }, 30_000);

  test('公開前の検査', async () => {
    const { taskId } = await inShortcut();
    await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'verify_done' } });
    await handleVerifyGateBlocked({
      taskId,
      gateReason: FAIL_REASON,
      gateRecoveryBlocked: null,
      savedContent: REJECTED,
    });
    await expectPlannerNext(taskId);
  });

  test('代替の審査', async () => {
    const { taskId } = await inShortcut();
    await applyFallbackFail({
      taskId,
      currentWfStatus: 'in_progress',
      verifyContent: REJECTED,
      actor: 'verifier',
      sessionId: 1,
      review: { severity: 90, reasons: [FAIL_REASON], findings: [] } as never,
      complete: async () => {},
      seen: (() => null) as never,
    });
    await expectPlannerNext(taskId);
  });

  test('差分審査', async () => {
    const { taskId } = await inShortcut();
    await applyFailVerdict({
      params: { taskId, savedContent: REJECTED, preferredBaseBranchForVerify: 'develop' } as never,
      review: { severity: 90, reasons: [FAIL_REASON], findings: [] } as never,
      reviewSession: null,
      canApply: async () => true,
      state: { newStatus: 'in_progress', verifyGateBlocked: false, staleVerifyRequest: false },
    });
    await expectPlannerNext(taskId);
  });

  test('遅れて届いた不合格', async () => {
    const { taskId } = await inShortcut();
    await db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'in_progress',
        toStatus: 'in_progress',
        actor: 'system',
        cause: 'late_fail_verify_admitted',
      },
    });
    await runLateFailTransition(taskId, REJECTED);
    await expectPlannerNext(taskId);
  });

  test('多周回の質問への回答', async () => {
    const { taskId } = await inShortcut();
    const applied = await applyVerifyRoundsAnswer({
      taskId,
      choice: 'continue',
      previousStatus: 'in_progress',
      held: { currentStatus: 'in_progress', reason: FAIL_REASON, verifyContent: REJECTED },
      actor: 'user',
      extraMetadata: {},
    });
    await applied.afterLock?.();
    await expectPlannerNext(taskId);
  });

  test('審査の保留の受け入れ', async () => {
    const { taskId } = await inShortcut();
    await holdForHumanReview({
      taskId,
      fromStatus: 'in_progress',
      reason: 'ineligible_verifier',
      detail: FAIL_REASON,
      findings: [],
      source: 'test',
    });
    await resolveReviewHold({
      taskId,
      action: 'accept',
      resolvedBy: 'user',
      publisher: {} as never,
    });
    await expectPlannerNext(taskId);
  });

  test('呼び出し元は差し戻しを直接呼ばない', () => {
    const root = join(import.meta.dir, '..', '..', '..');
    const callers = [
      'routes/workflow/handlers/file-save/late-fail/transition.ts',
      'routes/workflow/handlers/file-save/status-transition-verify-gate.ts',
      'routes/workflow/handlers/file-save/verify-adversarial-review-fail.ts',
      'routes/workflow/handlers/file-save/verify-commit-pr-gate-blocked.ts',
      'routes/workflow/handlers/file-save/verify-commit-pr.ts',
      'services/workflow/review-hold-resolve.ts',
      'services/workflow/verify-fallback-jury-fail.ts',
      'services/workflow/verify-hard-fail-repair.ts',
      'services/workflow/verify-rounds-answer.ts',
    ];
    for (const file of callers) {
      const source = readFileSync(join(root, file), 'utf8');
      expect({ file, direct: /attemptVerifyRepair\(/.test(source) }).toEqual({
        file,
        direct: false,
      });
      expect(source).toContain('attemptVerifyRepairOrWithdraw(');
    }
  });

  test('軽量モードの取り下げは実装役', async () => {
    const { taskId } = await inShortcut({ mode: 'lightweight' });
    await resolveHardFailVerify({
      taskId,
      transition,
      session,
      currentWfStatus: 'in_progress',
      fileContent: REJECTED,
      validation: { ok: false, severity: 90, summary: FAIL_REASON },
    } as never);
    await expectPlannerNext(taskId, true);
  });

  test('取り下げた実行の段階の出力は捨てる', async () => {
    const before = new Date(Date.now() - 1000);
    const { taskId } = await inShortcut();
    await db.$transaction((tx) => withdrawShortcutInTx(tx as never, { taskId, trigger: 't' }));
    expect(await requirementReplannedSince(client, taskId, before)).toBe(true);
  });
});

describe('停止と不一致', () => {
  test('基盤の保留は停止せず取り下げる', async () => {
    const { taskId } = await inShortcut();
    await holdForVerifyInfrastructure({
      taskId,
      expectedWorkflowStatus: 'in_progress',
      summary: '検証できません',
      checks: ['test'],
      actor: 'verifier',
      source: 'test',
    });
    await expectPlannerNext(taskId);
  });

  test('根拠なしの変更0件は停止せず取り下げる', async () => {
    const { taskId } = await inShortcut();
    await blockVerifyWithoutChanges({
      taskId,
      currentWfStatus: 'in_progress',
      actor: 'verifier',
      sessionId: 1,
      reason: FAIL_REASON,
    });
    await expectPlannerNext(taskId);
  });

  test('根拠なしの空差分は停止せず取り下げる', async () => {
    const { taskId, executionId } = await inShortcut();
    const task = await taskRow(taskId);
    await blockReviewedEmptyDiff(
      client,
      { taskId, executionId, evaluatedUpdatedAt: task.updatedAt } as never,
      FAIL_REASON,
      'in_progress',
    );
    // Archived by the call itself, not left for the next preflight to redo.
    expect(await planRow(taskId)).toBeNull();
    await expectPlannerNext(taskId);
    const versions = await db.workflowFileVersion.findMany({ where: { taskId } });
    expect(versions.map((v) => v.fileType)).toContain('verify');
  });

  test('人の手動停止は取り下げに変えない', async () => {
    const { taskId } = await inShortcut();
    await writeBlockedTaskWithReason(db as never, {
      taskId,
      cause: 'manual_block',
      reason: '人が止めた',
      actor: 'user',
      source: 'test',
    });
    expect((await taskRow(taskId)).status).toBe('blocked');
    expect(await causesOf(taskId)).not.toContain('no_change_shortcut_withdrawn');
  });

  test('要件の不一致は取り下げてreplanを記録しない', async () => {
    review.kind = 'mismatch';
    const { taskId } = await inShortcut();
    const status = await resolveVerifyPhaseStatus({
      taskId,
      transition,
      session,
      currentWfStatus: 'in_progress',
      fileContent: REJECTED,
      validation: { ok: true, severity: 0, summary: '' },
      resolvedWorktreePath: null,
    } as never);
    expect(status).toBe('research_done');
    await expectPlannerNext(taskId);
  }, 30_000);

  test('完了と同時の取り下げは完了が勝つ', async () => {
    const { taskId } = await inShortcut();
    await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'completed' } });
    const done = await db.$transaction((tx) =>
      withdrawShortcutInTx(tx as never, { taskId, trigger: 't' }),
    );
    expect(done).toBe(false);
    expect((await taskRow(taskId)).workflowStatus).toBe('completed');
  });
});

describe('受け皿', () => {
  test('手動停止後の再実行は計画役', async () => {
    const { taskId } = await inShortcut();
    await db.task.update({ where: { id: taskId }, data: { status: 'todo' } });
    await expectPlannerNext(taskId);
    expect((await taskRow(taskId)).status).toBe('in-progress');
  });

  test('再起動後のrunning行は終わった実行として扱う', async () => {
    const { taskId, worktree } = await inShortcut({ verifierRan: false });
    await addRun(taskId, 'workflow-verifier', { worktreePath: worktree, status: 'running' });
    await expectPlannerNext(taskId);
  });

  test('plan_approvedに戻された近道は取り下げて計画役', async () => {
    const { taskId } = await inShortcut();
    await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'plan_approved' } });
    await expectPlannerNext(taskId);
  });

  test('起動前なら残して検証役、差分が出たら取り下げる', async () => {
    const { taskId, worktree } = await inShortcut({ verifierRan: false });
    // A difference can only be attributed to a run that could write.
    await addRun(taskId, 'workflow-implementer', { worktreePath: worktree });
    const resumed = await runPreflight(taskId);
    expect(resumed.done ? null : resumed.transition.role).toBe('verifier');
    await Bun.write(join(worktree!, 'late.txt'), 'x\n');
    await expectPlannerNext(taskId);
  });

  test('回答前は取り下げず回答後に計画役', async () => {
    const { taskId } = await inShortcut();
    await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'awaiting_question' } });
    await runPreflight(taskId);
    expect(await causesOf(taskId)).not.toContain('no_change_shortcut_withdrawn');
    await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'in_progress' } });
    await expectPlannerNext(taskId);
  });

  test('審査の保留中のpreflightでは取り下げない', async () => {
    const { taskId } = await inShortcut();
    await db.task.update({
      where: { id: taskId },
      data: { haltReason: REVIEW_HOLD_HALT_REASON },
    });
    await runPreflight(taskId);
    expect(await causesOf(taskId)).not.toContain('no_change_shortcut_withdrawn');
  });

  test('格の延期中は取り下げない', async () => {
    const { taskId } = await inShortcut();
    for (const cause of ['verifier_eligibility_deferred', 'verify_passed_awaiting_ci']) {
      await db.workflowTransition.create({
        data: { taskId, toStatus: 'in_progress', actor: 'system', cause },
      });
      await runPreflight(taskId);
      expect(await causesOf(taskId)).not.toContain('no_change_shortcut_withdrawn');
    }
  });

  test('取り下げ後の同じ調査は計画役', async () => {
    const { taskId } = await inShortcut();
    await expectPlannerNext(taskId);
    await expectPlannerNext(taskId);
    const causes = await causesOf(taskId);
    expect(causes.filter((c) => c === 'no_change_shortcut_started')).toHaveLength(1);
  });

  test('InTxの取り下げ後に退避前で落ちても次のpreflightが退避する', async () => {
    const { taskId } = await inShortcut();
    await db.$transaction((tx) => withdrawShortcutInTx(tx as never, { taskId, trigger: 't' }));
    expect((await planRow(taskId))?.content).toContain('サーバーが作成');
    await expectPlannerNext(taskId);
  });

  test('計画役が書いた新しいplanは退避しない', async () => {
    const { taskId } = await inShortcut();
    await db.$transaction((tx) => withdrawShortcutInTx(tx as never, { taskId, trigger: 't' }));
    await saveFile(taskId, 'plan', '# 新しい計画');
    await finishWithdraw(taskId, { resume: false });
    expect((await planRow(taskId))?.content).toBe('# 新しい計画');
  });
});
