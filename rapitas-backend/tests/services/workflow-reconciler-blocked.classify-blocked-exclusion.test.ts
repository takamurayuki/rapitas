/**
 * classifyBlockedExclusion tests: boundary values and the task 705 timeline scenario.
 */
import { describe, test, expect } from 'bun:test';
import {
  classifyBlockedExclusion,
  MAX_ORPHAN_REQUEUE_AGE_MS,
  MAX_PR_RECOVERY_ATTEMPTS,
  DEFAULT_VERIFY_REPAIR_LIMIT,
} from '../../services/workflow/blocked-task-policy';

describe('classifyBlockedExclusion（境界値）', () => {
  const base = {
    workflowStatus: 'draft',
    ageMs: 1000,
    repairs: 0,
    verifyRepairLimit: 3,
    attempts: 0,
  };

  test('既定は retryable', () => {
    expect(classifyBlockedExclusion(base)).toBe('retryable');
  });

  test('awaiting_question が他のどの条件よりも優先される', () => {
    expect(
      classifyBlockedExclusion({
        ...base,
        workflowStatus: 'awaiting_question',
        ageMs: MAX_ORPHAN_REQUEUE_AGE_MS + 1,
        repairs: 99,
        attempts: 99,
      }),
    ).toBe('awaiting_question');
  });

  test('年齢境界: ちょうど上限は retryable、超過で abandoned_old', () => {
    expect(classifyBlockedExclusion({ ...base, ageMs: MAX_ORPHAN_REQUEUE_AGE_MS })).toBe(
      'retryable',
    );
    expect(classifyBlockedExclusion({ ...base, ageMs: MAX_ORPHAN_REQUEUE_AGE_MS + 1 })).toBe(
      'abandoned_old',
    );
  });

  test('修復予算境界: repairs >= limit で verify_repair_exhausted', () => {
    expect(classifyBlockedExclusion({ ...base, repairs: 2 })).toBe('retryable');
    expect(classifyBlockedExclusion({ ...base, repairs: 3 })).toBe('verify_repair_exhausted');
  });

  test('再試行上限境界: attempts >= 2 で retry_cap_exhausted', () => {
    expect(classifyBlockedExclusion({ ...base, attempts: 1 })).toBe('retryable');
    expect(classifyBlockedExclusion({ ...base, attempts: 2 })).toBe('retry_cap_exhausted');
  });

  test('task 713: PR作成再試行上限境界: prNotCreatedCount >= MAX_PR_RECOVERY_ATTEMPTS で pr_recovery_exhausted', () => {
    expect(
      classifyBlockedExclusion({ ...base, prNotCreatedCount: MAX_PR_RECOVERY_ATTEMPTS - 1 }),
    ).toBe('retryable');
    expect(classifyBlockedExclusion({ ...base, prNotCreatedCount: MAX_PR_RECOVERY_ATTEMPTS })).toBe(
      'pr_recovery_exhausted',
    );
  });

  test('task 713: prNotCreatedCount 未指定(undefined)は retryable 側に倒れる(後方互換)', () => {
    expect(classifyBlockedExclusion(base)).toBe('retryable');
  });

  test('task 713: pr_recovery_exhausted は retry_cap_exhausted より先に判定される(より具体的な失敗パターンを優先)', () => {
    expect(
      classifyBlockedExclusion({
        ...base,
        attempts: 2, // retry_cap_exhausted の条件も同時に満たす
        prNotCreatedCount: MAX_PR_RECOVERY_ATTEMPTS,
      }),
    ).toBe('pr_recovery_exhausted');
  });

  test('task 619: nonConverged は awaiting_question 以外のどの条件よりも優先される', () => {
    expect(classifyBlockedExclusion({ ...base, nonConverged: true })).toBe('verify_no_convergence');
    expect(
      classifyBlockedExclusion({
        ...base,
        nonConverged: true,
        ageMs: MAX_ORPHAN_REQUEUE_AGE_MS + 1,
        repairs: 99,
        attempts: 99,
      }),
    ).toBe('verify_no_convergence');
    // 人間の回答待ちは常に最優先（質問を破壊しない）
    expect(
      classifyBlockedExclusion({
        ...base,
        nonConverged: true,
        workflowStatus: 'awaiting_question',
      }),
    ).toBe('awaiting_question');
  });
});

// task 705: タスク#684の反復タイムラインを模した統合シナリオ。修正前は CLI 経路が
// attemptVerifyRepair を一度も呼ばなかったため、修復予算(repairs)を1回しか消費
// しないまま blocked_auto_retry(attempts) を2回消費し、classifyBlockedExclusion
// は retry_cap_exhausted で（本来より遅れて）エスカレーションしていた。修正後は
// HTTP/CLI いずれの経路でも検証失敗のたびに修復予算が正しく消費されるため、
// attempts=0（盲目再試行を一度も消費しない）のまま予算(repairs)が枯渇し、
// verify_repair_exhausted へ直接到達する。
describe('classifyBlockedExclusion（task 705: タスク#684タイムラインの統合シナリオ）', () => {
  test('HTTP/CLI 両経路で修復予算が正しく消費された結果、blocked_auto_retry を消費せず verify_repair_exhausted に到達すること', () => {
    // タスク#684実測: verify_repair 1回(HTTP, 08:47) + verify_validation_failed 3回
    // (修正後はいずれも CLI 経路で attemptVerifyRepair 経由の予算消費に変わる) =
    // repairs が DEFAULT_VERIFY_REPAIR_LIMIT(2) に到達。blocked_auto_retry は
    // 一度も発生しない（attempts=0）。
    const classification = classifyBlockedExclusion({
      workflowStatus: 'in_progress',
      ageMs: 20 * 60 * 1000,
      repairs: DEFAULT_VERIFY_REPAIR_LIMIT,
      verifyRepairLimit: DEFAULT_VERIFY_REPAIR_LIMIT,
      attempts: 0,
    });

    expect(classification).toBe('verify_repair_exhausted');
  });

  test('比較対象（修正前の実測挙動）: 予算が1回しか消費されず attempts が上限に達すると retry_cap_exhausted になること', () => {
    // 修正前のタスク#684実測: repairs=1（HTTP経路の1回のみ）のまま
    // blocked_auto_retry が2回（attempts=2, MAX_BLOCKED_RETRY）発生していた。
    const classification = classifyBlockedExclusion({
      workflowStatus: 'in_progress',
      ageMs: 20 * 60 * 1000,
      repairs: 1,
      verifyRepairLimit: DEFAULT_VERIFY_REPAIR_LIMIT,
      attempts: 2,
    });

    expect(classification).toBe('retry_cap_exhausted');
  });
});
