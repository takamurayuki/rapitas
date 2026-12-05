/**
 * queue-skip-policy テスト
 *
 * 「今は実行できない」＝再試行しても変わらない結果を、失敗と区別できることを検証する。
 */
import { describe, test, expect } from 'bun:test';
import { isNonRunnableTaskSkip } from './queue-skip-policy';

describe('isNonRunnableTaskSkip', () => {
  test('実行不能を示すガードのメッセージを検出する', () => {
    const skips = [
      'タスクはブロック中のため自動実行をスキップしました',
      'Max retries (3) exceeded — last error: タスクはブロック中のため自動実行をスキップしました',
      'ステータス "awaiting_question" では次のフェーズを実行できません',
      'このタスクはワークフロー無効モードのため自動実行(フェーズ進行)の対象外です。手動実行してください。',
      'Requirement replan review held: requires_human:invalid_json',
      'Requirement replan review held: review_in_progress',
      'Requirement replan review held: budget_exhausted',
    ];
    for (const s of skips) expect(isNonRunnableTaskSkip(s)).toBe(true);
  });

  test('回帰: blocked のトートロジーで再試行を溶かさない', () => {
    // 実測 2026-08-23: task 602/647 がこのメッセージで retryCount を3消費し、
    // 本当の停止理由(verify_validation_failed)が上書きされて診断不能になった。
    expect(isNonRunnableTaskSkip('タスクはブロック中のため自動実行をスキップしました')).toBe(true);
  });

  test('回帰: budget_exhausted は priorReplans>=3 の追記専用カウンタで再試行しても解消しないため実行不能スキップ扱いにする', () => {
    // task #961: budget_exhausted は requirement-replan-policy.ts の priorReplans>=3 でのみ返り、
    // WorkflowTransition への追記のみで減少しない。従来は本物の失敗として retryCount を消費し、
    // 同じ verify 保存のたびに status-transition.ts:164 の throw で ERROR ログが再発していた。
    expect(isNonRunnableTaskSkip('Requirement replan review held: budget_exhausted')).toBe(true);
  });

  test('回帰: not_reviewable は状態ガードによる保留で再試行しても解消しないためスキップ扱いにする', () => {
    // task #1143: task が in-progress でない等の検証対象外状態では readSource() が null を返し、
    // 再試行しても状態は変わらないのに WARN とリトライ消費が繰り返されていた。
    expect(isNonRunnableTaskSkip('Requirement replan review held: not_reviewable')).toBe(true);
    expect(
      isNonRunnableTaskSkip('実行エラー: Requirement replan review held: not_reviewable'),
    ).toBe(true);
  });

  test('回帰: theme_paused はテーマ pause が解除されるまで解消しないためスキップ扱いにする', () => {
    // task #1236: verify ゲートの theme_paused が失敗として再試行を消費し、上限到達で
    // キュー項目 failed → タスク blocked が書かれ、検知が停滞として起票していた。
    expect(isNonRunnableTaskSkip('Requirement replan review held: theme_paused')).toBe(true);
    expect(isNonRunnableTaskSkip('実行エラー: Requirement replan review held: theme_paused')).toBe(
      true,
    );
  });

  test('相手の PR が close 済みで中止した競合解消タスクは再試行せず取り消す', () => {
    expect(
      isNonRunnableTaskSkip('相手の PR が close 済み（未マージ）のため中止しました: PR #7'),
    ).toBe(true);
    expect(isNonRunnableTaskSkip('相手の PR がマージ済み')).toBe(false);
  });

  test('本物の失敗は従来どおり再試行対象のまま', () => {
    const failures = [
      'research.md was not saved. The workflow phase cannot be completed until the required file is written',
      'Agent output a plan but no actual code changes were made.',
      'verify.md was saved, but the task did not pass the completion gate.',
      "You've hit your monthly spend limit. claude.ai/settings/usage",
      'Phase execution timeout for task 600 (30 minutes)',
    ];
    for (const f of failures) expect(isNonRunnableTaskSkip(f)).toBe(false);
  });

  test('未記録の理由は失敗扱い（従来の挙動を保つ）', () => {
    expect(isNonRunnableTaskSkip(null)).toBe(false);
    expect(isNonRunnableTaskSkip(undefined)).toBe(false);
    expect(isNonRunnableTaskSkip('')).toBe(false);
    expect(isNonRunnableTaskSkip('   ')).toBe(false);
  });
});
